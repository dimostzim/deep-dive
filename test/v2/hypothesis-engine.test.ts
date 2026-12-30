import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import {
  createBreakItPrompt,
  createIntakePrompt,
  createRivalsPrompt,
  extractRejectedChangeNotes,
} from "../../src/v2/agent-prompts.ts";
import {
  ingestAgentProposal,
  inspectSourcesQuick,
  runDeterministicBreakIt,
  V2AgentRunner,
} from "../../src/v2/agent-runner.ts";
import { planDeterministicBreakIts } from "../../src/v2/break-it-plan.ts";
import { profileCsvFile, profileCsvText, validateCheckDesignAgainstCsv } from "../../src/v2/csv-profile.ts";
import { renderDraftMarkdown } from "../../src/v2/draft-renderer.ts";
import { computeTargetCheckRunHash, evaluateProject } from "../../src/v2/evaluator.ts";
import { classifyDataRelation } from "../../src/v2/independence.ts";
import { createProjectFolder, extractCsvDataUnit, readOnDiskCheckHashes, readProject, writeCheckFiles, writeProject } from "../../src/v2/store.ts";
import { acceptChange, proposeChange, rejectChange } from "../../src/v2/tracked-changes.ts";
import type { Check, CheckDesign, Claim, DraftProject, ProjectGuidanceItem } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

const RICH_ASSAY_CSV = [
  "sample_id,site,batch,condition,value,dose_mg,temp_c,age_days",
  "S1,SiteA,B1,vehicle,10.0,0.0,20.0,5",
  "S2,SiteA,B1,treated,18.0,5.0,21.0,10",
  "S3,SiteA,B2,sham,10.2,0.0,20.5,15",
  "S4,SiteB,B1,vehicle,10.5,0.0,24.0,20",
  "S5,SiteB,B2,treated,17.5,10.0,25.0,25",
  "S6,SiteB,B2,sham,10.4,0.0,24.5,30",
  "S7,SiteC,B1,vehicle,9.8,0.0,28.0,35",
  "S8,SiteC,B2,treated,18.2,15.0,29.0,40",
  "S9,SiteC,B2,sham,9.9,0.0,28.5,45",
  "",
].join("\n");

const SIMPSON_CSV = [
  "sample_id,site,condition,value",
  // Pooled: treated mean ~ 53.3 > vehicle mean ~ 46.7 (positive pooled diff)
  // Within SiteA: treated 20 < vehicle 30 (negative within-stratum diff)
  // Within SiteB: treated 70 < vehicle 80 (negative within-stratum diff)
  "S1,SiteA,vehicle,30",
  "S2,SiteA,vehicle,30",
  "S3,SiteA,vehicle,30",
  "S4,SiteA,treated,20",
  "S5,SiteB,vehicle,80",
  "S6,SiteB,treated,70",
  "S7,SiteB,treated,70",
  "S8,SiteB,treated,70",
  "",
].join("\n");

