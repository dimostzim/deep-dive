// Tests for Deep Dive v1.3.1 Ticket G1 — Unified File-Grounded Direction Grill (Backend).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { findSystemCommand } from "../../src/server/platform.ts";
import { pinUvDownload } from "../../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../../src/server/server.ts";
import { createDirectionPrompt } from "../../src/v2/agent-prompts.ts";
import {
  V2AgentRunner,
  validateDirectionProposalDocument,
} from "../../src/v2/agent-runner.ts";
import type {
  V2ProjectStateResponse,
  V2SourceInfo,
  V2UndoFullAutoResponse,
} from "../../src/v2/api-types.ts";
import { V2AutopilotController } from "../../src/v2/autopilot.ts";
import { buildPersistedBriefing, formatCompactRunSummary } from "../../src/v2/briefing.ts";
import type { CsvProfile } from "../../src/v2/csv-profile.ts";
import {
  formatActiveRunLabelPlain,
  hasOpenDirectionBrief,
  renderDraftHtml,
  renderDraftMarkdown,
} from "../../src/v2/draft-renderer.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { resolveRequirementsLockPath } from "../../src/v2/python-env.ts";
import { readSearchState } from "../../src/v2/search-log.ts";
import { getLatestUndoableSnapshot } from "../../src/v2/snapshot.ts";
import {
  createProjectFolder,
  readProject,
  updateProjectMeta,
  validateProject,
} from "../../src/v2/store.ts";
import { computeBriefingDiff } from "../../src/v2/tracked-changes.ts";
import {
  V2_SCHEMA_VERSION,
  type DraftProject,
  type ProjectDirectionBrief,
} from "../../src/v2/types.ts";

const STAND_IN_UV_FOLDER = fileURLToPath(new URL("../stand-in-uv", import.meta.url));

const ASSAY_CSV = [
  "sample_id,site,condition,value,batch",
  "S1,SiteA,vehicle,10.0,B1",
  "S2,SiteA,vehicle,10.2,B1",
  "S3,SiteA,treated,18.0,B1",
  "S4,SiteA,treated,18.4,B1",
  "S5,SiteB,vehicle,9.8,B2",
  "S6,SiteB,vehicle,10.1,B2",
  "S7,SiteB,treated,17.9,B2",
  "S8,SiteB,treated,18.2,B2",
  "",
].join("\n");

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
    vals = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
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

function extractStagingRelDir(instruction: string): string {
  const match = /work\/v2-runs\/[a-z0-9-]+/.exec(instruction);
  assert.ok(match, `Missing staging dir in instruction:\n${instruction.slice(0, 600)}`);
  return match[0];
}

function makeScriptedAgentProgram(
  name: string,
  handler: (
    request: RunRequest,
    stagingDir: string,
    callIndex: number,
    signal: AbortSignal,
  ) => Promise<void>,
): { program: AgentProgram; calls: RunRequest[] } {
  const calls: RunRequest[] = [];
  const program: AgentProgram = {
    name,
    defaultChoice: { model: "fake-fast" },
    async listModels() {
      return [{ name: "fake-fast", displayName: "Fake Fast", efforts: [] }];
    },
    startRun(request: RunRequest, onProgress: (message: string) => void): AgentRun {
      const callIndex = calls.length;
      calls.push(request);
      const controller = new AbortController();
      const done = (async () => {
        onProgress("Running fake agent");
        const stagingRelDir = extractStagingRelDir(request.instruction);
        const stagingDir = path.join(request.boardFolder, stagingRelDir);
        await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
        await handler(request, stagingDir, callIndex, controller.signal);
      })();
      return {
        done,
        async stop() {
          controller.abort();
          await done.catch(() => {});
        },
      };
    },
  };
  return { program, calls };
}

async function seedReadyV2PythonEnvForTest(dataFolder: string): Promise<string> {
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
  return realPython;
}

async function writeIntakeProposal(stagingDir: string, checkId = "chk-main"): Promise<void> {
  await writeFile(path.join(stagingDir, "scripts", `${checkId}.py`), PRIMARY_SVG_SCRIPT, "utf8");
  await writeFile(
    path.join(stagingDir, "proposal.json"),
    JSON.stringify(
      {
        answerSummary: `Treatment raises value by {{${checkId}:mean_diff:+.2f}} units across sites.`,
        checks: [
          {
            id: checkId,
            kind: "data",
            title: "Treated vs vehicle mean difference",
            role: "primary",
            declaredInputs: ["assay.csv"],
            unitColumn: "sample_id",
            unitKind: "global",
            scriptFile: `scripts/${checkId}.py`,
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
            proposedText: `Treatment raises assay value by {{${checkId}:mean_diff:+.2f}} units.`,
            proposedEvidence: [{ checkId, role: "primary" }],
            proposedRelevanceRole: "direct",
            proposedRelevanceNote: "Directly measures treatment effect.",
            reason: "Initial primary analysis.",
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
}

async function waitForIdleProject(
  server: RunningServer,
  projectId: string,
  timeoutMs = 15_000,
): Promise<V2ProjectStateResponse> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${server.url}api/v2/projects/${projectId}`, {
      headers: server.authHeaders,
    });
    assert.equal(res.status, 200);
    const state = (await res.json()) as V2ProjectStateResponse;
    if (state.activeRuns.length === 0 && !state.autopilot.isRunning) {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for project "${projectId}" to become idle`);
}

test("G1 schema & store: directionBrief round-trips through create/read/write/updateProjectMeta while keeping schemaVersion=1", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-g1-store-"));
  try {
    assert.equal(V2_SCHEMA_VERSION, 1);
    const projectDir = path.join(tempRoot, "proj-dir-schema");
    const brief: ProjectDirectionBrief = {
      status: "awaiting-user",
      questions: [
        {
          id: "q1",
          prompt: "Which endpoint should lead the comparison?",
          effect: "focus",
          groundedIn: ["assay.csv", "value"],
          options: [
            { id: "opt-a", label: "Compare mean value by condition", recommended: true },
            { id: "opt-b", label: "Stratify value by site and batch" },
          ],
        },
      ],
      createdAt: "2026-12-19T16:00:00.000Z",
    };

    const created = await createProjectFolder(projectDir, {
      id: "proj-dir-schema",
      title: "Direction Schema Study",
      question: "Does treatment raise value?",
      overviewSummary: "Contains assay.csv with 8 samples across SiteA and SiteB.",
      directionBrief: brief,
    });
    assert.equal(created.schemaVersion, 1);
    assert.deepEqual(created.directionBrief, brief);

    const loaded = await readProject(projectDir);
    assert.deepEqual(loaded.directionBrief, brief);
    assert.equal(loaded.overviewSummary, "Contains assay.csv with 8 samples across SiteA and SiteB.");

    const appliedBrief: ProjectDirectionBrief = {
      ...brief,
      status: "applied",
      answers: { q1: { optionId: "opt-a" } },
      resolvedBy: "scientist",
      resolvedAt: "2026-12-19T16:05:00.000Z",
    };
    const updated = updateProjectMeta(loaded, { directionBrief: appliedBrief });
    assert.deepEqual(updated.directionBrief, appliedBrief);

    const cleared = updateProjectMeta(updated, { directionBrief: null });
    assert.equal(cleared.directionBrief, undefined);

    // Invalid directionBrief rejected cleanly by validateProject.
    assert.throws(
      () =>
        validateProject({
          ...loaded,
          directionBrief: {
            ...brief,
            questions: [{ ...brief.questions[0]!, groundedIn: [] }],
          },
        }),
      /groundedIn must be non-empty/,
    );
    assert.throws(
      () =>
        validateProject({
          ...loaded,
          directionBrief: {
            ...brief,
            status: "bogus" as ProjectDirectionBrief["status"],
          },
        }),
      /Invalid project\.directionBrief\.status/,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("G1 prompt & strict validator: enforces anti-filler limits, effect rules, exact grounding, no checks/changes, and no {{...}}", () => {
  const sources: V2SourceInfo[] = [
    { name: "assay.csv", sizeBytes: 256, kind: "csv", columns: ["sample_id", "site", "condition", "value", "batch"] },
    { name: "paper.pdf", sizeBytes: 1024, kind: "pdf" },
  ];
  const csvProfiles: CsvProfile[] = [
    {
      fileName: "assay.csv",
      rowCount: 8,
      columns: [
        { name: "sample_id", nonEmptyCount: 8, numericFraction: 0, distinctCount: 8, sampleValues: ["S1"] },
        { name: "site", nonEmptyCount: 8, numericFraction: 0, distinctCount: 2, sampleValues: ["SiteA", "SiteB"] },
        { name: "condition", nonEmptyCount: 8, numericFraction: 0, distinctCount: 2, sampleValues: ["vehicle", "treated"] },
        { name: "value", nonEmptyCount: 8, numericFraction: 1, distinctCount: 8, sampleValues: ["10.0"], min: 9.8, max: 18.4 },
        { name: "batch", nonEmptyCount: 8, numericFraction: 0, distinctCount: 2, sampleValues: ["B1", "B2"] },
      ],
    },
  ];
  const makeProject = (question: string): DraftProject => ({
    schemaVersion: 1,
    id: "proj-val",
    title: "Validation Test",
    question,
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [],
    checks: {},
    trackedChanges: [],
    createdAt: "2026-12-19T16:00:00.000Z",
    updatedAt: "2026-12-19T16:00:00.000Z",
  });

  // Prompts branch accurately on blank vs typed question and exclude web search / Python.
  const blankPrompt = createDirectionPrompt(makeProject(""), sources, csvProfiles);
  assert.ok(blankPrompt.includes('"effect": "sets-question"'));
  assert.ok(blankPrompt.includes("Do NOT write Python scripts"));
  assert.ok(blankPrompt.includes("Do NOT ask about web search"));

  const typedPrompt = createDirectionPrompt(makeProject("Does treatment raise value?"), sources, csvProfiles);
  assert.ok(typedPrompt.includes('NEVER use `"effect": "sets-question"`'));
  assert.ok(typedPrompt.includes('"effect": "focus"'));

  // Valid typed-question proposal (case-insensitive grounding match).
  const validTyped = validateDirectionProposalDocument(
    makeProject("Does treatment raise value?"),
    {
      overviewSummary: "assay.csv contains 8 samples across SiteA and SiteB alongside paper.pdf.",
      directionQuestions: [
        {
          id: "q1",
          prompt: "Should we stratify the treatment effect by site or batch?",
          effect: "focus",
          groundedIn: ["ASSAY.CSV", "Site", "batch"],
          options: [
            { id: "opt-1", label: "Stratify by site and check batch effects", recommended: true },
            { id: "opt-2", label: "Pool across sites without stratification" },
          ],
        },
      ],
    },
    sources,
    csvProfiles,
  );
  assert.equal(validTyped.itemErrors.length, 0);
  assert.equal(validTyped.validQuestions.length, 1);

  // Rejects non-empty checks or changes strictly.
  const withChecks = validateDirectionProposalDocument(
    makeProject("Does treatment raise value?"),
    {
      overviewSummary: "Summary.",
      checks: [{ id: "chk-1" }],
      directionQuestions: [
        {
          id: "q1",
          prompt: "Check site?",
          effect: "focus",
          groundedIn: ["site"],
          options: [
            { id: "a", label: "Yes", recommended: true },
            { id: "b", label: "No" },
          ],
        },
      ],
    },
    sources,
    csvProfiles,
  );
  assert.equal(withChecks.validQuestions.length, 0);
  assert.ok(withChecks.itemErrors.some((e) => e.itemRef === "proposal.json.checks"));

  // Rejects sets-question when scientist already typed a question.
  const setsOnTyped = validateDirectionProposalDocument(
    makeProject("Does treatment raise value?"),
    {
      overviewSummary: "Summary.",
      directionQuestions: [
        {
          id: "q1",
          prompt: "Pick a question?",
          effect: "sets-question",
          groundedIn: ["assay.csv"],
          options: [
            { id: "a", label: "Question A?", recommended: true },
            { id: "b", label: "Question B?" },
          ],
        },
      ],
    },
    sources,
    csvProfiles,
  );
  assert.equal(setsOnTyped.validQuestions.length, 0);
  assert.ok(setsOnTyped.itemErrors.some((e) => e.error.includes("sets-question")));

  // Rejects ungrounded column, prompt > 120 chars, label > 80 chars, 0 or 2 recommended options, and {{...}} refs.
  const edgeCases = validateDirectionProposalDocument(
    makeProject("Does treatment raise value?"),
    {
      overviewSummary: "Bad placeholder {{chk-1:mean}}.",
      directionQuestions: [
        {
          id: "q-ungrounded",
          prompt: "Filter by nonexistent column?",
          effect: "focus",
          groundedIn: ["nonexistent_col"],
          options: [
            { id: "a", label: "Yes", recommended: true },
            { id: "b", label: "No" },
          ],
        },
        {
          id: "q-two-rec",
          prompt: "Which batch?",
          effect: "focus",
          groundedIn: ["batch"],
          options: [
            { id: "a", label: "Batch B1", recommended: true },
            { id: "b", label: "Batch B2", recommended: true },
          ],
        },
        {
          id: "q-long",
          prompt: "A".repeat(121),
          effect: "focus",
          groundedIn: ["value"],
          options: [
            { id: "a", label: "Short", recommended: true },
            { id: "b", label: "Short 2" },
          ],
        },
      ],
    },
    sources,
    csvProfiles,
  );
  assert.equal(edgeCases.overviewSummary, undefined);
  assert.equal(edgeCases.validQuestions.length, 0);
  assert.ok(edgeCases.itemErrors.some((e) => e.error.includes("nonexistent_col")));
  assert.ok(edgeCases.itemErrors.some((e) => e.error.includes("exactly 1 option with recommended: true")));
  assert.ok(edgeCases.itemErrors.some((e) => e.error.includes("exceeds 120 characters")));

  // Valid typed-question proposal with 0 questions (question already specific -> auto-start intake).
  const validZeroTyped = validateDirectionProposalDocument(
    makeProject("Does treatment raise value?"),
    {
      overviewSummary: "Assay measurements cover eight treated and vehicle samples across two sites.",
      directionQuestions: [],
    },
    sources,
    csvProfiles,
  );
  assert.equal(validZeroTyped.itemErrors.length, 0);
  assert.equal(validZeroTyped.validQuestions.length, 0);

  // Blank question rejects >1 question (only Q1 sets-question before main question is chosen).
  const blankTooMany = validateDirectionProposalDocument(
    makeProject(""),
    {
      overviewSummary: "Assay measurements cover eight treated and vehicle samples across two sites.",
      directionQuestions: [
        {
          id: "q1",
          prompt: "Which question should we investigate first?",
          effect: "sets-question",
          groundedIn: ["assay.csv"],
          options: [
            { id: "a", label: "Does treatment raise value?", recommended: true },
            { id: "b", label: "Do sites differ at baseline?" },
          ],
        },
        {
          id: "q2",
          prompt: "Which site should lead?",
          effect: "focus",
          groundedIn: ["site"],
          options: [
            { id: "a", label: "SiteA", recommended: true },
            { id: "b", label: "SiteB" },
          ],
        },
      ],
    },
    sources,
    csvProfiles,
  );
  assert.ok(blankTooMany.itemErrors.some((e) => e.error.includes("must contain exactly 1 question")));
  assert.equal(blankTooMany.validQuestions.length, 1);

  // Blank question requires Q1 to be sets-question.
  const blankWrongOrder = validateDirectionProposalDocument(
    makeProject(""),
    {
      overviewSummary: "Contains assay.csv.",
      directionQuestions: [
        {
          id: "q1",
          prompt: "Which site?",
          effect: "focus",
          groundedIn: ["site"],
          options: [
            { id: "a", label: "SiteA", recommended: true },
            { id: "b", label: "SiteB" },
          ],
        },
      ],
    },
    sources,
    csvProfiles,
  );
  assert.equal(blankWrongOrder.validQuestions.length, 0);
  assert.ok(blankWrongOrder.itemErrors.some((e) => e.error.includes('directionQuestions[0].effect must be "sets-question"')));
});

test("G1 runner: startDirectionRun triggers automatic repair on ungrounded Turn 1 and gracefully marks skipped on total failure", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-g1-runner-"));
  try {
    const projectDir = path.join(tempRoot, "proj-repair");
    await createProjectFolder(projectDir, {
      id: "proj-repair",
      title: "Repair Study",
      question: "Does treatment raise value?",
      suggestedQuestions: ["Legacy suggested question?"],
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");

    // 1. Turn 1 ungrounded -> triggers repair -> Turn 2 valid!
    const { program: repairProgram, calls: repairCalls } = makeScriptedAgentProgram(
      "fake-repair",
      async (_req, stagingDir, callIndex) => {
        if (callIndex === 0) {
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              overviewSummary: "assay.csv measures treatment responses.",
              directionQuestions: [
                {
                  id: "q1",
                  prompt: "Stratify by hallucinated_col?",
                  effect: "focus",
                  groundedIn: ["hallucinated_col"],
                  options: [
                    { id: "a", label: "Yes", recommended: true },
                    { id: "b", label: "No" },
                  ],
                },
              ],
            }),
            "utf8",
          );
          return;
        }
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "assay.csv measures treated vs vehicle value across SiteA and SiteB.",
            directionQuestions: [
              {
                id: "q1",
                prompt: "Should we check site and batch confounding?",
                effect: "focus",
                groundedIn: ["assay.csv", "site", "batch"],
                options: [
                  { id: "opt-both", label: "Stratify by site and check batch", recommended: true },
                  { id: "opt-pool", label: "Pool all samples together" },
                ],
              },
            ],
          }),
          "utf8",
        );
      },
    );

    const runner1 = new V2AgentRunner({
      agentPrograms: [repairProgram],
      packageCacheFolder: path.join(tempRoot, "pkg-cache"),
      pythonsFolder: path.join(tempRoot, "pythons"),
      uvPath: path.join(STAND_IN_UV_FOLDER, "uv"),
      sandboxMode: "workspace-only",
    });

    const launched1 = await runner1.startDirectionRun("proj-repair", projectDir);
    assert.equal(launched1.report.kind, "direction");
    assert.equal(launched1.report.label, "Aligning research direction");
    const outcome1 = await launched1.done;
    assert.equal(outcome1.stopped, false);
    assert.equal(outcome1.error, undefined);
    assert.equal(repairCalls.length, 2, "Expected Turn 1 + 1 automatic repair turn");
    assert.equal(repairCalls[0]!.webAccess, false);
    assert.equal(repairCalls[1]!.webAccess, false);

    const savedAfterRepair = await readProject(projectDir);
    assert.equal(savedAfterRepair.directionBrief?.status, "awaiting-user");
    assert.equal(savedAfterRepair.directionBrief?.questions.length, 1);
    assert.equal(savedAfterRepair.suggestedQuestions, undefined, "Legacy suggestedQuestions should be cleared");
    assert.ok(savedAfterRepair.overviewSummary?.includes("assay.csv"));

    // 1b. Clean 0-question proposal on a typed question -> records skipped with NO error and preserves overviewSummary.
    const { program: zeroQProgram, calls: zeroQCalls } = makeScriptedAgentProgram(
      "fake-zero-q",
      async (_req, stagingDir) => {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "The assay table compares treated and vehicle responses across two sites.",
            directionQuestions: [],
          }),
          "utf8",
        );
      },
    );
    const runnerZero = new V2AgentRunner({
      agentPrograms: [zeroQProgram],
      packageCacheFolder: path.join(tempRoot, "pkg-cache"),
      pythonsFolder: path.join(tempRoot, "pythons"),
      uvPath: path.join(STAND_IN_UV_FOLDER, "uv"),
      sandboxMode: "workspace-only",
    });
    const launchedZero = await runnerZero.startDirectionRun("proj-repair", projectDir);
    const outcomeZero = await launchedZero.done;
    assert.equal(zeroQCalls.length, 1, "Clean 0-question typed proposal must NOT trigger a repair turn");
    assert.equal(outcomeZero.stopped, false);
    assert.equal(outcomeZero.error, undefined);
    assert.equal(outcomeZero.directionBrief?.status, "skipped");
    assert.equal(outcomeZero.directionBrief?.questions.length, 0);
    const savedAfterZero = await readProject(projectDir);
    assert.equal(
      savedAfterZero.overviewSummary,
      "The assay table compares treated and vehicle responses across two sites.",
    );

    // 2. Total failure (agent throws) -> never throws unhandled, records skipped with resolvedBy: "full-auto".
    const { program: failProgram } = makeScriptedAgentProgram("fake-fail", async () => {
      throw new Error("Simulated provider failure");
    });
    const runner2 = new V2AgentRunner({
      agentPrograms: [failProgram],
      packageCacheFolder: path.join(tempRoot, "pkg-cache"),
      pythonsFolder: path.join(tempRoot, "pythons"),
      uvPath: path.join(STAND_IN_UV_FOLDER, "uv"),
      sandboxMode: "workspace-only",
    });
    const launched2 = await runner2.startDirectionRun("proj-repair", projectDir);
    const outcome2 = await launched2.done;
    assert.equal(outcome2.stopped, false);
    assert.equal(outcome2.directionBrief?.status, "skipped");
    assert.equal(outcome2.directionBrief?.resolvedBy, "full-auto");
    assert.equal(outcome2.directionBrief?.questions.length, 0);
    const savedAfterFail = await readProject(projectDir);
    assert.equal(savedAfterFail.directionBrief?.status, "skipped");
    assert.equal(savedAfterFail.directionBrief?.resolvedBy, "full-auto");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("G1 HTTP routes: default direction grill, NO undo snapshot, apply/skip/otherText, Fable Decision #1, auto-fallback, abort-on-skip, and 409 guards", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-g1-http-"));
  const boardsFolder = path.join(tempRoot, "boards");
  const dataFolder = path.join(tempRoot, "data");
  const rendererFolder = path.join(tempRoot, "renderer");
  const inputDir = path.join(tempRoot, "inputs");
  await Promise.all([
    mkdir(boardsFolder, { recursive: true }),
    mkdir(dataFolder, { recursive: true }),
    mkdir(rendererFolder, { recursive: true }),
    mkdir(inputDir, { recursive: true }),
  ]);
  await writeFile(path.join(rendererFolder, "index.html"), "<!doctype html><html><body></body></html>", "utf8");
  await seedReadyV2PythonEnvForTest(dataFolder);
  const csvPath = path.join(inputDir, "assay.csv");
  await writeFile(csvPath, ASSAY_CSV, "utf8");

  let server: RunningServer | undefined;
  let behaviorMode: "normal" | "zero-questions-typed" | "ungrounded-direction" | "slow-direction" | "slow-intake" = "normal";
  let slowDirectionStartedResolve: (() => void) | undefined;
  let slowDirectionStarted = new Promise<void>((resolve) => {
    slowDirectionStartedResolve = resolve;
  });
  let slowIntakeStartedResolve: (() => void) | undefined;
  let slowIntakeStarted = new Promise<void>((resolve) => {
    slowIntakeStartedResolve = resolve;
  });
  let releaseSlowIntake: (() => void) | undefined;

  const { program, calls } = makeScriptedAgentProgram("fake-http", async (request, stagingDir, _idx, signal) => {
    const isDirection = request.instruction.includes("directionQuestions");
    if (isDirection) {
      if (behaviorMode === "slow-direction") {
        slowDirectionStartedResolve?.();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return;
      }
      if (behaviorMode === "ungrounded-direction") {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "assay.csv contains measurements.",
            directionQuestions: [
              {
                id: "q1",
                prompt: "Check nonexistent column?",
                effect: "focus",
                groundedIn: ["totally_missing_column"],
                options: [
                  { id: "a", label: "Yes", recommended: true },
                  { id: "b", label: "No" },
                ],
              },
            ],
          }),
          "utf8",
        );
        return;
      }

      if (behaviorMode === "zero-questions-typed") {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "The uploaded data directly compares treated and vehicle values across two sites.",
            directionQuestions: [],
          }),
          "utf8",
        );
        return;
      }

      const isBlank = request.instruction.includes('"question": ""');
      const questions = isBlank
        ? [
            {
              id: "q-question",
              prompt: "Which question should we investigate in assay.csv?",
              effect: "sets-question",
              groundedIn: ["assay.csv", "condition", "value"],
              options: [
                { id: "opt-q1", label: "Does treatment raise value compared to vehicle?", recommended: true },
                { id: "opt-q2", label: "Does baseline value vary across sites?" },
                { id: "opt-q3", label: "Is batch correlated with value?" },
              ],
            },
          ]
        : [
            {
              id: "q-scope",
              prompt: "Which confounder check should we prioritize?",
              effect: "focus",
              groundedIn: ["assay.csv", "site", "batch"],
              options: [
                { id: "opt-site", label: "Stratify results by site", recommended: true },
                { id: "opt-batch", label: "Stratify results by batch" },
              ],
            },
            {
              id: "q-custom",
              prompt: "Any specific subgroup to highlight?",
              effect: "focus",
              groundedIn: ["site"],
              options: [
                { id: "opt-all", label: "Report all sites together", recommended: true },
                { id: "opt-a", label: "Highlight SiteA separately" },
              ],
            },
          ];

      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify(
          {
            overviewSummary: "assay.csv contains 8 treated and vehicle samples across SiteA and SiteB.",
            directionQuestions: questions,
          },
          null,
          2,
        ),
        "utf8",
      );
      return;
    }

    if (behaviorMode === "slow-intake") {
      slowIntakeStartedResolve?.();
      await new Promise<void>((resolve) => {
        releaseSlowIntake = resolve;
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    await writeIntakeProposal(stagingDir, `chk-${calls.length}`);
  });

  try {
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [program],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const api = async <T>(
      urlPath: string,
      method = "GET",
      body?: unknown,
    ): Promise<{ status: number; body: T }> => {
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

    // 0. Zero files -> starts NO run.
    const emptyProj = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Empty Project",
      question: "Does treatment work?",
    });
    assert.equal(emptyProj.status, 201);
    assert.equal(emptyProj.body.activeRuns.length, 0);
    // POST /direction with 0 sources -> 400.
    const dirNoSources = await api<{ error: string }>(
      `/api/v2/projects/${emptyProj.body.evaluated.project.id}/direction`,
      "POST",
      {},
    );
    assert.equal(dirNoSources.status, 400);

    // 1. Typed question -> POST /projects defaults to direction grill (NO Undo snapshot!), NOT intake.
    const typedCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Typed Grill Study",
      question: "Does treatment raise assay value?",
      sourcePaths: [csvPath],
    });
    assert.equal(typedCreate.status, 201);
    const typedId = typedCreate.body.evaluated.project.id;
    const afterTypedGrill = await waitForIdleProject(server, typedId);
    assert.equal(afterTypedGrill.directionBrief?.status, "awaiting-user");
    assert.equal(afterTypedGrill.directionBrief?.questions.length, 2);
    assert.equal(afterTypedGrill.evaluated.claims.length, 0);
    assert.equal(afterTypedGrill.undoAvailable, false, "Direction grill must NOT create an Undo snapshot");
    assert.equal(await getLatestUndoableSnapshot(path.join(boardsFolder, typedId)), undefined);

    // Fix #2: POST /direction/resolve with allowWebSearch: true while persisted Web is off MUST return 403
    // and leave persisted allowWebSearch === false and directionBrief awaiting-user.
    const blockedWebResolve = await api<{ error: string }>(
      `/api/v2/projects/${typedId}/direction/resolve`,
      "POST",
      {
        action: "apply",
        answers: {
          "q-scope": { optionId: "opt-batch" },
          "q-custom": { otherText: "Focus on SiteA vs SiteB replication" },
        },
        allowWebSearch: true,
      },
    );
    assert.equal(blockedWebResolve.status, 403, "POST /direction/resolve must reject allowWebSearch: true with 403 when Web is off");
    assert.equal((await readSearchState(path.join(boardsFolder, typedId))).allowWebSearch, false);

    // Enable Web explicitly via PATCH /search-settings, then resolve with action="apply" + optionId + otherText + allowWebSearch=true.
    const enableWeb = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${typedId}/search-settings`,
      "PATCH",
      { allowWebSearch: true },
    );
    assert.equal(enableWeb.status, 200);
    assert.equal(enableWeb.body.allowWebSearch, true);

    const applied = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${typedId}/direction/resolve`,
      "POST",
      {
        action: "apply",
        answers: {
          "q-scope": { optionId: "opt-batch" },
          "q-custom": { otherText: "Focus on SiteA vs SiteB replication" },
        },
        allowWebSearch: true,
      },
    );
    assert.equal(applied.status, 202);
    assert.equal(applied.body.evaluated.project.question, "Does treatment raise assay value?");
    assert.equal(applied.body.directionBrief?.status, "applied");
    assert.equal(applied.body.directionBrief?.resolvedBy, "scientist");
    assert.equal(applied.body.allowWebSearch, true);
    const guidanceTexts = (applied.body.guidance ?? []).map((g) => g.text);
    assert.deepEqual(guidanceTexts, [
      "Stratify results by batch",
      "Focus on SiteA vs SiteB replication",
    ]);
    assert.equal((await readSearchState(path.join(boardsFolder, typedId))).allowWebSearch, true);

    const afterTypedIntake = await waitForIdleProject(server, typedId);
    assert.equal(afterTypedIntake.evaluated.claims.length, 1);
    assert.equal(afterTypedIntake.undoAvailable, true, "Intake run after resolve must have normal Undo snapshot");

    // POST /direction when live claims already exist -> 409 Conflict.
    const dirAfterClaims = await api<{ error: string }>(
      `/api/v2/projects/${typedId}/direction`,
      "POST",
      {},
    );
    assert.equal(dirAfterClaims.status, 409);

    // Undo after intake restores cleanly to "brief applied" state (keeping applied brief & guidance, removing claims)!
    const undone = await api<V2UndoFullAutoResponse>(
      `/api/v2/projects/${typedId}/undo-full-auto`,
      "POST",
    );
    assert.equal(undone.status, 200);
    assert.equal(undone.body.state.evaluated.claims.length, 0);
    assert.equal(undone.body.state.directionBrief?.status, "applied");
    assert.equal((undone.body.state.guidance ?? []).length, 2);

    // 2. Blank question -> Skip uses recommended Q1 option (Fable Decision #1) and launches real intake!
    const blankSkipCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Blank Skip Study",
      question: "",
      sourcePaths: [csvPath],
    });
    assert.equal(blankSkipCreate.status, 201);
    const blankSkipId = blankSkipCreate.body.evaluated.project.id;
    const afterBlankSkipGrill = await waitForIdleProject(server, blankSkipId);
    assert.equal(afterBlankSkipGrill.directionBrief?.status, "awaiting-user");
    assert.equal(afterBlankSkipGrill.directionBrief?.questions[0]?.effect, "sets-question");

    const skipped = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${blankSkipId}/direction/resolve`,
      "POST",
      { action: "skip" },
    );
    assert.equal(skipped.status, 202);
    assert.equal(
      skipped.body.evaluated.project.question,
      "Does treatment raise value compared to vehicle?",
      "Skip on blank question must pick recommended sets-question option (Fable Decision #1)",
    );
    assert.equal(skipped.body.directionBrief?.status, "skipped");
    assert.equal(skipped.body.directionBrief?.resolvedBy, "scientist");
    const afterBlankSkipIntake = await waitForIdleProject(server, blankSkipId);
    assert.equal(afterBlankSkipIntake.evaluated.claims.length, 1);

    // 3. Blank question -> Q1 only -> Apply sets question and runs follow-up direction check (0-3 tailored focus questions).
    const blankApplyCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Blank Apply Study",
      question: "",
      sourcePaths: [csvPath],
    });
    const blankApplyId = blankApplyCreate.body.evaluated.project.id;
    const afterBlankQ1 = await waitForIdleProject(server, blankApplyId);
    assert.equal(afterBlankQ1.directionBrief?.questions.length, 1, "Blank question must ask ONLY Q1 sets-question");
    assert.equal(afterBlankQ1.directionBrief?.questions[0]?.effect, "sets-question");

    const blankApplied = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${blankApplyId}/direction/resolve`,
      "POST",
      {
        action: "apply",
        answers: {
          "q-question": { optionId: "opt-q2" },
        },
      },
    );
    assert.equal(blankApplied.status, 202);
    assert.equal(blankApplied.body.evaluated.project.question, "Does baseline value vary across sites?");

    // Follow-up direction check tailored to the chosen question now awaits user focus choices.
    const afterBlankFollowUp = await waitForIdleProject(server, blankApplyId);
    assert.equal(afterBlankFollowUp.directionBrief?.status, "awaiting-user");
    assert.equal(afterBlankFollowUp.directionBrief?.questions[0]?.effect, "focus");
    assert.equal(afterBlankFollowUp.evaluated.claims.length, 0);

    const followUpApplied = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${blankApplyId}/direction/resolve`,
      "POST",
      {
        action: "apply",
        answers: {
          "q-scope": { optionId: "opt-batch" },
        },
      },
    );
    assert.equal(followUpApplied.status, 202);
    assert.deepEqual(
      (followUpApplied.body.guidance ?? []).map((g) => g.text),
      ["Stratify results by batch", "Report all sites together"],
    );
    const afterBlankFinalIntake = await waitForIdleProject(server, blankApplyId);
    assert.equal(afterBlankFinalIntake.evaluated.claims.length, 1);

    // 3b. Typed question where model returns 0 directionQuestions -> auto-starts intake with NO error!
    behaviorMode = "zero-questions-typed";
    const zeroQCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Clear Typed Study",
      question: "Does treatment raise assay value across SiteA and SiteB?",
      sourcePaths: [csvPath],
    });
    const zeroQId = zeroQCreate.body.evaluated.project.id;
    const afterZeroQ = await waitForIdleProject(server, zeroQId);
    assert.equal(afterZeroQ.directionBrief?.status, "skipped");
    assert.equal(afterZeroQ.lastError, undefined, "Clean 0-question handoff must not report an error");
    assert.equal(afterZeroQ.evaluated.claims.length, 1, "Clean 0-question handoff must auto-start intake");

    // 4. Auto-fallback to intake when direction grill fails / produces 0 valid questions on typed question.
    behaviorMode = "ungrounded-direction";
    const fallbackCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Fallback Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
    });
    const fallbackId = fallbackCreate.body.evaluated.project.id;
    const afterFallback = await waitForIdleProject(server, fallbackId);
    assert.equal(afterFallback.directionBrief?.status, "skipped");
    assert.equal(afterFallback.directionBrief?.resolvedBy, "full-auto");
    assert.equal(
      afterFallback.evaluated.claims.length,
      1,
      "Typed project must auto-fallback to intake when direction grill returns 0 valid questions",
    );

    // 5. Skip while direction grill is STILL in-flight -> cleanly aborts direction run and launches intake!
    behaviorMode = "slow-direction";
    slowDirectionStarted = new Promise<void>((resolve) => {
      slowDirectionStartedResolve = resolve;
    });
    const inFlightCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Abort InFlight Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
    });
    const inFlightId = inFlightCreate.body.evaluated.project.id;
    await slowDirectionStarted;
    behaviorMode = "normal";
    const skipWhileScanning = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${inFlightId}/direction/resolve`,
      "POST",
      { action: "skip" },
    );
    assert.equal(skipWhileScanning.status, 202);
    assert.equal(skipWhileScanning.body.directionBrief?.status, "skipped");
    const afterAbortIntake = await waitForIdleProject(server, inFlightId);
    assert.equal(afterAbortIntake.evaluated.claims.length, 1);

    // 6. Skip while a NON-direction run (intake) is active -> 409 Conflict!
    behaviorMode = "slow-intake";
    slowIntakeStarted = new Promise<void>((resolve) => {
      slowIntakeStartedResolve = resolve;
    });
    const busyCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Busy Intake Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
      skipDirectionGrill: true,
    });
    const busyId = busyCreate.body.evaluated.project.id;
    await slowIntakeStarted;
    const skipDuringIntake = await api<{ error: string }>(
      `/api/v2/projects/${busyId}/direction/resolve`,
      "POST",
      { action: "skip" },
    );
    assert.equal(skipDuringIntake.status, 409, "Must return 409 when a non-direction run is active");
    releaseSlowIntake?.();
    await waitForIdleProject(server, busyId);
  } finally {
    releaseSlowIntake?.();
    if (server) await server.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("G1 autopilot: guided & blank-question Full Auto stop at awaiting-user-review; typed Full Auto auto-applies recommended focus options and runs intake", async () => {
  const pythonCommand = findSystemCommand("python3", []);
  assert.ok(pythonCommand, "Expected python3 in test environment");

  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-g1-autopilot-"));
  try {
    const draftMdAtIntakeStart: string[] = [];
    const { program, calls } = makeScriptedAgentProgram("fake-ap", async (req, stagingDir) => {
      const draftMd = await readFile(path.join(req.boardFolder, "DRAFT.md"), "utf8").catch(() => "");
      draftMdAtIntakeStart.push(draftMd);
      await writeIntakeProposal(stagingDir, `chk-ap-${calls.length}`);
    });
    const runner = new V2AgentRunner({
      agentPrograms: [program],
      packageCacheFolder: path.join(tempRoot, "pkg-cache"),
      pythonsFolder: path.join(tempRoot, "pythons"),
      uvPath: path.join(STAND_IN_UV_FOLDER, "uv"),
      pythonCommand,
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({
      agentRunner: runner,
    });

    const typedBrief: ProjectDirectionBrief = {
      status: "awaiting-user",
      questions: [
        {
          id: "q1",
          prompt: "Which stratification should lead?",
          effect: "focus",
          groundedIn: ["assay.csv", "site"],
          options: [
            { id: "opt-rec", label: "Stratify treatment comparison by site", recommended: true },
            { id: "opt-alt", label: "Ignore site stratification" },
          ],
        },
      ],
      createdAt: "2026-12-19T16:00:00.000Z",
    };

    // 1. Guided mode stops with awaiting-user-review.
    const guidedDir = path.join(tempRoot, "proj-guided");
    await createProjectFolder(guidedDir, {
      id: "proj-guided",
      title: "Guided Brief",
      question: "Does treatment raise value?",
      directionBrief: typedBrief,
    });
    await writeFile(path.join(guidedDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    await autopilot.start("proj-guided", guidedDir, {
      scope: "all",
      mode: "guided",
      maxDurationMs: 30_000,
      maxRuns: 3,
      stopWhen: "budget",
    });
    const guidedFinal = await autopilot.waitForCompletion("proj-guided");
    assert.equal(guidedFinal.stopReason, "awaiting-user-review");
    assert.equal(guidedFinal.runsCompleted, 0);
    assert.equal((await readProject(guidedDir)).directionBrief?.status, "awaiting-user");

    // 2. Full Auto on BLANK question stops with awaiting-user-review (never auto-invents question!).
    const blankDir = path.join(tempRoot, "proj-blank-auto");
    await createProjectFolder(blankDir, {
      id: "proj-blank-auto",
      title: "Blank Auto",
      question: "",
      directionBrief: {
        status: "awaiting-user",
        questions: [
          {
            id: "q1",
            prompt: "Which question?",
            effect: "sets-question",
            groundedIn: ["assay.csv"],
            options: [
              { id: "o1", label: "Does treatment raise value?", recommended: true },
              { id: "o2", label: "Does site affect value?" },
            ],
          },
        ],
        createdAt: "2026-12-19T16:00:00.000Z",
      },
    });
    await writeFile(path.join(blankDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    await autopilot.start("proj-blank-auto", blankDir, {
      scope: "all",
      mode: "full-auto",
      maxDurationMs: 30_000,
      maxRuns: 3,
      stopWhen: "budget",
    });
    const blankFinal = await autopilot.waitForCompletion("proj-blank-auto");
    assert.equal(blankFinal.stopReason, "awaiting-user-review");
    assert.equal(blankFinal.runsCompleted, 0);
    assert.equal((await readProject(blankDir)).question, "");

    // 3. Full Auto on TYPED question auto-applies recommended focus options and continues into intake!
    const autoDir = path.join(tempRoot, "proj-typed-auto");
    await createProjectFolder(autoDir, {
      id: "proj-typed-auto",
      title: "Typed Auto",
      question: "Does treatment raise value?",
      directionBrief: typedBrief,
    });
    await writeFile(path.join(autoDir, "sources", "assay.csv"), ASSAY_CSV, "utf8");
    await autopilot.start("proj-typed-auto", autoDir, {
      scope: "all",
      mode: "full-auto",
      maxDurationMs: 30_000,
      maxRuns: 1,
      stopWhen: "budget",
    });
    const autoFinal = await autopilot.waitForCompletion("proj-typed-auto");
    assert.ok(autoFinal.runsCompleted >= 1, "Full Auto should proceed directly into intake");
    const afterAuto = await readProject(autoDir);
    assert.equal(afterAuto.directionBrief?.status, "applied");
    assert.equal(afterAuto.directionBrief?.resolvedBy, "full-auto");
    assert.deepEqual(
      (afterAuto.guidance ?? []).map((g) => g.text),
      ["Stratify treatment comparison by site"],
    );
    assert.equal(afterAuto.claims.length, 1);
    assert.ok(
      calls[0]!.instruction.includes("Stratify treatment comparison by site"),
      "Intake prompt must receive the auto-applied Focus guidance chip",
    );
    assert.equal(
      draftMdAtIntakeStart[0]?.includes("## Research Direction"),
      false,
      "DRAFT.md must be rewritten after Full Auto auto-applies directionBrief so intake never reads stale open questions",
    );
    assert.ok(
      draftMdAtIntakeStart[0]?.includes("Stratify treatment comparison by site"),
      "DRAFT.md must include auto-applied guidance before intake runs",
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("G1 briefing & draft-renderer: plain direction label, awaiting-user briefing sentence, and {{...}} scrubbing", () => {
  assert.equal(
    formatActiveRunLabelPlain({ kind: "direction" }),
    "Scanning your files to align direction…",
  );

  const project: DraftProject = {
    schemaVersion: 1,
    id: "proj-render",
    title: "Render Direction",
    question: "Does treatment raise value?",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [],
    checks: {},
    trackedChanges: [],
    directionBrief: {
      status: "awaiting-user",
      questions: [
        {
          id: "q1",
          prompt: "Compare {{chk-missing:mean}} across sites?",
          effect: "focus",
          groundedIn: ["assay.csv"],
          options: [
            { id: "a", label: "Use {{chk-missing:val}} threshold", recommended: true },
            { id: "b", label: "Pool all sites" },
          ],
        },
      ],
      createdAt: "2026-12-19T16:00:00.000Z",
    },
    createdAt: "2026-12-19T16:00:00.000Z",
    updatedAt: "2026-12-19T16:00:00.000Z",
  };

  const evaluated = evaluateProject(project, {});
  const diff = computeBriefingDiff(evaluated, evaluated);
  const briefing = buildPersistedBriefing(evaluated, evaluated, diff, { mode: "single-run" });
  assert.equal(briefing.oneSentenceAnswer, "Ready to align your research direction before starting.");
  assert.equal(
    formatCompactRunSummary(project, evaluated, diff, { mode: "single-run" }),
    "Ready to align your research direction",
  );

  const md = renderDraftMarkdown(evaluated);
  assert.ok(md.includes("## Research Direction"));
  assert.equal(md.includes("{{"), false, "Rendered Markdown must scrub {{...}} placeholders");

  const html = renderDraftHtml(evaluated);
  assert.ok(html.includes("Research direction:"));
  assert.equal(html.includes("{{"), false, "Rendered HTML must scrub {{...}} placeholders");
  assert.equal(hasOpenDirectionBrief(project), true);

  // Must-Fix 1: once a live claim exists, hasOpenDirectionBrief is false and briefing/DRAFT.md/HTML omit open direction prompt.
  const projectWithLiveClaim: DraftProject = {
    ...project,
    claims: [
      {
        id: "claim-1",
        text: "Treatment increases value.",
        evidence: [],
        authoredBy: { actor: "scientist" },
        createdAt: "2026-12-19T16:10:00.000Z",
        updatedAt: "2026-12-19T16:10:00.000Z",
      },
    ],
  };
  assert.equal(hasOpenDirectionBrief(projectWithLiveClaim), false);
  const evalWithClaim = evaluateProject(projectWithLiveClaim, {});
  const diffWithClaim = computeBriefingDiff(evalWithClaim, evalWithClaim);
  const briefingWithClaim = buildPersistedBriefing(evalWithClaim, evalWithClaim, diffWithClaim, { mode: "single-run" });
  assert.equal(
    briefingWithClaim.oneSentenceAnswer.includes("Ready to align your research direction"),
    false,
    "Briefing must not show direction prompt once live claims exist",
  );
  assert.equal(
    formatCompactRunSummary(projectWithLiveClaim, evalWithClaim, diffWithClaim, { mode: "single-run" }).includes(
      "Ready to align",
    ),
    false,
  );
  assert.equal(renderDraftMarkdown(evalWithClaim).includes("## Research Direction"), false);
  assert.equal(renderDraftHtml(evalWithClaim).includes("Research direction:"), false);
});

test("G-Fix regressions: auto-skip brief on POST /claims and POST /ask, blank-question fallback + plain error + clean Undo, 409 resolve guards, and 400 validation", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-gfix-http-"));
  const boardsFolder = path.join(tempRoot, "boards");
  const dataFolder = path.join(tempRoot, "data");
  const rendererFolder = path.join(tempRoot, "renderer");
  const inputDir = path.join(tempRoot, "inputs");
  await Promise.all([
    mkdir(boardsFolder, { recursive: true }),
    mkdir(dataFolder, { recursive: true }),
    mkdir(rendererFolder, { recursive: true }),
    mkdir(inputDir, { recursive: true }),
  ]);
  await writeFile(path.join(rendererFolder, "index.html"), "<!doctype html><html><body></body></html>", "utf8");
  await seedReadyV2PythonEnvForTest(dataFolder);
  const csvPath = path.join(inputDir, "assay.csv");
  await writeFile(csvPath, ASSAY_CSV, "utf8");

  let server: RunningServer | undefined;
  let directionShouldFail = false;
  let holdFallbackIntake = false;
  let fallbackIntakeStartedResolve: (() => void) | undefined;
  let fallbackIntakeStarted = new Promise<void>((resolve) => {
    fallbackIntakeStartedResolve = resolve;
  });
  let releaseFallbackIntake: (() => void) | undefined;

  const { program, calls } = makeScriptedAgentProgram("fake-gfix", async (request, stagingDir, _idx, signal) => {
    const isDirection = request.instruction.includes("directionQuestions");
    if (isDirection) {
      if (directionShouldFail) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            overviewSummary: "assay.csv contains measurements.",
            directionQuestions: [
              {
                id: "q1",
                prompt: "Check nonexistent column?",
                effect: "focus",
                groundedIn: ["hallucinated_column_xyz"],
                options: [
                  { id: "a", label: "Yes", recommended: true },
                  { id: "b", label: "No" },
                ],
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          overviewSummary: "assay.csv contains 8 treated and vehicle samples across SiteA and SiteB.",
          directionQuestions: [
            {
              id: "q-scope",
              prompt: "Which confounder check should we prioritize?",
              effect: "focus",
              groundedIn: ["assay.csv", "site", "batch"],
              options: [
                { id: "opt-site", label: "Stratify results by site", recommended: true },
                { id: "opt-batch", label: "Stratify results by batch" },
              ],
            },
          ],
        }),
        "utf8",
      );
      return;
    }

    const isBlank = request.instruction.includes('"question": ""');
    if (isBlank) {
      if (holdFallbackIntake) {
        fallbackIntakeStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseFallbackIntake = resolve;
          if (signal.aborted) resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          overviewSummary: "assay.csv contains 8 samples across SiteA and SiteB.",
          suggestedQuestions: [
            "Does treatment raise value compared to vehicle?",
            "Does baseline value differ between SiteA and SiteB?",
            "Does batch confound the treated vs vehicle difference?",
          ],
          checks: [],
          changes: [],
        }),
        "utf8",
      );
      return;
    }

    await writeIntakeProposal(stagingDir, `chk-gfix-${calls.length}`);
  });

  try {
    server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder,
      agentPrograms: [program],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
    });

    const api = async <T>(
      urlPath: string,
      method = "GET",
      body?: unknown,
    ): Promise<{ status: number; body: T }> => {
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

    // 1. Must-Fix 1 + Must-Fix 3 + Minors 1 & 2 on open brief.
    const proj1Res = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "G-Fix Validation Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
    });
    assert.equal(proj1Res.status, 201);
    const proj1Id = proj1Res.body.evaluated.project.id;
    const afterGrill1 = await waitForIdleProject(server, proj1Id);
    assert.equal(afterGrill1.directionBrief?.status, "awaiting-user");

    // Minor 1: otherText > 500 chars -> 400 Bad Request.
    const tooLongOther = await api<{ error: string }>(
      `/api/v2/projects/${proj1Id}/direction/resolve`,
      "POST",
      {
        action: "apply",
        answers: { "q-scope": { otherText: "x".repeat(501) } },
      },
    );
    assert.equal(tooLongOther.status, 400);

    // Minor 2: unknown optionId (with empty/absent otherText) -> 400 Bad Request.
    const badOption = await api<{ error: string }>(
      `/api/v2/projects/${proj1Id}/direction/resolve`,
      "POST",
      {
        action: "apply",
        answers: { "q-scope": { optionId: "does-not-exist" } },
      },
    );
    assert.equal(badOption.status, 400);
    assert.match(badOption.body.error, /Unknown option selected for direction question/);

    // Must-Fix 1 via POST /claims: adding a live claim auto-skips open directionBrief and omits it from DRAFT.md.
    const addClaimRes = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${proj1Id}/claims`,
      "POST",
      { text: "Scientist manually recorded an initial hypothesis." },
    );
    assert.equal(addClaimRes.status, 201);
    assert.equal(addClaimRes.body.directionBrief?.status, "skipped");
    assert.ok(addClaimRes.body.directionBrief?.resolvedAt);
    assert.equal(hasOpenDirectionBrief(addClaimRes.body.evaluated.project), false);
    const draftMd1 = await readFile(path.join(boardsFolder, proj1Id, "DRAFT.md"), "utf8");
    assert.equal(draftMd1.includes("## Research Direction"), false);

    // Must-Fix 3: POST /direction/resolve (both skip & apply) returns 409 when live claims exist.
    const skipWithClaims = await api<{ error: string }>(
      `/api/v2/projects/${proj1Id}/direction/resolve`,
      "POST",
      { action: "skip" },
    );
    assert.equal(skipWithClaims.status, 409);
    const applyWithClaims = await api<{ error: string }>(
      `/api/v2/projects/${proj1Id}/direction/resolve`,
      "POST",
      { action: "apply", answers: { "q-scope": { optionId: "opt-site" } } },
    );
    assert.equal(applyWithClaims.status, 409);

    // 2. Must-Fix 1 via POST /ask: open awaiting-user brief -> POST /ask adds a live claim -> auto-skips brief & Full Auto runs cleanly!
    const projAskRes = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "G-Fix Ask Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
    });
    const projAskId = projAskRes.body.evaluated.project.id;
    const afterAskGrill = await waitForIdleProject(server, projAskId);
    assert.equal(afterAskGrill.directionBrief?.status, "awaiting-user");

    const askLaunch = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${projAskId}/ask`,
      "POST",
      { prompt: "Check whether treated exceeds vehicle in assay.csv" },
    );
    assert.equal(askLaunch.status, 202);
    const afterAsk = await waitForIdleProject(server, projAskId);
    assert.equal(afterAsk.evaluated.claims.length, 1);
    assert.equal(afterAsk.directionBrief?.status, "skipped", "POST /ask live claim must auto-skip awaiting-user brief");
    assert.equal(hasOpenDirectionBrief(afterAsk.evaluated.project), false);
    assert.equal(afterAsk.persistedBriefing?.oneSentenceAnswer.includes("Ready to align"), false);
    const askDraftMd = await readFile(path.join(boardsFolder, projAskId, "DRAFT.md"), "utf8");
    assert.equal(askDraftMd.includes("## Research Direction"), false);

    // Subsequent Full Auto runs cleanly instead of stopping with awaiting-user-review.
    const apStart = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${projAskId}/autopilot/start`,
      "POST",
      { scope: "all", mode: "full-auto", maxRuns: 1, maxDurationMs: 30_000, stopWhen: "budget" },
    );
    assert.equal(apStart.status, 202);
    const afterAp = await waitForIdleProject(server, projAskId);
    assert.notEqual(afterAp.autopilot.stopReason, "awaiting-user-review");

    // 3. Must-Fix 2 + Must-Fix 3 (skip on already-skipped brief) + Minor 3 (clean Undo on fallback intake).
    directionShouldFail = true;
    holdFallbackIntake = true;
    fallbackIntakeStarted = new Promise<void>((resolve) => {
      fallbackIntakeStartedResolve = resolve;
    });

    const blankFallbackCreate = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Blank Fallback Study",
      question: "",
      sourcePaths: [csvPath],
    });
    assert.equal(blankFallbackCreate.status, 201);
    const blankFallbackId = blankFallbackCreate.body.evaluated.project.id;

    // Wait until direction grill fails and hands off into blank-question fallback intake.
    await fallbackIntakeStarted;
    const duringFallback = await api<V2ProjectStateResponse>(`/api/v2/projects/${blankFallbackId}`);
    assert.equal(duringFallback.status, 200);
    assert.equal(
      duringFallback.body.lastError,
      "Could not generate direction questions from your files — continuing directly with analysis.",
      "Fallback must surface plain user message instead of raw validator errors",
    );
    assert.equal(duringFallback.body.lastError?.includes("groundedIn"), false);

    // Release fallback intake -> produces 3 suggestedQuestions, clears lastError, and keeps clean Undo snapshot.
    releaseFallbackIntake?.();
    const afterBlankFallback = await waitForIdleProject(server, blankFallbackId);
    assert.equal(afterBlankFallback.directionBrief?.status, "skipped");
    assert.equal(afterBlankFallback.directionBrief?.resolvedBy, "full-auto");
    assert.equal(afterBlankFallback.suggestedQuestions?.length, 3);
    assert.equal(afterBlankFallback.lastError, undefined, "Clean fallback intake must clear lastError on completion");
    assert.equal(afterBlankFallback.undoAvailable, true, "Fallback intake must retain its clean Undo snapshot");

    // Must-Fix 3: calling skip when brief is already "skipped" (and no direction run was aborted in-flight) -> 409 Conflict!
    const skipAlreadySkipped = await api<{ error: string }>(
      `/api/v2/projects/${blankFallbackId}/direction/resolve`,
      "POST",
      { action: "skip" },
    );
    assert.equal(skipAlreadySkipped.status, 409);
    assert.match(skipAlreadySkipped.body.error, /already been resolved/);

    // Must-Fix 3: calling skip when brief is already "applied" (0 claims after undo) -> 409 Conflict!
    directionShouldFail = false;
    holdFallbackIntake = false;
    const appliedProjRes = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Already Applied Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
    });
    const appliedProjId = appliedProjRes.body.evaluated.project.id;
    await waitForIdleProject(server, appliedProjId);
    const applyRes = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${appliedProjId}/direction/resolve`,
      "POST",
      { action: "apply", answers: { "q-scope": { optionId: "opt-site" } } },
    );
    assert.equal(applyRes.status, 202);
    await waitForIdleProject(server, appliedProjId);
    // Undo intake so claims = 0 while directionBrief.status === "applied".
    const undoRes = await api<V2UndoFullAutoResponse>(
      `/api/v2/projects/${appliedProjId}/undo-full-auto`,
      "POST",
    );
    assert.equal(undoRes.status, 200);
    assert.equal(undoRes.body.state.evaluated.claims.length, 0);
    assert.equal(undoRes.body.state.directionBrief?.status, "applied");
    const skipAlreadyApplied = await api<{ error: string }>(
      `/api/v2/projects/${appliedProjId}/direction/resolve`,
      "POST",
      { action: "skip" },
    );
    assert.equal(skipAlreadyApplied.status, 409);
    assert.match(skipAlreadyApplied.body.error, /already been resolved/);

    // Fix #2 regression: POST /direction/resolve with allowWebSearch: false while persisted Web is ON
    // must NOT mutate persisted search-state (stays true) and must suppress auto-recommendations.
    const keepWebProj = await api<V2ProjectStateResponse>("/api/v2/projects", "POST", {
      title: "Preserve Web Setting Study",
      question: "Does treatment raise value?",
      sourcePaths: [csvPath],
    });
    assert.equal(keepWebProj.status, 201);
    const keepWebId = keepWebProj.body.evaluated.project.id;
    await waitForIdleProject(server, keepWebId);

    // Turning allowWebSearch: true on skip while Web is off -> 403.
    const skipWebOff = await api<{ error: string }>(
      `/api/v2/projects/${keepWebId}/direction/resolve`,
      "POST",
      { action: "skip", allowWebSearch: true },
    );
    assert.equal(skipWebOff.status, 403);
    assert.equal((await readSearchState(path.join(boardsFolder, keepWebId))).allowWebSearch, false);

    // Enable Web via PATCH /search-settings, then resolve with allowWebSearch: false.
    const enableRes = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${keepWebId}/search-settings`,
      "PATCH",
      { allowWebSearch: true },
    );
    assert.equal(enableRes.status, 200);
    const resolveSuppressRes = await api<V2ProjectStateResponse>(
      `/api/v2/projects/${keepWebId}/direction/resolve`,
      "POST",
      { action: "apply", answers: { "q-scope": { optionId: "opt-site" } }, allowWebSearch: false },
    );
    assert.equal(resolveSuppressRes.status, 202);
    assert.equal(
      (await readSearchState(path.join(boardsFolder, keepWebId))).allowWebSearch,
      true,
      "POST /direction/resolve with allowWebSearch: false must NOT mutate persisted search-state",
    );
    const afterSuppressIntake = await waitForIdleProject(server, keepWebId);
    assert.equal(afterSuppressIntake.allowWebSearch, true);
    assert.equal(
      (await readSearchState(path.join(boardsFolder, keepWebId))).recommendedSources.length,
      0,
      "POST /direction/resolve with allowWebSearch: false must suppress auto-recommend",
    );
  } finally {
    releaseFallbackIntake?.();
    if (server) await server.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