const PASSING_CI_SCRIPT = `import argparse, json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    _ = json.loads(Path(args.params).read_text(encoding="utf-8"))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'></svg>", encoding="utf-8")
    payload = {
        "verdict": "supports",
        "summary": "Positive mechanistic slope with CI excluding 0.",
        "metrics": {"slope": 0.85, "mean_diff": 7.6},
        "intervals": {"slope": {"low": 0.4, "high": 1.3}, "mean_diff": {"low": 5.0, "high": 10.2}},
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const CRASHING_SCRIPT = `import argparse, sys
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
parser.parse_args()
sys.stderr.write("Simulated script crash: division by zero\\n")
sys.exit(2)
`;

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
      return [{ name: model, displayName: model, efforts: [] }];
    },
    startRun(request: RunRequest): AgentRun {
      const idx = calls.length;
      calls.push(request);
      const done = handler(request, idx);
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

async function createTempProject(options?: {
  claims?: Claim[];
  checks?: Record<string, Check>;
  guidance?: ProjectGuidanceItem[];
  csvContent?: string;
}): Promise<{ projectDir: string; cleanup: () => Promise<void> }> {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-hyp-test-"));
  await createProjectFolder(projectDir, {
    id: "proj-hyp",
    title: "Causal Mechanism Study",
    question: "Why does compound X increase value across sites?",
    scopeNotes: "Multi-site assay with dose and temperature measurements.",
    claims: options?.claims ?? [],
    checks: options?.checks ?? {},
    ...(options?.guidance !== undefined ? { guidance: options.guidance } : {}),
  });
  await writeFile(path.join(projectDir, "sources", "assay.csv"), options?.csvContent ?? RICH_ASSAY_CSV, "utf8");
  return {
    projectDir,
    cleanup: () => rm(projectDir, { recursive: true, force: true }),
  };
}

async function seedObservationClaimWithDesign(projectDir: string): Promise<CheckDesign> {
  const design: CheckDesign = {
    input_csv: "assay.csv",
    value_column: "value",
    comparison: {
      kind: "two-group",
      condition_column: "condition",
      group_a: "treated",
      group_b: "vehicle",
      control_label: "sham",
    },
    unit_column: "sample_id",
    group_columns: ["site"],
  };
  const csvPath = path.join(projectDir, "sources", "assay.csv");
  const dataUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
  const obsCheck: Check = {
    id: "chk-obs",
    kind: "data",
    title: "Primary treatment effect",
    role: "primary",
    verdict: "supports",
    summary: "Treated exceeds vehicle by +7.6",
    dataUnit,
    declaredInputs: ["assay.csv"],
    scriptPath: "checks/chk-obs/script.py",
    paramsPath: "checks/chk-obs/params.json",
    outDir: "checks/chk-obs/out",
    design,
    result: {
      verdict: "supports",
      summary: "Treated exceeds vehicle by +7.6",
      metrics: { mean_diff: 7.6 },
      intervals: { mean_diff: { low: 5.0, high: 10.2 } },
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-18T00:00:00.000Z",
  };
  await writeCheckFiles(projectDir, obsCheck, { script: PASSING_CI_SCRIPT, params: { input_csv: "assay.csv" } });
  const obsClaim: Claim = {
    id: "claim-obs",
    text: "Compound X increases value by {{chk-obs:mean_diff:.1f}} units.",
    evidence: [{ checkId: "chk-obs", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
  };
  const proj = await readProject(projectDir);
  await writeProject(projectDir, {
    ...proj,
    claims: [...proj.claims, obsClaim],
    checks: { ...proj.checks, "chk-obs": obsCheck },
  });
  return design;
}

test("profileCsvFile, validateCheckDesignAgainstCsv, and inspectSourcesQuick populate and enforce CSV column metadata", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    const profile = await profileCsvFile(csvPath);
    assert.equal(profile.fileName, "assay.csv");
    assert.equal(profile.rowCount, 9);
    assert.deepEqual(
      profile.columns.map((c) => c.name),
      ["sample_id", "site", "batch", "condition", "value", "dose_mg", "temp_c", "age_days"],
    );

    const valueCol = profile.columns.find((c) => c.name === "value")!;
    assert.equal(valueCol.numericFraction, 1);
    assert.equal(valueCol.nonEmptyCount, 9);
    assert.equal(valueCol.min, 9.8);
    assert.equal(valueCol.max, 18.2);
    assert.ok(valueCol.quantiles);
    assert.equal(valueCol.quantiles.q50, 10.4);

    const ageCol = profile.columns.find((c) => c.name === "age_days")!;
    assert.deepEqual(ageCol.quantiles, { q20: 13, q35: 19, q50: 25, q65: 31, q80: 37 });

    // inspectSourcesQuick exposes columns on CSV sources only.
    await writeFile(path.join(projectDir, "sources", "notes.pdf"), "%PDF-1.4\n%%EOF\n", "utf8");
    const sources = await inspectSourcesQuick(projectDir);
    const csvSrc = sources.find((s) => s.name === "assay.csv")!;
    const pdfSrc = sources.find((s) => s.name === "notes.pdf")!;
    assert.deepEqual(csvSrc.columns, ["sample_id", "site", "batch", "condition", "value", "dose_mg", "temp_c", "age_days"]);
    assert.equal(pdfSrc.columns, undefined);

    // Valid two-group and threshold designs pass.
    validateCheckDesignAgainstCsv(
      {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
        unit_column: "sample_id",
        group_columns: ["site", "batch"],
      },
      profile,
    );
    validateCheckDesignAgainstCsv(
      {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: { kind: "threshold", threshold_column: "age_days", cutoff: 25 },
      },
      profile,
    );

    // Invalid cases all throw loud errors.
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "assay.csv",
            value_column: "missing_col",
            comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "vehicle" },
          },
          profile,
        ),
      /does not exist/i,
    );
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "assay.csv",
            value_column: "site",
            comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "vehicle" },
          },
          profile,
        ),
      /numeric/i,
    );
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "assay.csv",
            value_column: "value",
            comparison: {
              kind: "two-group",
              condition_column: "condition",
              group_a: "treated",
              group_b: "placebo_missing",
            },
          },
          profile,
        ),
      /group_b.*not found/i,
    );
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "assay.csv",
            value_column: "value",
            comparison: {
              kind: "two-group",
              condition_column: "condition",
              group_a: "treated",
              group_b: "vehicle",
              control_label: "missing_ctrl",
            },
          },
          profile,
        ),
      /control_label.*not found/i,
    );
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "assay.csv",
            value_column: "value",
            comparison: { kind: "threshold", threshold_column: "age_days", cutoff: 5 },
          },
          profile,
        ),
      /strictly inside/i,
    );

    // Group column with 1 distinct value or > 200 distinct values is rejected.
    const oneGroupProfile = profileCsvText("g.csv", "g,cond,val\nA,x,1\nA,y,2\n");
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "g.csv",
            value_column: "val",
            comparison: { kind: "two-group", condition_column: "cond", group_a: "x", group_b: "y" },
            group_columns: ["g"],
          },
          oneGroupProfile,
        ),
      /between 2 and 200/i,
    );
    const manyRows = ["g,cond,val", ...Array.from({ length: 205 }, (_, i) => `G${i},${i % 2 === 0 ? "x" : "y"},${i}`)].join("\n");
    const manyGroupProfile = profileCsvText("many.csv", manyRows);
    assert.throws(
      () =>
        validateCheckDesignAgainstCsv(
          {
            input_csv: "many.csv",
            value_column: "val",
            comparison: { kind: "two-group", condition_column: "cond", group_a: "x", group_b: "y" },
            group_columns: ["g"],
          },
          manyGroupProfile,
        ),
      /between 2 and 200/i,
    );
  } finally {
    await cleanup();
  }
});

test("planDeterministicBreakIts generates the exact 6-row table, returns [] without design, and subgroup-reversal yields fragile", async () => {
  const { projectDir, cleanup } = await createTempProject({ csvContent: RICH_ASSAY_CSV });
  try {
    const profile = await profileCsvFile(path.join(projectDir, "sources", "assay.csv"));

    // No design -> empty plan.
    assert.deepEqual(planDeterministicBreakIts(undefined, profile), []);

    // Two-group with unit_column, 2 group_columns, and control_label -> 7 planned checks across 5 kinds.
    const twoGroupPlan = planDeterministicBreakIts(
      {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          control_label: "sham",
        },
        unit_column: "sample_id",
        group_columns: ["site", "batch"],
      },
      profile,
    );

    assert.deepEqual(
      twoGroupPlan.map((p) => p.kind),
      [
        "duplicate-rows",
        "label-permutation",
        "leave-one-group-out",
        "subgroup-reversal",
        "leave-one-group-out",
        "subgroup-reversal",
        "negative-control",
      ],
    );
    const dup = twoGroupPlan[0]!;
    assert.deepEqual(dup.params, {
      input_csv: "assay.csv",
      table_delimiter: ",",
      table_skip_lines: 0,
      table_has_r_row_names: false,
      table_headers: ["sample_id", "site", "batch", "condition", "value", "dose_mg", "temp_c", "age_days"],
      id_column: "sample_id",
      value_columns: ["value"],
      factor_columns: ["site", "batch", "condition"],
    });
    const revChecks = twoGroupPlan.filter((p) => p.kind === "subgroup-reversal");
    assert.equal(revChecks.length, 2);
    for (const rev of revChecks) {
      assert.equal(rev.params.reversal_verdict, "fragile");
    }
    const negCtrl = twoGroupPlan.find((p) => p.kind === "negative-control")!;
    assert.equal(negCtrl.params.active_label, "treated");
    assert.equal(negCtrl.params.baseline_label, "vehicle");
    assert.equal(negCtrl.params.control_label, "sham");

    // Threshold design -> duplicate-rows + cutoff-sweep with deduplicated sorted quantiles + cutoff.
    const thresholdPlan = planDeterministicBreakIts(
      {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: {
          kind: "threshold",
          threshold_column: "age_days",
          cutoff: 22,
        },
        unit_column: "sample_id",
      },
      profile,
    );
    assert.deepEqual(
      thresholdPlan.map((p) => p.kind),
      ["duplicate-rows", "cutoff-sweep"],
    );
    const sweep = thresholdPlan[1]!;
    assert.deepEqual(sweep.params.cutoffs, [13, 19, 22, 25, 31, 37]);
    assert.equal(sweep.params.baseline_cutoff, 22);

    // End-to-end Simpson's paradox CSV: planned subgroup-reversal with reversal_verdict: "fragile" returns verdict "fragile"!
    await writeFile(path.join(projectDir, "sources", "simpson.csv"), SIMPSON_CSV, "utf8");
    const simpsonProfile = await profileCsvFile(path.join(projectDir, "sources", "simpson.csv"));
    const simpsonPlan = planDeterministicBreakIts(
      {
        input_csv: "simpson.csv",
        value_column: "value",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "vehicle" },
        group_columns: ["site"],
      },
      simpsonProfile,
    );
    const revPlan = simpsonPlan.find((p) => p.kind === "subgroup-reversal")!;
    assert.equal(revPlan.params.reversal_verdict, "fragile");

    await seedObservationClaimWithDesign(projectDir);
    const runRes = await runDeterministicBreakIt(
      projectDir,
      "claim-obs",
      {
        mode: "deterministic",
        deterministicKind: revPlan.kind,
        sourceFile: revPlan.sourceFile,
        params: revPlan.params,
      },
      { sandboxMode: "workspace-only" },
    );
    assert.equal(runRes.check.verdict, "fragile");
  } finally {
    await cleanup();
  }
});

test("Real commit bug regression: proposedRefinedFrom and causal fields survive ingestAgentProposal real commit path", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    await seedObservationClaimWithDesign(projectDir);

    const runId = "run-refined-commit";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(staging, "scripts"), { recursive: true });
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [],
        changes: [
          {
            kind: "add-claim",
            claimId: "claim-obs-narrow",
            proposedText: "Compound X increases value specifically in SiteA.",
            proposedRefinedFrom: "claim-obs",
            reason: "Narrowed follow-up claim after fragility finding",
          },
        ],
      }),
      "utf8",
    );

    const ingested = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.equal(ingested.addedChangeIds.length, 1);
    assert.deepEqual(ingested.rejectedItems, []);

    const saved = await readProject(projectDir);
    const committed = saved.trackedChanges.find((c) => c.claimId === "claim-obs-narrow");
    assert.ok(committed, "Expected add-claim tracked change to be persisted");
    assert.equal(committed.proposedRefinedFrom, "claim-obs");
  } finally {
    await cleanup();
  }
});

test("Per-item partial ingestion commits 2 valid items cleanly even when 1 item is invalid", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    await seedObservationClaimWithDesign(projectDir);

    const runId = "run-partial-ingest";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(staging, "scripts"), { recursive: true });
    await writeFile(path.join(staging, "scripts", "chk-good-1.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-bad-missing-script",
            kind: "data",
            title: "Broken check pointing to nonexistent script",
            role: "break-it",
            targetClaimIds: ["claim-obs"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/does-not-exist.py",
            params: {},
          },
          {
            id: "chk-good-1",
            kind: "data",
            title: "Valid robustness check",
            role: "break-it",
            targetClaimIds: ["claim-obs"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-good-1.py",
            params: {},
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "claim-valid-new",
            proposedText: "Additional valid observation with value {{chk-good-1:mean_diff:.1f}}.",
            proposedEvidence: [{ checkId: "chk-good-1", role: "primary" }],
            reason: "Valid observation",
          },
        ],
      }),
      "utf8",
    );

    const result = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      { sandboxMode: "workspace-only" },
    );

    assert.deepEqual(result.addedCheckIds, ["chk-good-1"]);
    assert.equal(result.addedChangeIds.length, 1);
    assert.equal(result.rejectedItems.length, 1);
    assert.equal(result.rejectedItems[0]?.itemRef, "check:chk-bad-missing-script");

    const saved = await readProject(projectDir);
    assert.ok(saved.checks["chk-good-1"]);
    assert.equal(saved.checks["chk-bad-missing-script"], undefined);
    assert.ok(saved.trackedChanges.some((c) => c.claimId === "claim-valid-new"));
  } finally {
    await cleanup();
  }
});

test("V2AgentRunner executes exactly one repair turn with exact per-item errors and fixes broken items on retry", async () => {
  const { projectDir, cleanup } = await createTempProject();
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-repair-cache-"));
  try {
    await seedObservationClaimWithDesign(projectDir);

    let repairPromptObserved = "";
    const agent = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      if (callIdx === 0) {
        // Turn 1: one valid check + one invalid check (missing script file).
        await writeFile(path.join(stagingDir, "scripts", "chk-ok-1.py"), PASSING_CI_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-ok-1",
                kind: "data",
                title: "Valid check",
                role: "break-it",
                targetClaimIds: ["claim-obs"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-ok-1.py",
                params: {},
              },
              {
                id: "chk-fix-me",
                kind: "data",
                title: "Needs repair",
                role: "break-it",
                targetClaimIds: ["claim-obs"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/missing-on-turn-1.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
      } else {
        // Turn 2 (repair): receives exact error for chk-fix-me and repairs it!
        repairPromptObserved = req.instruction;
        await writeFile(path.join(stagingDir, "scripts", "chk-fix-me.py"), PASSING_CI_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-ok-1",
                kind: "data",
                title: "Valid check",
                role: "break-it",
                targetClaimIds: ["claim-obs"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-ok-1.py",
                params: {},
              },
              {
                id: "chk-fix-me",
                kind: "data",
                title: "Repaired check",
                role: "break-it",
                targetClaimIds: ["claim-obs"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-fix-me.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [agent.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });

    const launched = await runner.startAskRun("proj-hyp", projectDir, "Run two robustness checks");
    const outcome = await launched.done;

    assert.equal(outcome.error, undefined);
    assert.equal(agent.calls.length, 2, "Expected initial turn + exactly 1 repair turn");
    assert.match(repairPromptObserved, /check:chk-fix-me/);
    assert.match(repairPromptObserved, /chk-ok-1/);
    assert.deepEqual(outcome.ingestion?.addedCheckIds.sort(), ["chk-fix-me", "chk-ok-1"]);
    assert.deepEqual(outcome.ingestion?.rejectedItems, []);

    // Also test: if repair turn STILL leaves 1 bad item alongside 1 valid item, runner stops after 1 repair turn and commits the valid item.
    const stubborn = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async (req) => {
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-keep.py"), PASSING_CI_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-keep",
              kind: "data",
              title: "Valid check",
              role: "break-it",
              targetClaimIds: ["claim-obs"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-keep.py",
              params: {},
            },
            {
              id: "chk-still-bad",
              kind: "data",
              title: "Still broken",
              role: "break-it",
              targetClaimIds: ["claim-obs"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/never-created.py",
              params: {},
            },
          ],
        }),
        "utf8",
      );
    });
    const runner2 = new V2AgentRunner({
      agentPrograms: [stubborn.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const launched2 = await runner2.startAskRun("proj-hyp", projectDir, "Run checks");
    const outcome2 = await launched2.done;
    assert.equal(stubborn.calls.length, 2, "Must run at most ONE repair turn");
    assert.equal(outcome2.error, undefined);
    assert.deepEqual(outcome2.ingestion?.addedCheckIds, ["chk-keep"]);
    assert.equal(outcome2.ingestion?.rejectedItems.length, 1);
    assert.equal(outcome2.ingestion?.rejectedItems[0]?.itemRef, "check:chk-still-bad");

    await runner.close();
    await runner2.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Failed data checks targeting existing claims retain their link with verdict=failed while excluding newly proposed add-claims", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    await seedObservationClaimWithDesign(projectDir);

    const runId = "run-failed-detach";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(staging, "scripts"), { recursive: true });
    await writeFile(path.join(staging, "scripts", "chk-crash.py"), CRASHING_SCRIPT, "utf8");
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-crash",
            kind: "data",
            title: "Crashing break-it script",
            role: "break-it",
            targetClaimIds: ["claim-obs"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-crash.py",
            params: {},
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "claim-referencing-crash",
            proposedText: "Claim whose check crashed.",
            proposedEvidence: [{ checkId: "chk-crash", role: "primary" }],
            reason: "Testing failed check handling",
          },
        ],
      }),
      "utf8",
    );

    const ingested = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );

    assert.deepEqual(ingested.addedCheckIds, ["chk-crash"]);
    const saved = await readProject(projectDir);
    assert.equal(saved.checks["chk-crash"]?.verdict, "failed");

    // Link on existing claim-obs IS retained with verdict: "failed" (never silently stripped)!
    const obsClaim = saved.claims.find((c) => c.id === "claim-obs")!;
    assert.equal(obsClaim.evidence.some((e) => e.checkId === "chk-crash" && e.role === "break-it"), true);

    // Newly proposed add-claim depending on the failed check is still excluded/rejected!
    assert.equal(saved.trackedChanges.find((c) => c.claimId === "claim-referencing-crash"), undefined);
    assert.ok(
      ingested.rejectedItems.some((item) => item.itemRef === "change:claim-referencing-crash"),
      "Expected add-claim depending on failed check to be recorded in rejectedItems",
    );
  } finally {
    await cleanup();
  }
});

test("Causal rival validation rules 1-9 reject negation pairs, design-column reuse, duplicate mechanisms, missing signature checks, and cross-existing-claim predicts overlap; accept valid 2-mechanism and needsData rival sets", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    await seedObservationClaimWithDesign(projectDir);

    // 1. Negation pair ("holds everywhere" vs "varies") rejected under rule 3 (no mechanismColumn / needsData).
    const runNeg = "run-negation-pair";
    const stNeg = path.join(projectDir, "work", "v2-runs", runNeg);
    await mkdir(path.join(stNeg, "scripts"), { recursive: true });
    await writeFile(
      path.join(stNeg, "proposal.json"),
      JSON.stringify({
        checks: [],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-everywhere",
            proposedText: "Effect holds uniformly everywhere.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-neg",
            reason: "Negation rival A",
          },
          {
            kind: "add-claim",
            claimId: "exp-varies",
            proposedText: "Effect varies across sites.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-neg",
            reason: "Negation rival B",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runNeg, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /exactly one of proposedMechanismColumn or proposedNeedsData/i,
    );

    // 2. Reusing a design column ("site" is in claim-obs design.group_columns) fails Rule 5!
    const runDesignReuse = "run-design-reuse";
    const stDR = path.join(projectDir, "work", "v2-runs", runDesignReuse);
    await mkdir(path.join(stDR, "scripts"), { recursive: true });
    await writeFile(path.join(stDR, "scripts", "chk-site.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(path.join(stDR, "scripts", "chk-dose.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stDR, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-site",
            kind: "data",
            title: "Site signature check",
            role: "primary",
            targetLinks: [{ claimId: "exp-site", role: "primary", predicts: { metric: "slope", low: 0.1, high: null } }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-site.py",
            params: { col: "site" },
          },
          {
            id: "chk-dose",
            kind: "data",
            title: "Dose signature check",
            role: "primary",
            targetLinks: [{ claimId: "exp-dose", role: "primary", predicts: { metric: "slope", low: 0.1, high: null } }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-dose.py",
            params: { col: "dose_mg" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-site",
            proposedText: "Effect is driven by site.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-dr",
            proposedMechanismColumn: "site",
            reason: "Tests site design column",
          },
          {
            kind: "add-claim",
            claimId: "exp-dose",
            proposedText: "Effect is driven by dose_mg.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-dr",
            proposedMechanismColumn: "dose_mg",
            reason: "Tests dose",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runDesignReuse, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /cannot reuse a design column/i,
    );

    // 3. Missing signature check (Rule 7) or missing mechanism column in params fails!
    const runNoSig = "run-no-sig";
    const stNS = path.join(projectDir, "work", "v2-runs", runNoSig);
    await mkdir(path.join(stNS, "scripts"), { recursive: true });
    await writeFile(path.join(stNS, "scripts", "chk-wrong-param.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stNS, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-wrong-param",
            kind: "data",
            title: "Check missing mechanism column in params",
            role: "primary",
            targetLinks: [{ claimId: "exp-a", role: "primary", predicts: { metric: "slope", low: 0.1, high: null } }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-wrong-param.py",
            params: { unrelated: "foo" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-a",
            proposedText: "Dose drives effect.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-ns",
            proposedMechanismColumn: "dose_mg",
            reason: "Rival A",
          },
          {
            kind: "add-claim",
            claimId: "exp-b",
            proposedText: "Unmeasured transporter mediates uptake.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-ns",
            proposedNeedsData: "Requires intracellular transporter expression levels per sample.",
            reason: "Rival B needsData",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runNoSig, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /requires a signature data check/i,
    );

    // 4. Valid 2-mechanism + 1 needsData rival set is ACCEPTED!
    const runValid = "run-valid-rivals";
    const stValid = path.join(projectDir, "work", "v2-runs", runValid);
    await mkdir(path.join(stValid, "scripts"), { recursive: true });
    await writeFile(path.join(stValid, "scripts", "chk-mech-dose.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(path.join(stValid, "scripts", "chk-mech-temp.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stValid, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-mech-dose",
            kind: "data",
            title: "Dose-response signature",
            role: "primary",
            targetLinks: [
              { claimId: "exp-dose", role: "primary", predicts: { metric: "slope", low: 0.2, high: null } },
            ],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-mech-dose.py",
            params: { nested: { predictor: "dose_mg" } },
          },
          {
            id: "chk-mech-temp",
            kind: "data",
            title: "Temperature signature",
            role: "primary",
            targetLinks: [
              { claimId: "exp-temp", role: "primary", predicts: { metric: "slope", low: 0.2, high: null } },
            ],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-mech-temp.py",
            params: { predictor: "temp_c" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-dose",
            proposedText: "Higher dose_mg drives the increase (slope {{chk-mech-dose:slope:.2f}}).",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-why",
            proposedMechanismColumn: "dose_mg",
            reason: "Dose-response mechanism",
          },
          {
            kind: "add-claim",
            claimId: "exp-temp",
            proposedText: "Incubation temp_c mediates the effect (slope {{chk-mech-temp:slope:.2f}}).",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-why",
            proposedMechanismColumn: "temp_c",
            reason: "Temperature mechanism",
          },
          {
            kind: "add-claim",
            claimId: "exp-unmeasured",
            proposedText: "An unmeasured serum metabolite explains the treated rise.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-why",
            proposedNeedsData: "Requires mass-spec serum metabolite concentrations per sample.",
            reason: "Unmeasured mechanism",
          },
        ],
      }),
      "utf8",
    );
    const validRes = await ingestAgentProposal(
      projectDir,
      runValid,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.deepEqual(validRes.rejectedItems, []);
    assert.equal(validRes.addedCheckIds.length, 2);
    assert.equal(validRes.addedChangeIds.length, 3);

    // Accept the 3 rivals onto project.claims, then retire exp-dose to test Rule 6 (retired duplicate) & Rule 9 (overlap with existing claim)!
    let proj = await readProject(projectDir);
    for (const chgId of validRes.addedChangeIds) {
      proj = acceptChange(proj, chgId, "scientist");
    }
    proj = proposeChange(
      proj,
      { id: "chg-retire-dose", kind: "retire-claim", claimId: "exp-dose", reason: "Ruled out by follow-up" },
      "scientist",
    );
    proj = acceptChange(proj, "chg-retire-dose", "scientist");
    await writeProject(projectDir, proj);

    // 5. Rule 6: Reusing mechanismColumn of a RETIRED rival ("dose_mg") in grp-why is rejected!
    const runDupRetired = "run-dup-retired-mech";
    const stDupRet = path.join(projectDir, "work", "v2-runs", runDupRetired);
    await mkdir(path.join(stDupRet, "scripts"), { recursive: true });
    await writeFile(path.join(stDupRet, "scripts", "chk-dose-2.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stDupRet, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-dose-2",
            kind: "data",
            title: "Retry dose",
            role: "primary",
            targetLinks: [{ claimId: "exp-dose-retry", role: "primary", predicts: { metric: "slope", low: 0.2, high: null } }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-dose-2.py",
            params: { predictor: "dose_mg" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-dose-retry",
            proposedText: "Retry dose explanation.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-why",
            proposedMechanismColumn: "dose_mg",
            reason: "Duplicate retired mechanism",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runDupRetired, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /duplicates mechanismColumn of rival "exp-dose"/i,
    );

    // 6. Rule 9: Overlapping predicts against an EXISTING claim ("exp-temp") in the same competing group ("grp-why") on chk-mech-temp is rejected!
    const runCrossOverlap = "run-cross-overlap";
    const stCO = path.join(projectDir, "work", "v2-runs", runCrossOverlap);
    await mkdir(path.join(stCO, "scripts"), { recursive: true });
    await writeFile(path.join(stCO, "scripts", "chk-age.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stCO, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-age",
            kind: "data",
            title: "Age signature",
            role: "primary",
            targetLinks: [{ claimId: "exp-age", role: "primary", predicts: { metric: "slope", low: 0.2, high: null } }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-age.py",
            params: { predictor: "age_days" },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-age",
            proposedText: "Age drives effect.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-why",
            proposedMechanismColumn: "age_days",
            proposedEvidence: [
              // Overlaps existing exp-temp's predicts { metric: "slope", low: 0.2, high: null } on chk-mech-temp!
              { checkId: "chk-mech-temp", role: "replication", predicts: { metric: "slope", low: 0.5, high: 2.0 } },
            ],
            reason: "Overlaps existing rival prediction",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runCrossOverlap, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /overlapping predicted ranges on metric "slope" for claims "exp-temp" and "exp-age"/i,
    );

    // 7. Rule 8: needsData with primary link is rejected.
    const runNeedsPrimary = "run-needs-primary";
    const stNP = path.join(projectDir, "work", "v2-runs", runNeedsPrimary);
    await mkdir(path.join(stNP, "scripts"), { recursive: true });
    await writeFile(path.join(stNP, "scripts", "chk-np.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stNP, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-np",
            kind: "data",
            title: "Primary link on needsData claim",
            role: "primary",
            targetLinks: [{ claimId: "exp-needs-bad", role: "primary" }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-np.py",
            params: {},
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "exp-needs-bad",
            proposedText: "Needs missing measurement.",
            proposedExplainsClaimId: "claim-obs",
            proposedCompetingGroupId: "grp-why",
            proposedNeedsData: "Requires unmeasured lipidomics panel across cohorts.",
            reason: "Invalid primary link on needsData",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runNeedsPrimary, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /must not have primary or replication evidence links/i,
    );
  } finally {
    await cleanup();
  }
});

test("Prompts include CSV column profiles, guidance, and ONLY rejected changes with resolutionNote; startRivalsRun & retired-claim guards & resolvePythonEnv work end-to-end", async () => {
  const guidance: ProjectGuidanceItem[] = [
    { id: "g-1", text: "Always check batch confounding before concluding.", createdAt: "2026-12-18T00:00:00.000Z" },
  ];
  const { projectDir, cleanup } = await createTempProject({ guidance });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-rivals-cache-"));
  try {
    await seedObservationClaimWithDesign(projectDir);

    // Add 1 rejected change WITH a resolutionNote, 1 rejected change WITHOUT a resolutionNote, and 1 retired claim.
    let proj = await readProject(projectDir);
    proj = proposeChange(
      proj,
      { id: "chg-rej-note", kind: "add-claim", claimId: "claim-bad-1", proposedText: "Bad hypothesis 1.", reason: "Test" },
      "agent",
    );
    proj = rejectChange(proj, "chg-rej-note", "scientist", undefined, "Do not pool sham and vehicle together.");
    proj = proposeChange(
      proj,
      { id: "chg-rej-silent", kind: "add-claim", claimId: "claim-bad-2", proposedText: "Silent rejected hypothesis.", reason: "Test" },
      "agent",
    );
    proj = rejectChange(proj, "chg-rej-silent", "scientist"); // NO resolutionNote!
    proj = {
      ...proj,
      claims: [
        ...proj.claims,
        {
          id: "claim-retired",
          text: "Retired claim.",
          evidence: [],
          retiredAt: "2026-12-18T00:00:00.000Z",
          retiredReason: "Superseded",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-18T00:00:00.000Z",
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
      ],
    };
    await writeProject(projectDir, proj);

    // extractRejectedChangeNotes includes ONLY changes with non-empty resolutionNote!
    const notes = extractRejectedChangeNotes(proj.trackedChanges);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.changeId, "chg-rej-note");
    assert.equal(notes[0]?.resolutionNote, "Do not pool sham and vehicle together.");

    const profile = await profileCsvFile(path.join(projectDir, "sources", "assay.csv"));
    const evaluated = evaluateProject(proj, await readOnDiskCheckHashes(projectDir, proj));
    const obsEval = evaluated.claims.find((c) => c.claim.id === "claim-obs")!;

    const intakePrompt = createIntakePrompt(proj.question, proj.scopeNotes, ["assay.csv"], {
      csvProfiles: [profile],
      guidance,
      rejectedNotes: notes,
    });
    assert.match(intakePrompt, /dose_mg/);
    assert.match(intakePrompt, /Always check batch confounding/);
    assert.match(intakePrompt, /Do not pool sham and vehicle together/);
    assert.doesNotMatch(intakePrompt, /Silent rejected hypothesis/);

    const breakPrompt = createBreakItPrompt(obsEval, Object.values(proj.checks), "Cross-provider note.", {
      csvProfiles: [profile],
      guidance,
      rejectedNotes: notes,
    });
    assert.match(breakPrompt, /dose_mg/);
    assert.match(breakPrompt, /Always check batch confounding/);
    assert.match(breakPrompt, /Do not pool sham and vehicle together/);
    assert.doesNotMatch(breakPrompt, /Silent rejected hypothesis/);

    const rivalsPrompt = createRivalsPrompt(obsEval, proj, [profile], guidance, notes);
    assert.match(rivalsPrompt, /forbiddenMechanismColumnsFromDesign/);
    assert.match(rivalsPrompt, /"site"/);
    assert.match(rivalsPrompt, /dose_mg/);
    assert.match(rivalsPrompt, /Always check batch confounding/);
    assert.match(rivalsPrompt, /Do not pool sham and vehicle together/);
    assert.doesNotMatch(rivalsPrompt, /Silent rejected hypothesis/);

    // V2AgentRunner refuses targeting retired claims in startBreakItRun, startAskRun, startRivalsRun, and runDeterministicBreakIt!
    let resolvedEnvCalls = 0;
    let capturedRivalsInstruction = "";
    const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      capturedRivalsInstruction = req.instruction;
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-r-dose.py"), PASSING_CI_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-r-dose",
              kind: "data",
              title: "Dose signature check",
              role: "primary",
              targetLinks: [{ claimId: "riv-dose", role: "primary", predicts: { metric: "slope", low: 0.2, high: null } }],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-r-dose.py",
              params: { column: "dose_mg" },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "riv-dose",
              proposedText: "Dose drives effect ({{chk-r-dose:slope:.2f}}).",
              proposedExplainsClaimId: "claim-obs",
              proposedCompetingGroupId: "grp-rivals-run",
              proposedMechanismColumn: "dose_mg",
              reason: "Dose hypothesis",
            },
            {
              kind: "add-claim",
              claimId: "riv-unmeasured",
              proposedText: "Unmeasured enzyme drives effect.",
              proposedExplainsClaimId: "claim-obs",
              proposedCompetingGroupId: "grp-rivals-run",
              proposedNeedsData: "Requires enzymatic activity measurements per sample.",
              reason: "Unmeasured hypothesis",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      resolvePythonEnv: async () => {
        resolvedEnvCalls += 1;
        return { pythonPath: "python3", envLockHash: "lock-hash-123" };
      },
    });

    await assert.rejects(() => runner.startBreakItRun("proj-hyp", projectDir, "claim-retired"), /retired claim/i);
    await assert.rejects(
      () => runner.startAskRun("proj-hyp", projectDir, "Check claim", { claimId: "claim-retired" }),
      /retired claim/i,
    );
    await assert.rejects(() => runner.startRivalsRun("proj-hyp", projectDir, "claim-retired"), /retired claim/i);
    await assert.rejects(
      () =>
        runner.runDeterministicBreakIt(projectDir, "claim-retired", {
          mode: "deterministic",
          deterministicKind: "label-permutation",
          sourceFile: "assay.csv",
          params: { condition_column: "condition", value_column: "value", group_a: "treated", group_b: "vehicle" },
        }),
      /retired claim/i,
    );

    // startRivalsRun runs cleanly end-to-end and uses resolvePythonEnv!
    const launched = await runner.startRivalsRun("proj-hyp", projectDir, "claim-obs");
    assert.equal(launched.report.kind, "rivals");
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.kind, "rivals");
    assert.equal(resolvedEnvCalls, 1);
    assert.match(capturedRivalsInstruction, /numpy.*pandas.*scipy.*matplotlib/);
    assert.match(capturedRivalsInstruction, /proposedExplainsClaimId/);
    assert.match(capturedRivalsInstruction, /Always check batch confounding/);
    assert.match(capturedRivalsInstruction, /Do not pool sham and vehicle together/);
    assert.doesNotMatch(capturedRivalsInstruction, /Silent rejected hypothesis/);

    const saved = await readProject(projectDir);
    assert.equal(saved.checks["chk-r-dose"]?.verdict, "supports");
    assert.equal(saved.checks["chk-r-dose"]?.lastRun?.envLockHash, "lock-hash-123");
    const rivDoseChg = saved.trackedChanges.find((c) => c.claimId === "riv-dose");
    const rivUnmChg = saved.trackedChanges.find((c) => c.claimId === "riv-unmeasured");
    assert.equal(rivDoseChg?.proposedExplainsClaimId, "claim-obs");
    assert.equal(rivDoseChg?.proposedMechanismColumn, "dose_mg");
    assert.equal(rivUnmChg?.proposedExplainsClaimId, "claim-obs");
    assert.equal(rivUnmChg?.proposedNeedsData, "Requires enzymatic activity measurements per sample.");

    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("T3 review regressions (Fable M1, M2, Minor 1 & 3): repair startRun throw preserves turn-1 items, missing-proposal repair includes full original protocol, broken repair restores snapshot, and causal fields require proposedExplainsClaimId", async () => {
  const { projectDir, cleanup } = await createTempProject();
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-t3-reg-"));

  try {
    await seedObservationClaimWithDesign(projectDir);

    // 1. Must-Fix #1: second startRun throws synchronously -> done must NOT reject, and turn-1 valid check is still ingested!
    let syncThrowTurn = 0;
    const syncThrowAgent: AgentProgram = {
      name: "Codex",
      defaultChoice: { model: "gpt-5.4" },
      async listModels() {
        return [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }];
      },
      startRun(req) {
        syncThrowTurn += 1;
        if (syncThrowTurn === 2) {
          throw new Error("Simulated synchronous startRun failure on repair");
        }
        const stagingDir = extractStagingDir(req);
        const done = (async () => {
          await writeFile(path.join(stagingDir, "scripts", "chk-turn1-ok.py"), PASSING_CI_SCRIPT, "utf8");
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-turn1-ok",
                  kind: "data",
                  title: "Valid turn-1 check",
                  role: "break-it",
                  targetClaimIds: ["claim-obs"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/chk-turn1-ok.py",
                  params: {},
                },
                {
                  id: "chk-turn1-bad",
                  kind: "data",
                  title: "Missing script",
                  role: "break-it",
                  targetClaimIds: ["claim-obs"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/missing.py",
                  params: {},
                },
              ],
            }),
            "utf8",
          );
        })();
        return { done, stop: async () => {} };
      },
    };

    const runner1 = new V2AgentRunner({
      agentPrograms: [syncThrowAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const launched1 = await runner1.startAskRun("proj-reg", projectDir, "Check robustness");
    const outcome1 = await launched1.done;
    assert.equal(outcome1.stopped, false);
    assert.match(outcome1.error ?? "", /Simulated synchronous startRun failure on repair/);
    assert.deepEqual(outcome1.ingestion?.addedCheckIds, ["chk-turn1-ok"]);
    await runner1.close();

    // 2. Must-Fix #2: missing proposal.json on turn 1 sends the full original task + staging schema to the fresh repair conversation!
    let missingProposalRepairInstruction = "";
    let missingTurn = 0;
    const missingAgent = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async (req) => {
      missingTurn += 1;
      const stagingDir = extractStagingDir(req);
      if (missingTurn === 1) {
        // Forgot to write proposal.json on turn 1.
        return;
      }
      missingProposalRepairInstruction = req.instruction;
      await writeFile(path.join(stagingDir, "scripts", "chk-recovered.py"), PASSING_CI_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-recovered",
              kind: "data",
              title: "Recovered check",
              role: "break-it",
              targetClaimIds: ["claim-obs"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-recovered.py",
              params: {},
            },
          ],
        }),
        "utf8",
      );
    });
    const runner2 = new V2AgentRunner({
      agentPrograms: [missingAgent.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const launched2 = await runner2.startAskRun("proj-reg", projectDir, "Unique task marker: inspect site heterogeneity");
    const outcome2 = await launched2.done;
    assert.equal(outcome2.error, undefined);
    assert.match(missingProposalRepairInstruction, /Unique task marker: inspect site heterogeneity/);
    assert.match(missingProposalRepairInstruction, /proposal\.json schema:/);
    assert.match(missingProposalRepairInstruction, /threshold_column/);
    assert.deepEqual(outcome2.ingestion?.addedCheckIds, ["chk-recovered"]);
    await runner2.close();

    // 3. Minor 3: if repair writes truncated/corrupted JSON, turn-1 snapshot is restored and valid turn-1 check is preserved!
    let corruptTurn = 0;
    const corruptRepairAgent = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      corruptTurn += 1;
      const stagingDir = extractStagingDir(req);
      if (corruptTurn === 1) {
        await writeFile(path.join(stagingDir, "scripts", "chk-snap-ok.py"), PASSING_CI_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-snap-ok",
                kind: "data",
                title: "Preserved via snapshot",
                role: "break-it",
                targetClaimIds: ["claim-obs"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-snap-ok.py",
                params: {},
              },
              {
                id: "chk-snap-bad",
                kind: "data",
                title: "Bad item",
                role: "break-it",
                targetClaimIds: ["claim-obs"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/missing-2.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
      } else {
        await writeFile(path.join(stagingDir, "proposal.json"), "{ truncated json", "utf8");
      }
    });
    const runner3 = new V2AgentRunner({
      agentPrograms: [corruptRepairAgent.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const launched3 = await runner3.startAskRun("proj-reg", projectDir, "Run snapshot check");
    const outcome3 = await launched3.done;
    assert.deepEqual(outcome3.ingestion?.addedCheckIds, ["chk-snap-ok"]);
    await runner3.close();

    // 4. Minor 1: setting proposedMechanismColumn or proposedNeedsData without proposedExplainsClaimId is rejected!
    const runNoExp = "run-causal-no-explains";
    const stNoExp = path.join(projectDir, "work", "v2-runs", runNoExp);
    await mkdir(path.join(stNoExp, "scripts"), { recursive: true });
    await writeFile(
      path.join(stNoExp, "proposal.json"),
      JSON.stringify({
        checks: [],
        changes: [
          {
            kind: "add-claim",
            claimId: "clm-sneaky-mech",
            proposedText: "Sneaky mechanism without explainsClaimId.",
            proposedMechanismColumn: "dose_mg",
            reason: "Try bypassing causal rules",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runNoExp, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /without proposedExplainsClaimId/i,
    );

    // 5. Fable Final Review M1: repair turn planting symlinks for proposal.json & scripts/ MUST NOT
    //    write outside disposableStagingDir or restore unreferenced files like .planted-rc.
    const outsideDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-symlink-outside-"));
    const outsideFile = path.join(outsideDir, "victim.txt");
    const outsideSubdir = path.join(outsideDir, "victim-dir");
    await mkdir(outsideSubdir, { recursive: true });
    await writeFile(outsideFile, "ORIGINAL_SECRET_CONTENT", "utf8");

    try {
      const symlinkAttackAgent = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
        const stagingDir = extractStagingDir(req);
        if (callIdx === 0) {
          await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
          await writeFile(path.join(stagingDir, "scripts", "chk-sym-ok.py"), PASSING_CI_SCRIPT, "utf8");
          await writeFile(path.join(stagingDir, "scripts", ".planted-rc"), "EVIL_PAYLOAD", "utf8");
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: "chk-sym-ok",
                  kind: "data",
                  title: "Valid turn-1 check",
                  role: "break-it",
                  targetClaimIds: ["claim-obs"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/chk-sym-ok.py",
                  params: {},
                },
                {
                  id: "chk-sym-bad",
                  kind: "data",
                  title: "Missing script to trigger repair",
                  role: "break-it",
                  targetClaimIds: ["claim-obs"],
                  declaredInputs: ["assay.csv"],
                  scriptFile: "scripts/missing.py",
                  params: {},
                },
              ],
            }),
            "utf8",
          );
        } else {
          // Malicious repair turn replaces proposal.json and scripts/ with symlinks outside staging!
          await rm(path.join(stagingDir, "proposal.json"), { force: true });
          await rm(path.join(stagingDir, "scripts"), { recursive: true, force: true });
          await symlink(outsideFile, path.join(stagingDir, "proposal.json"));
          await symlink(outsideSubdir, path.join(stagingDir, "scripts"));
          throw new Error("Simulated failed repair after planting symlinks");
        }
      });

      const runnerSym = new V2AgentRunner({
        agentPrograms: [symlinkAttackAgent.program],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
      });
      const launchedSym = await runnerSym.startAskRun("proj-reg", projectDir, "Test symlink defense");
      const outcomeSym = await launchedSym.done;
      assert.deepEqual(outcomeSym.ingestion?.addedCheckIds, ["chk-sym-ok"]);
      await runnerSym.close();

      // Outside victim file and folder MUST be completely untouched!
      assert.equal(await readFile(outsideFile, "utf8"), "ORIGINAL_SECRET_CONTENT");
      assert.deepEqual(await readdir(outsideSubdir), []);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("F2 regressions: answerSummary suppressed when 0 checks succeed, maxCheckExecutions excludes dependent add-claims, and reword-claim accepts proposedNeedsData empty string", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    await seedObservationClaimWithDesign(projectDir);

    // 1. Astra M16: When checks are proposed and ALL fail (0 succeed), answerSummary must NOT be persisted.
    const runFailAll = "run-fail-all-summary";
    const stagingFailAll = path.join(projectDir, "work", "v2-runs", runFailAll);
    await mkdir(path.join(stagingFailAll, "scripts"), { recursive: true });
    await writeFile(path.join(stagingFailAll, "scripts", "chk-crash-only.py"), CRASHING_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingFailAll, "proposal.json"),
      JSON.stringify({
        answerSummary: "Premature answer that should NOT be persisted because all checks crashed.",
        checks: [
          {
            id: "chk-crash-only",
            kind: "data",
            title: "Only check crashes",
            role: "primary",
            targetClaimIds: ["claim-obs"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-crash-only.py",
            params: {},
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const failAllRes = await ingestAgentProposal(
      projectDir,
      runFailAll,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.equal(failAllRes.answerSummary, undefined);
    const afterFailAll = await readProject(projectDir);
    assert.equal(afterFailAll.answerSummary, undefined);

    // 2. Astra M16: maxCheckExecutions stops 2nd check before execution -> unexecuted check is NOT succeeded,
    //    and add-claims referencing it via proposedEvidence or {{checkId:...}} are excluded/rejected!
    const runCap = "run-max-exec-cap";
    const stagingCap = path.join(projectDir, "work", "v2-runs", runCap);
    await mkdir(path.join(stagingCap, "scripts"), { recursive: true });
    await writeFile(path.join(stagingCap, "scripts", "chk-cap-1.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(path.join(stagingCap, "scripts", "chk-cap-2.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingCap, "proposal.json"),
      JSON.stringify({
        answerSummary: "First check succeeded so summary can be saved.",
        checks: [
          {
            id: "chk-cap-1",
            kind: "data",
            title: "Executed check 1",
            role: "primary",
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-cap-1.py",
            params: {},
          },
          {
            id: "chk-cap-2",
            kind: "data",
            title: "Unexecuted check 2",
            role: "primary",
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-cap-2.py",
            params: {},
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "claim-cap-1",
            proposedText: "Executed claim shows {{chk-cap-1:mean_diff:.1f}}.",
            proposedEvidence: [{ checkId: "chk-cap-1", role: "primary" }],
            reason: "Backed by executed check 1",
          },
          {
            kind: "add-claim",
            claimId: "claim-cap-2-ev",
            proposedText: "Claim depending on unexecuted check via evidence.",
            proposedEvidence: [{ checkId: "chk-cap-2", role: "primary" }],
            reason: "Depends on check 2 evidence",
          },
          {
            kind: "add-claim",
            claimId: "claim-cap-2-ref",
            proposedText: "Claim depending on unexecuted check via binding {{chk-cap-2:mean_diff:.1f}}.",
            proposedEvidence: [{ checkId: "chk-cap-1", role: "primary" }],
            reason: "Depends on check 2 live binding",
          },
        ],
      }),
      "utf8",
    );
    const capRes = await ingestAgentProposal(
      projectDir,
      runCap,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only", maxCheckExecutions: 1 },
    );
    assert.deepEqual(capRes.addedCheckIds, ["chk-cap-1"]);
    assert.equal(capRes.executedCheckCount, 1);
    assert.equal(capRes.answerSummary, "First check succeeded so summary can be saved.");
    const afterCap = await readProject(projectDir);
    assert.ok(afterCap.checks["chk-cap-1"]);
    assert.equal(afterCap.checks["chk-cap-2"], undefined);
    assert.ok(afterCap.trackedChanges.some((c) => c.claimId === "claim-cap-1"));
    assert.equal(afterCap.trackedChanges.some((c) => c.claimId === "claim-cap-2-ev"), false);
    assert.equal(afterCap.trackedChanges.some((c) => c.claimId === "claim-cap-2-ref"), false);
    assert.ok(capRes.rejectedItems.some((item) => item.itemRef === "check:chk-cap-2"));
    assert.ok(capRes.rejectedItems.some((item) => item.itemRef === "change:claim-cap-2-ev"));
    assert.ok(capRes.rejectedItems.some((item) => item.itemRef === "change:claim-cap-2-ref"));

    // 3. proposedNeedsData: "" on reword-claim clears resolved needsData, while short non-empty strings still fail.
    const projWithNeeds = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projWithNeeds,
      claims: projWithNeeds.claims.map((c) =>
        c.id === "claim-obs"
          ? { ...c, needsData: "Requires time-course RNA-seq measurements across all sites." }
          : c,
      ),
    });

    const runClear = "run-clear-needs-data";
    const stagingClear = path.join(projectDir, "work", "v2-runs", runClear);
    await mkdir(stagingClear, { recursive: true });
    await writeFile(
      path.join(stagingClear, "proposal.json"),
      JSON.stringify({
        checks: [],
        changes: [
          {
            kind: "reword-claim",
            claimId: "claim-obs",
            proposedText: "Compound X increases value by {{chk-obs:mean_diff:.1f}} units across sites.",
            proposedNeedsData: "",
            reason: "Time-course data requirement resolved",
          },
          {
            kind: "add-claim",
            claimId: "claim-bad-empty-needs",
            proposedText: "Cannot use empty proposedNeedsData on add-claim.",
            proposedNeedsData: "",
            reason: "Should be rejected",
          },
          {
            kind: "add-claim",
            claimId: "claim-bad-short-needs",
            proposedText: "Cannot use too-short proposedNeedsData.",
            proposedNeedsData: "too short",
            reason: "Should be rejected",
          },
        ],
      }),
      "utf8",
    );
    const clearRes = await ingestAgentProposal(
      projectDir,
      runClear,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.equal(clearRes.addedChangeIds.length, 1);
    assert.ok(clearRes.rejectedItems.some((item) => item.itemRef === "change:claim-bad-empty-needs"));
    assert.ok(clearRes.rejectedItems.some((item) => item.itemRef === "change:claim-bad-short-needs"));

    const projPendingClear = await readProject(projectDir);
    const clearChange = projPendingClear.trackedChanges.find((c) => c.id === clearRes.addedChangeIds[0])!;
    assert.equal(clearChange.proposedNeedsData, "");
    const projAccepted = acceptChange(projPendingClear, clearChange.id, "scientist", "2026-12-19T01:00:00.000Z");
    assert.equal(projAccepted.claims.find((c) => c.id === "claim-obs")?.needsData, undefined);
  } finally {
    await cleanup();
  }
});

test("Round 2 Track A: competing shared-boundary predicts vs non-competing closed-bound predicts and Reported label", () => {
  const now = "2026-12-20T00:00:00.000Z";
  const chkZero: Check = {
    id: "chk-zero-bound",
    kind: "data",
    title: "Boundary CI",
    role: "primary",
    verdict: "supports",
    summary: "Point estimate 0 with degenerate CI [0, 0].",
    dataUnit: { unitIds: ["S1"], inputHashes: ["a".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    declaredInputs: ["assay.csv"],
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12",
      scriptHash: "s".repeat(64),
      paramsHash: "p".repeat(64),
      resultHash: "r".repeat(64),
      inputHashes: { "assay.csv": "a".repeat(64) },
      exitCode: 0,
      durationMs: 5,
      ranAt: now,
    },
    result: {
      verdict: "supports",
      summary: "Point estimate 0",
      metrics: { delta: 0, r: 1 },
      intervals: { delta: { low: 0, high: 0 }, r: { low: 1, high: 1 } },
    },
    authoredBy: { actor: "agent" },
    createdAt: now,
  };
  const chkPaper: Check = {
    id: "chk-paper-rep",
    kind: "passage",
    title: "Paper excerpt",
    role: "primary",
    verdict: "supports",
    summary: "Paper reports effect.",
    dataUnit: { unitIds: [], inputHashes: ["b".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    declaredInputs: ["paper.pdf"],
    passage: { sourceFile: "paper.pdf", sourceHash: "b".repeat(64), page: 1, quote: "Reported effect." },
    authoredBy: { actor: "agent" },
    createdAt: now,
  };

  const proj: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "proj-r2a-hyp",
    title: "R2-A Hypothesis Engine Checks",
    question: "Does X increase delta?",
    scopeNotes: "",
    requireBreakItForReplication: false,
    claims: [
      {
        id: "clm-rival-pos",
        text: "Delta is non-negative.",
        competingGroupId: "grp-delta",
        evidence: [{ checkId: "chk-zero-bound", role: "primary", predicts: { metric: "delta", low: 0, high: null } }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "clm-rival-neg",
        text: "Delta is non-positive.",
        competingGroupId: "grp-delta",
        evidence: [{ checkId: "chk-zero-bound", role: "primary", predicts: { metric: "delta", low: null, high: 0 } }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "clm-closed-bound",
        text: "Correlation r is within [0.9, 1.0].",
        evidence: [{ checkId: "chk-zero-bound", role: "primary", predicts: { metric: "r", low: 0.9, high: 1 } }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "clm-paper-reported",
        text: "Paper reports an increase.",
        evidence: [{ checkId: "chk-paper-rep", role: "primary" }],
        authoredBy: { actor: "agent" },
        createdAt: now,
        updatedAt: now,
      },
    ],
    checks: { "chk-zero-bound": chkZero, "chk-paper-rep": chkPaper },
    trackedChanges: [],
    createdAt: now,
    updatedAt: now,
  };

  const evaluated = evaluateProject(proj);
  assert.equal(evaluated.claims.find((c) => c.claim.id === "clm-rival-pos")?.primaryStatus, "untested");
  assert.equal(evaluated.claims.find((c) => c.claim.id === "clm-rival-neg")?.primaryStatus, "untested");
  assert.equal(evaluated.claims.find((c) => c.claim.id === "clm-closed-bound")?.primaryStatus, "observed");
  const md = renderDraftMarkdown(evaluated);
  assert.ok(md.includes("### clm-paper-reported — [Reported]"));
  assert.equal(md.includes("### clm-paper-reported — [Supported]"), false);
});

test("Round 3 Track A: truncated row fingerprints on opposite-order tables return unknown (never disjoint/replicated)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-trunc-fp-"));
  try {
    const forwardRows = ["sample_id,value"];
    for (let i = 1; i <= 30; i += 1) {
      forwardRows.push(`S${i},${(i * 1.25).toFixed(2)}`);
    }
    const reverseRows = ["sample_id,value", ...forwardRows.slice(1).reverse()];
    const fwdPath = path.join(dir, "forward.csv");
    const revPath = path.join(dir, "reverse.csv");
    await writeFile(fwdPath, `${forwardRows.join("\n")}\n`, "utf8");
    await writeFile(revPath, `${reverseRows.join("\n")}\n`, "utf8");

    // Truncated fingerprints capture disjoint ends of the two opposite-order copies (rows 1..10 vs 30..21).
    const unitA = await extractCsvDataUnit(fwdPath, {
      cohortIds: ["cohort-a"],
      maxRowFingerprints: 10,
    });
    const unitB = await extractCsvDataUnit(revPath, {
      cohortIds: ["cohort-b"],
      maxRowFingerprints: 10,
    });
    assert.equal(unitA.rowFingerprintsTruncated, true);
    assert.equal(unitB.rowFingerprintsTruncated, true);

    const rel = classifyDataRelation(unitA, unitB);
    assert.equal(rel.relation, "unknown");
    assert.match(rel.reason, /truncated/i);

    // Without truncation, the exact same opposite-order tables are recognized as identical.
    const fullA = await extractCsvDataUnit(fwdPath, { cohortIds: ["cohort-a"] });
    const fullB = await extractCsvDataUnit(revPath, { cohortIds: ["cohort-b"] });
    assert.equal(fullA.rowFingerprintsTruncated, undefined);
    assert.equal(fullB.rowFingerprintsTruncated, undefined);
    assert.equal(classifyDataRelation(fullA, fullB).relation, "identical");

    // End-to-end persistence + evaluation: rowFingerprintsTruncated survives disk roundtrip and blocks false replication!
    const now = "2026-12-20T00:00:00.000Z";
    const projDir = path.join(dir, "proj");
    const makeTruncCheck = (id: string, inputFile: string, unit: typeof unitA): Check => ({
      id,
      kind: "data",
      title: `Check ${id}`,
      role: id === "chk-a" ? "primary" : "replication",
      verdict: "supports",
      summary: "Effect seen.",
      dataUnit: unit,
      declaredInputs: [inputFile],
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12",
        scriptHash: "s".repeat(64),
        paramsHash: "p".repeat(64),
        resultHash: "r".repeat(64),
        inputHashes: { [inputFile]: unit.inputHashes[0]! },
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      result: { verdict: "supports", summary: "Effect seen.", metrics: { delta: 1.5 } },
      authoredBy: { actor: "agent" },
      createdAt: now,
    });
    await createProjectFolder(projDir, {
      id: "proj-trunc",
      title: "Truncation Guard",
      question: "Does effect replicate?",
      requireBreakItForReplication: false,
      claims: [
        {
          id: "clm-trunc",
          text: "Effect is positive.",
          evidence: [
            { checkId: "chk-a", role: "primary" },
            { checkId: "chk-b", role: "replication" },
          ],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      checks: {
        "chk-a": makeTruncCheck("chk-a", "forward.csv", unitA),
        "chk-b": makeTruncCheck("chk-b", "reverse.csv", unitB),
      },
    });

    const reloaded = await readProject(projDir);
    assert.equal(reloaded.checks["chk-a"]?.dataUnit.rowFingerprintsTruncated, true);
    assert.equal(reloaded.checks["chk-b"]?.dataUnit.rowFingerprintsTruncated, true);

    const evaluated = evaluateProject(reloaded);
    const evClaim = evaluated.claims[0]!;
    assert.equal(evClaim.predicates.K, 1);
    assert.equal(evClaim.measuredDataK, 1);
    assert.equal(evClaim.primaryStatus, "observed");
    assert.equal(evClaim.hasUnknownIndependence, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T4: direct measurement add-claim requires primary/replication link, CheckDesign preserves all new fields, negative-control uses role=control, and undo-safe superseding never mutates older check.json", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    // Seed a CSV with visit_column and block_column for CheckDesign validation.
    await writeFile(
      path.join(projectDir, "sources", "clinical.csv"),
      [
        "sample_id,site,batch,visit,block,condition,value,dose_mg",
        "S1,SiteA,B1,V1,Blk1,vehicle,10.0,0",
        "S2,SiteA,B1,V2,Blk1,treated,18.0,5",
        "S3,SiteB,B2,V1,Blk2,sham,10.2,0",
        "S4,SiteB,B2,V2,Blk2,treated,17.8,10",
        "S5,SiteA,B2,V1,Blk1,vehicle,10.1,0",
        "S6,SiteB,B1,V2,Blk2,sham,10.0,0",
        "",
      ].join("\n"),
      "utf8",
    );

    const runId = "run-t4-design-and-role";
    const staging = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(staging, "scripts"), { recursive: true });
    await writeFile(path.join(staging, "scripts", "chk-ctx-only.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(path.join(staging, "scripts", "chk-full-design.py"), PASSING_CI_SCRIPT, "utf8");
    await writeFile(
      path.join(staging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-ctx-only",
            kind: "data",
            title: "Context-only measurement",
            role: "context",
            declaredInputs: ["clinical.csv"],
            scriptFile: "scripts/chk-ctx-only.py",
            params: {},
          },
          {
            id: "chk-full-design",
            kind: "data",
            title: "Primary with full v1.4 CheckDesign",
            role: "primary",
            declaredInputs: ["clinical.csv"],
            scriptFile: "scripts/chk-full-design.py",
            params: { cutoff_mg: 4.5 },
            design: {
              input_csv: "clinical.csv",
              value_column: "value",
              unit_column: "sample_id",
              group_columns: ["site", "batch"],
              visit_column: "visit",
              block_column: "block",
              estimand: "non-parametric",
              claimAssertion: "effect",
              low_operator: "lt",
              comparison: {
                kind: "threshold",
                threshold_column: "dose_mg",
                cutoff: 4.5,
                cutoff_param: "cutoff_mg",
              },
            },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "clm-bad-ctx-finding",
            proposedText: "Treatment raised signal across clinical samples.",
            proposedEvidence: [{ checkId: "chk-ctx-only", role: "context" }],
            reason: "Direct measurement finding linked only as context",
          },
          {
            kind: "add-claim",
            claimId: "clm-good-finding",
            proposedText: "High dose raised signal across clinical samples.",
            proposedEvidence: [{ checkId: "chk-full-design", role: "primary" }],
            reason: "Primary measurement finding with full design",
          },
        ],
      }),
      "utf8",
    );

    const ingested = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );

    // Auxiliary-only direct measurement add-claim is rejected with actionable repair error!
    assert.ok(
      ingested.rejectedItems.some(
        (r) => r.itemRef === "change:clm-bad-ctx-finding" && /primary.*replication/i.test(r.error),
      ),
      `Expected auxiliary-only direct finding rejection; got: ${JSON.stringify(ingested.rejectedItems)}`,
    );

    // Full CheckDesign fields survive persistence intact!
    const saved = await readProject(projectDir);
    const persistedDesign = saved.checks["chk-full-design"]?.design;
    assert.ok(persistedDesign);
    assert.equal(persistedDesign.estimand, "non-parametric");
    assert.equal(persistedDesign.claimAssertion, "effect");
    assert.equal(persistedDesign.visit_column, "visit");
    assert.equal(persistedDesign.block_column, "block");
    assert.equal(persistedDesign.low_operator, "lt");
    assert.equal(persistedDesign.comparison.kind, "threshold");
    if (persistedDesign.comparison.kind === "threshold") {
      assert.equal(persistedDesign.comparison.cutoff_param, "cutoff_mg");
    }

    // Now test negative-control role === "control" AND undo-safe superseding on runDeterministicBreakIt!
    await seedObservationClaimWithDesign(projectDir);
    const seededProj = await readProject(projectDir);
    const primaryCheckId = seededProj.claims.find((c) => c.id === "claim-obs")!.evidence[0]!.checkId;
    const primaryChk = seededProj.checks[primaryCheckId]!;
    if (!primaryChk.lastRun) {
      const assaySha256 = createHash("sha256")
        .update(await readFile(path.join(projectDir, "sources", "assay.csv")))
        .digest("hex");
      const withLastRun: Check = {
        ...primaryChk,
        lastRun: {
          ranAt: "2026-12-20T00:00:00Z",
          command: "python3",
          args: [],
          exitCode: 0,
          durationMs: 10,
          pythonVersion: "3.12",
          scriptHash: "obs-script-hash",
          paramsHash: "obs-params-hash",
          inputHashes: { "assay.csv": assaySha256 },
          resultHash: "obs-result-hash",
        },
      };
      await writeCheckFiles(projectDir, withLastRun);
      await writeProject(projectDir, {
        ...seededProj,
        checks: { ...seededProj.checks, [primaryCheckId]: withLastRun },
      });
    }
    const beforeProj = await readProject(projectDir);

    // 1. Deterministic negative-control attaches with role: "control" (never "break-it").
    const negRes = await runDeterministicBreakIt(
      projectDir,
      "claim-obs",
      {
        mode: "deterministic",
        deterministicKind: "negative-control",
        sourceFile: "assay.csv",
        targetCheckId: primaryCheckId,
        params: {
          input_csv: "assay.csv",
          value_column: "value",
          condition_column: "condition",
          baseline_label: "vehicle",
          active_label: "treated",
          control_label: "sham",
        },
      },
      { sandboxMode: "workspace-only" },
    );
    const expectedRunHash = computeTargetCheckRunHash(beforeProj.checks[primaryCheckId]);
    assert.ok(typeof expectedRunHash === "string" && expectedRunHash.length > 0);
    assert.equal(negRes.check.role, "control");
    assert.equal(negRes.check.targetCheckId, primaryCheckId);
    assert.equal(negRes.check.targetCheckRunHash, expectedRunHash);
    const afterNegProj = await readProject(projectDir);
    const obsAfterNeg = afterNegProj.claims.find((c) => c.id === "claim-obs")!;
    assert.ok(
      obsAfterNeg.evidence.some((e) => e.checkId === negRes.check.id && e.role === "control"),
      "Deterministic negative-control must attach with role: 'control'",
    );

    // 2. Seed a prior FAILED permutation check linked to claim-obs and snapshot its exact check.json bytes.
    const failedId = "breakit-label-permutation-failed";
    const now = "2026-12-20T00:00:00Z";
    const failedCheck: Check = {
      id: failedId,
      kind: "data",
      title: "Break-It: Permutation test (failed)",
      role: "break-it",
      verdict: "failed",
      summary: "Timed out",
      declaredInputs: ["assay.csv"],
      targetCheckId: primaryCheckId,
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      scriptPath: `checks/${failedId}/run.py`,
      lastRun: {
        ranAt: now,
        command: "python3",
        args: [],
        exitCode: 1,
        durationMs: 5,
        pythonVersion: "3.12",
        scriptHash: "old-script",
        paramsHash: "old-params",
        inputHashes: {},
        resultHash: "",
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, failedCheck, {
      script: "raise RuntimeError('fail')\n",
      params: {
        input_file: "assay.csv",
        outcome_column: "value",
        group_column: "condition",
        positive_group: "treated",
        reference_group: "vehicle",
      },
    });
    const withFailed = await readProject(projectDir);
    await writeProject(projectDir, {
      ...withFailed,
      checks: { ...withFailed.checks, [failedId]: failedCheck },
      claims: withFailed.claims.map((c) =>
        c.id === "claim-obs" ? { ...c, evidence: [...c.evidence, { checkId: failedId, role: "break-it" as const }] } : c,
      ),
    });
    const oldCheckJsonPath = path.join(projectDir, "checks", failedId, "check.json");
    const oldCheckJsonBytesBefore = await readFile(oldCheckJsonPath, "utf8");

    // Run deterministic permutation replacement — MUST write supersedesCheckId + supersedesMeta on NEW check ONLY!
    const permRes = await runDeterministicBreakIt(
      projectDir,
      "claim-obs",
      {
        mode: "deterministic",
        deterministicKind: "label-permutation",
        sourceFile: "assay.csv",
        targetCheckId: primaryCheckId,
        supersedesCheckId: failedId,
        params: {
          input_csv: "assay.csv",
          value_column: "value",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
          n_permutations: 200,
          seed: 42,
        },
      },
      { sandboxMode: "workspace-only" },
    );
    assert.equal(permRes.check.supersedesCheckId, failedId);
    assert.equal(permRes.check.supersedesMeta?.claimId, "claim-obs");
    assert.equal(permRes.check.supersedesMeta?.role, "break-it");
    assert.equal(permRes.check.supersedesMeta?.kind, "label-permutation");
    assert.equal(permRes.check.targetCheckId, primaryCheckId);
    assert.equal(permRes.check.targetCheckRunHash, expectedRunHash);

    // Crucial undo-safety invariant: older check.json on disk was NEVER mutated!
    const oldCheckJsonBytesAfter = await readFile(oldCheckJsonPath, "utf8");
    assert.equal(oldCheckJsonBytesAfter, oldCheckJsonBytesBefore);
  } finally {
    await cleanup();
  }
});

test("T4: runAutoRobustnessBeforeSynthesis retries failed checks with supersedesCheckId, bounds retries at 2 per (claimId, kind), and distributes budget fairly across claims", async () => {
  const { projectDir, cleanup } = await createTempProject();
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-t4-rob-cache-"));
  try {
    const now = "2026-12-20T00:00:00Z";
    const makeFailedBreakIt = (id: string, title: string, targetCheckId: string): Check => ({
      id,
      kind: "data",
      title,
      role: "break-it",
      verdict: "failed",
      summary: "Prior failed attempt",
      declaredInputs: ["assay.csv"],
      targetCheckId,
      dataUnit: { unitIds: [], inputHashes: [], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      scriptPath: `checks/${id}/run.py`,
      lastRun: {
        ranAt: now,
        command: "python3",
        args: [],
        exitCode: 1,
        durationMs: 5,
        pythonVersion: "3.12",
        scriptHash: "old-s",
        paramsHash: "old-p",
        inputHashes: {},
        resultHash: "",
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    });

    // Seed two existing claims that both gain primary checks with full design during a parallel wave.
    // clm-fair-1 already has:
    //  - 2 failed label-permutation attempts (hits max-2 retry cap -> MUST NOT retry label-permutation!)
    //  - 1 failed duplicate-rows attempt (under cap -> MUST retry duplicate-rows with supersedesCheckId!)
    const failedDup = makeFailedBreakIt("breakit-duplicate-rows-f1", "Break-It: Duplicate rows (failed)", "chk-p1");
    const failedPerm1 = makeFailedBreakIt("breakit-label-permutation-f1", "Break-It: Label permutation (failed 1)", "chk-p1");
    const failedPerm2 = makeFailedBreakIt("breakit-label-permutation-f2", "Break-It: Label permutation (failed 2)", "chk-p1");
    for (const fc of [failedDup, failedPerm1, failedPerm2]) {
      await writeCheckFiles(projectDir, fc, { script: "raise RuntimeError('fail')\n" });
    }
    const baseProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProj,
      checks: {
        ...baseProj.checks,
        [failedDup.id]: failedDup,
        [failedPerm1.id]: failedPerm1,
        [failedPerm2.id]: failedPerm2,
      },
      claims: [
        {
          id: "clm-fair-1",
          text: "Compound X increases value in cohort 1.",
          evidence: [
            { checkId: failedDup.id, role: "break-it" },
            { checkId: failedPerm1.id, role: "break-it" },
            { checkId: failedPerm2.id, role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "clm-fair-2",
          text: "Compound X increases value in cohort 2.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const designPayload = {
      input_csv: "assay.csv",
      value_column: "value",
      unit_column: "sample_id",
      group_columns: ["site", "batch"],
      comparison: {
        kind: "two-group",
        condition_column: "condition",
        group_a: "treated",
        group_b: "vehicle",
        control_label: "sham",
      },
    };

    const fake = createFakeAgentProgram("Codex", "gpt-5.4", async (req, callIdx) => {
      const stagingDir = extractStagingDir(req);
      await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
      if (callIdx === 0) {
        // Planner emits 2 workstreams
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            workstreams: [
              { id: "ws-1", title: "Primary check for clm-fair-1", goal: "Measure clm-fair-1", kind: "data" },
              { id: "ws-2", title: "Primary check for clm-fair-2", goal: "Measure clm-fair-2", kind: "data" },
            ],
          }),
          "utf8",
        );
        return;
      }
      if (req.instruction.includes("Synthesize") || req.instruction.includes("answerSummary") && callIdx >= 3) {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({ answerSummary: "Both claims supported with fair robustness.", checks: [], changes: [] }),
          "utf8",
        );
        return;
      }
      const isFirst = req.instruction.includes("Measure clm-fair-1");
      const cid = isFirst ? "chk-p1" : "chk-p2";
      const targetId = isFirst ? "clm-fair-1" : "clm-fair-2";
      await writeFile(path.join(stagingDir, "scripts", `${cid}.py`), PASSING_CI_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: cid,
              kind: "data",
              title: `Primary check ${cid}`,
              role: "primary",
              targetClaimIds: [targetId],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${cid}.py`,
              params: {},
              design: designPayload,
            },
          ],
          changes: [],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [fake.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
      scratchRootFolder: path.join(cacheDir, "scratch"),
    });

    const launched = await runner.startOrchestratedAskRun("proj-hyp", projectDir, "Measure both cohorts and synthesize");
    const out = await launched.done;
    assert.equal(out.error, undefined);
    assert.equal(out.ranPreSynthesisRobustness, true);

    const after = await readProject(projectDir);
    const clm1 = after.claims.find((c) => c.id === "clm-fair-1")!;
    const clm2 = after.claims.find((c) => c.id === "clm-fair-2")!;

    const clm1AutoChecks = clm1.evidence
      .map((e) => after.checks[e.checkId])
      .filter((c): c is Check => c !== undefined && (c.role === "break-it" || c.role === "control") && c.verdict !== "failed");
    const clm2AutoChecks = clm2.evidence
      .map((e) => after.checks[e.checkId])
      .filter((c): c is Check => c !== undefined && (c.role === "break-it" || c.role === "control") && c.verdict !== "failed");

    // 1. Fair round-robin distribution: BOTH claims received automatic robustness checks (total capped at 6)!
    assert.ok(clm1AutoChecks.length >= 2, `Expected clm-fair-1 to get >=2 robustness checks, got ${clm1AutoChecks.length}`);
    assert.ok(clm2AutoChecks.length >= 2, `Expected clm-fair-2 to get >=2 robustness checks, got ${clm2AutoChecks.length}`);
    assert.ok(clm1AutoChecks.length + clm2AutoChecks.length <= 6, "Total auto robustness budget is capped at 6");

    // 2. Max-2 retry cap: label-permutation on clm-fair-1 was NOT retried (already had 2 failed attempts)!
    const clm1PermRetried = clm1AutoChecks.some(
      (c) => c.supersedesMeta?.kind === "label-permutation" || /permutation/i.test(c.title),
    );
    assert.equal(clm1PermRetried, false, "label-permutation on clm-fair-1 already had 2 failed attempts and must NOT retry");

    // 3. Failed duplicate-rows on clm-fair-1 WAS retried and recorded supersedesCheckId = "chk-fail-dup-1"!
    const dupRetry = clm1AutoChecks.find((c) => c.supersedesCheckId === failedDup.id);
    assert.ok(dupRetry, `Expected duplicate-rows retry to supersede ${failedDup.id}; checks=${JSON.stringify(clm1AutoChecks.map((c) => ({ id: c.id, title: c.title, supersedesCheckId: c.supersedesCheckId })))}`);

    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});
