// Comprehensive tests for Deep Dive v2 Full Auto mode, project snapshots & undo,
// persisted plain-language briefings, deterministic Break-It priority & deduplication,
// retired-claim filtering, and needsData -> data-insufficient stop classification.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { LocalFakeV2AgentProgram } from "../../src/agent-programs/app-agent-program.ts";
import { startServer } from "../../src/server/server.ts";
import { V2AgentRunner } from "../../src/v2/agent-runner.ts";
import {
  applyFullAutoPolicies,
  classifyCompetingOutcome,
  V2AutopilotController,
} from "../../src/v2/autopilot.ts";
import {
  BRIEFING_FILE,
  buildPersistedBriefing,
  readPersistedBriefing,
  writePersistedBriefing,
} from "../../src/v2/briefing.ts";
import {
  CheckRerunFailedError,
  findTargetDesignMismatches,
  runDataCheck,
  updateCheckParamsAndRerun,
} from "../../src/v2/check-runner.ts";
import { createLabelPermutationScript, createNegativeControlScript } from "../../src/v2/break-it.ts";
import { planDeterministicBreakIts } from "../../src/v2/break-it-plan.ts";
import { profileCsvFile } from "../../src/v2/csv-profile.ts";
import { computeTargetCheckRunHash, evaluateProject } from "../../src/v2/evaluator.ts";
import { exportReproducibleBundle } from "../../src/v2/export-runner.ts";
import { setAllowWebSearch } from "../../src/v2/search-log.ts";
import {
  consumeAllOtherSnapshots,
  createFullAutoSnapshot,
  finalizeFullAutoSnapshot,
  getLatestUndoableSnapshot,
  SnapshotStaleError,
  undoFullAutoSnapshot,
} from "../../src/v2/snapshot.ts";
import {
  createProjectFolder,
  readProject,
  sha256File,
  writeProject,
} from "../../src/v2/store.ts";
import { computeBriefingDiff, proposeChange } from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, DraftProject } from "../../src/v2/types.ts";
import { waitUntilGone } from "../stand-in-helpers.ts";

const execFileAsync = promisify(execFile);

const MULTI_SITE_CSV = [
  "sample_id,site,batch,condition,value",
  "S1,SiteA,B1,vehicle,10.0",
  "S2,SiteA,B1,vehicle,10.2",
  "S3,SiteA,B1,treated,18.0",
  "S4,SiteA,B1,treated,18.4",
  "S5,SiteB,B2,vehicle,9.8",
  "S6,SiteB,B2,vehicle,10.1",
  "S7,SiteB,B2,treated,17.9",
  "S8,SiteB,B2,treated,18.2",
  "S9,SiteC,B1,vehicle,10.3",
  "S10,SiteC,B2,vehicle,9.9",
  "S11,SiteC,B1,treated,18.1",
  "S12,SiteC,B2,treated,18.5",
  "",
].join("\n");

const PRIMARY_WITH_SVG_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_path = Path("sources") / params["input_csv"]
    vals = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            vals[row["condition"]].append(float(row["value"]))
    diff = (sum(vals["treated"]) / len(vals["treated"])) - (sum(vals["vehicle"]) / len(vals["vehicle"]))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#fff"/></svg>\\n',
        encoding="utf-8",
    )
    payload = {
        "verdict": "supports" if diff > 3.0 else "contradicts",
        "summary": f"Treated exceeds vehicle by {diff:.2f} units.",
        "metrics": {"mean_diff": round(diff, 4)},
        "intervals": {"mean_diff": {"low": round(diff - 0.5, 4), "high": round(diff + 0.5, 4)}},
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const MECHANISM_SIGNATURE_SCRIPT = `import argparse
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    val = float(params.get("reported_effect", 1.5))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#fff"/></svg>\\n',
        encoding="utf-8",
    )
    payload = {
        "verdict": "supports",
        "summary": f"Mechanism signature effect is {val:.2f}.",
        "metrics": {"mech_effect": val},
        "intervals": {"mech_effect": {"low": val - 0.1, "high": val + 0.1}},
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const PASSING_AGENT_BREAKIT_SCRIPT = `import argparse
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    _ = json.loads(Path(args.params).read_text(encoding="utf-8"))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "figure.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="#fff"/></svg>\\n',
        encoding="utf-8",
    )
    payload = {
        "verdict": "supports",
        "summary": "Independent adversarial model stress test passed.",
        "metrics": {"robust": True},
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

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

function assertNoJargonInBriefingProse(briefing: ReturnType<typeof buildPersistedBriefing>): void {
  const proseStrings: string[] = [
    briefing.oneSentenceAnswer,
    briefing.runLogSummary,
    ...briefing.whatHeld.map((h) => h.summary),
    ...briefing.whatRuledOut.flatMap((r) => [r.summary, r.reason]),
    ...briefing.whatCannotBeDecided.flatMap((u) => [u.summary, ...(u.needsData ? [u.needsData] : [])]),
    ...briefing.decisionsForUser.flatMap((d) => [d.summary, d.reason]),
  ];
  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/\bK\s*[:=]\s*\d+/i, "raw K-count notation"],
    [/\bawaiting-user-review\b/i, "raw stop-reason awaiting-user-review"],
    [/\bnot-separable\b/i, "raw stop-reason not-separable"],
    [/\bone-supported-survivor\b/i, "raw stop-reason one-supported-survivor"],
    [/\bdata-insufficient\b/i, "raw stop-reason data-insufficient"],
    [/\bnone-survived\b/i, "raw stop-reason none-survived"],
    [/\brun-budget-reached\b/i, "raw stop-reason run-budget-reached"],
    [/\btime-budget-reached\b/i, "raw stop-reason time-budget-reached"],
    [/\bclaim-[a-z0-9-]+\b/i, "raw claim ID"],
    [/\bchk-[a-z0-9-]+\b/i, "raw check ID"],
    [/\bbreakit-[a-z0-9-]+\b/i, "raw deterministic break-it ID"],
    [/\bchg-[a-z0-9-]+\b/i, "raw tracked change ID"],
  ];

  for (const text of proseStrings) {
    for (const [pattern, label] of forbiddenPatterns) {
      assert.doesNotMatch(text, pattern, `Unexpected ${label} in plain-language briefing prose: ${JSON.stringify(text)}`);
    }
  }
}

test("snapshot & undo restores claims.json and project.json byte-for-byte, removes new check dirs, and blocks replay/traversal", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-snap-"));
  const projectDir = path.join(root, "proj");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-snap",
      title: "Snapshot Test",
      question: "Does undo restore exact bytes?",
      scopeNotes: "",
    });
    const claimsBefore = await readFile(path.join(projectDir, "claims.json"), "utf8");
    const projectBefore = await readFile(path.join(projectDir, "project.json"), "utf8");

    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined);

    const created = await createFullAutoSnapshot(projectDir, "ap-run-1");
    // Fable Final Review M2: an unfinalized snapshot (e.g. after crash/force-quit) MUST NOT be undoable!
    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined);
    await assert.rejects(() => undoFullAutoSnapshot(projectDir, created.snapshotId), SnapshotStaleError);

    // Mutate claims.json, project.json, add a check dir, and write briefing.json.
    const proj = await readProject(projectDir);
    const now = new Date().toISOString();
    await writeProject(projectDir, {
      ...proj,
      title: "Mutated Title",
      claims: [
        {
          id: "claim-added",
          text: "Added during Full Auto.",
          evidence: [],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });
    const addedCheckDir = path.join(projectDir, "checks", "chk-new-1");
    await mkdir(addedCheckDir, { recursive: true });
    await writeFile(path.join(addedCheckDir, "check.json"), "{}\n", "utf8");
    await writeFile(path.join(projectDir, BRIEFING_FILE), '{"mode":"full-auto"}\n', "utf8");

    // Once finalized, snapshot becomes undoable with exact post-session hashes & check list.
    await finalizeFullAutoSnapshot(projectDir, created.snapshotId);
    const latest = await getLatestUndoableSnapshot(projectDir);
    assert.equal(latest?.snapshotId, created.snapshotId);
    assert.equal(latest?.runId, "ap-run-1");

    // Path traversal snapshotId must be rejected.
    await assert.rejects(() => undoFullAutoSnapshot(projectDir, "../claims"), /Invalid snapshotId/);

    // Undo restores exact bytes and removes new check dir & briefing.json.
    const undone = await undoFullAutoSnapshot(projectDir, created.snapshotId);
    assert.deepEqual(undone.restoredChecksRemoved, ["chk-new-1"]);
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsBefore);
    assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectBefore);
    assert.equal(
      await stat(addedCheckDir).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.equal(
      await stat(path.join(projectDir, BRIEFING_FILE)).then(
        () => true,
        () => false,
      ),
      false,
    );

    // Snapshot is now consumed: getLatestUndoableSnapshot returns undefined and second undo fails.
    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined);
    await assert.rejects(() => undoFullAutoSnapshot(projectDir, created.snapshotId), /already been undone/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildPersistedBriefing produces plain scientific prose with zero raw IDs/jargon, caps decisions at 3, excludes redundant retire-claim, and tolerates corrupt briefing.json", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-briefing-"));
  const projectDir = path.join(root, "proj");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-brief",
      title: "Briefing Test",
      question: "What explains the signal?",
      scopeNotes: "",
    });
    const now = "2026-12-18T12:00:00.000Z";
    const emptyUnit = {
      unitKind: "global" as const,
      unitIds: ["S1", "S2"],
      inputHashes: ["h1"],
      derivedFromHashes: [],
      cohortIds: ["c1"],
      rowFingerprintCounts: {},
    };
    const fakeLastRun = {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "Python 3.12.0",
      scriptHash: "s1",
      paramsHash: "p1",
      inputHashes: { "assay.csv": "h1" },
      resultHash: "r1",
      exitCode: 0,
      durationMs: 10,
      ranAt: now,
    };
    const chkSupport: Check = {
      id: "chk-main-1",
      kind: "data",
      title: "Primary assay",
      role: "primary",
      verdict: "supports",
      summary: "Signal rose by 8.0 units in chk-main-1.",
      dataUnit: emptyUnit,
      declaredInputs: ["assay.csv"],
      result: {
        verdict: "supports",
        summary: "Signal rose by 8.0 units.",
        metrics: { mean_diff: 8.0 },
        figurePath: "figure.svg",
      },
      lastRun: fakeLastRun,
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };
    const chkContra: Check = {
      id: "chk-contra-1",
      kind: "data",
      title: "Contradiction check",
      role: "primary",
      verdict: "contradicts",
      summary: "Contradicts claim-contra (K = 1) due to flat control response.",
      dataUnit: emptyUnit,
      declaredInputs: ["assay.csv"],
      result: {
        verdict: "contradicts",
        summary: "Control response remained flat, ruling out claim-contra.",
        metrics: { mean_diff: 0.1 },
      },
      lastRun: fakeLastRun,
      authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      createdAt: now,
    };

    const baseProject = await readProject(projectDir);
    const beforeEval = evaluateProject(baseProject);

    let afterProject: DraftProject = {
      ...baseProject,
      checks: { "chk-main-1": chkSupport, "chk-contra-1": chkContra },
      claims: [
        {
          id: "claim-held",
          text: "Candidate hypothesis. Treated samples show an {{chk-main-1:mean_diff:.1f}}-unit increase.",
          evidence: [{ checkId: "chk-main-1", role: "primary" as const }],
          authoredBy: { actor: "agent" as const, agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-contra",
          text: "The effect is driven solely by a batch offset.",
          evidence: [{ checkId: "chk-contra-1", role: "primary" as const }],
          authoredBy: { actor: "agent" as const, agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-needs",
          text: "Direct receptor binding mediates the effect.",
          evidence: [],
          needsData: "Requires cell-free receptor binding kinetics.",
          authoredBy: { actor: "agent" as const, agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };

    // Propose 5 pending changes including a redundant retire-claim on already-contradicted claim-contra.
    afterProject = proposeChange(
      afterProject,
      {
        id: "chg-redundant-retire",
        kind: "retire-claim",
        claimId: "claim-contra",
        reason: "Already contradicted by chk-contra-1.",
      },
      "agent",
      now,
    );
    for (let i = 1; i <= 4; i += 1) {
      afterProject = proposeChange(
        afterProject,
        {
          id: `chg-add-${i}`,
          kind: "add-claim",
          claimId: `claim-extra-${i}`,
          proposedText: `Additional finding number ${i}.`,
          reason: `Proposed after inspecting claim-held (K = 1, awaiting-user-review).`,
        },
        "agent",
        now,
      );
    }

    const afterEval = evaluateProject(afterProject);
    const diff = computeBriefingDiff(beforeEval, afterEval, {
      elapsedMs: 12_000,
      stopReason: "data-insufficient",
    });

    const briefing = buildPersistedBriefing(beforeEval, afterEval, diff, {
      runId: "ap-1234",
      mode: "full-auto",
      stopReason: "data-insufficient",
      runsCompleted: 4,
      elapsedMs: 12_000,
      undoAvailable: true,
      snapshotId: "snap-1234",
    });

    assertNoJargonInBriefingProse(briefing);
    assert.equal(briefing.whatHeld.length, 1);
    assert.equal(briefing.whatHeld[0]?.claimId, "claim-held");
    assert.equal(briefing.whatHeld[0]?.figureCheckId, "chk-main-1");
    assert.equal(briefing.whatRuledOut.length, 1);
    assert.equal(briefing.whatRuledOut[0]?.claimId, "claim-contra");
    assert.equal(briefing.whatCannotBeDecided.length, 1);
    assert.equal(briefing.whatCannotBeDecided[0]?.claimId, "claim-needs");
    assert.ok(briefing.whatCannotBeDecided[0]?.needsData?.includes("receptor binding kinetics"));

    // Decisions capped at 3 and redundant retire-claim on contradicted claim excluded!
    assert.equal(briefing.decisionsForUser.length, 3);
    assert.equal(
      briefing.decisionsForUser.some((d) => d.changeId === "chg-redundant-retire"),
      false,
      "Redundant retire-claim for an already-contradicted claim must be excluded from decisionsForUser",
    );

    // Atomic write & roundtrip read.
    await writePersistedBriefing(projectDir, briefing);
    const loaded = await readPersistedBriefing(projectDir);
    assert.deepEqual(loaded, briefing);

    // Corrupt briefing.json never crashes readPersistedBriefing.
    await writeFile(path.join(projectDir, BRIEFING_FILE), "{not valid json", "utf8");
    assert.equal(await readPersistedBriefing(projectDir), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Full Auto runs end-to-end from raw CSV with zero human input: deterministic Break-It before agent Break-It, no duplicate deterministic runs, rivals + needsData -> data-insufficient, and Undo restores byte-for-byte", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-fullauto-"));
  const projectDir = path.join(root, "proj");
  const cacheDir = path.join(root, "cache");
  const pythonsDir = path.join(root, "pythons");

  try {
    await createProjectFolder(projectDir, {
      id: "proj-fullauto",
      title: "Full Auto End-to-End Study",
      question: "Does treatment raise assay values and what mechanism explains it?",
      scopeNotes: "",
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const claimsBefore = await readFile(path.join(projectDir, "claims.json"), "utf8");

    const eventOrder: string[] = [];

    const mockClaude = createScriptedAgent("Claude", "claude-sonnet-4-6", async (request) => {
      const staging = extractStagingDir(request);
      const scriptsDir = path.join(staging, "scripts");
      await mkdir(scriptsDir, { recursive: true });

      if (request.instruction.includes("initial scientific intake")) {
        eventOrder.push("agent:intake");
        await writeFile(path.join(scriptsDir, "chk-obs.py"), PRIMARY_WITH_SVG_SCRIPT, "utf8");
        const proposal = {
          checks: [
            {
              id: "chk-obs",
              kind: "data",
              title: "Primary treated vs vehicle assay",
              role: "primary",
              declaredInputs: ["assay.csv"],
              unitColumn: "sample_id",
              unitKind: "global",
              scriptFile: "scripts/chk-obs.py",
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
              claimId: "claim-obs",
              proposedText: "Treatment increases assay value by {{chk-obs:mean_diff:.2f}} units.",
              proposedEvidence: [{ checkId: "chk-obs", role: "primary" }],
              reason: "Initial primary observation from assay.csv.",
            },
          ],
        };
        await writeFile(path.join(staging, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
        return;
      }

      if (request.instruction.includes("distinct competing causal hypotheses")) {
        eventOrder.push("agent:rivals");
        await writeFile(path.join(scriptsDir, "chk-sig-batch.py"), MECHANISM_SIGNATURE_SCRIPT, "utf8");
        const proposal = {
          checks: [
            {
              id: "chk-sig-batch",
              kind: "data",
              title: "Batch mechanism signature check",
              role: "primary",
              declaredInputs: ["assay.csv"],
              unitColumn: "sample_id",
              unitKind: "global",
              scriptFile: "scripts/chk-sig-batch.py",
              params: { input_csv: "assay.csv", column: "batch", reported_effect: 0.05 },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "expl-batch",
              proposedText: "Batch imbalance explains the observed increase.",
              proposedCompetingGroupId: "grp-mech",
              proposedExplainsClaimId: "claim-obs",
              proposedMechanismColumn: "batch",
              proposedEvidence: [
                {
                  checkId: "chk-sig-batch",
                  role: "primary",
                  predicts: { metric: "mech_effect", low: 1.0, high: null },
                },
              ],
              reason: "Testable batch confounding hypothesis.",
            },
            {
              kind: "add-claim",
              claimId: "expl-unmeasured",
              proposedText: "An unmeasured metabolic pathway explains the observed increase.",
              proposedCompetingGroupId: "grp-mech",
              proposedExplainsClaimId: "claim-obs",
              proposedNeedsData: "Requires metabolomics profiling of treated vs vehicle wells.",
              reason: "Plausible biological mechanism not measurable in assay.csv.",
            },
          ],
        };
        await writeFile(path.join(staging, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
        return;
      }

      eventOrder.push("agent:other");
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const mockCodex = createScriptedAgent("Codex", "gpt-5.4", async (request) => {
      eventOrder.push("agent:break-it");
      // Verify deterministic Break-It checks already ran and were attached to claim-obs BEFORE cross-provider agent Break-It!
      const projectNow = await readProject(projectDir);
      const claimObs = projectNow.claims.find((c) => c.id === "claim-obs");
      assert.ok(claimObs, "Expected claim-obs to exist before agent Break-It");
      const detCheckCount = claimObs.evidence.filter((e) => e.checkId.startsWith("breakit-")).length;
      assert.ok(
        detCheckCount >= 4,
        `Expected deterministic Break-It checks (duplicate-rows, label-permutation, leave-one-group-out, subgroup-reversal) to run BEFORE agent Break-It (found ${detCheckCount})`,
      );

      const staging = extractStagingDir(request);
      const scriptsDir = path.join(staging, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      await writeFile(path.join(scriptsDir, "chk-agent-bi.py"), PASSING_AGENT_BREAKIT_SCRIPT, "utf8");
      const proposal = {
        checks: [
          {
            id: "chk-agent-bi",
            kind: "data",
            title: "Cross-provider adversarial check",
            role: "break-it",
            targetClaimIds: ["claim-obs"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-agent-bi.py",
            params: { input_csv: "assay.csv" },
          },
        ],
        changes: [],
      };
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [mockClaude, mockCodex],
      packageCacheFolder: cacheDir,
      pythonsFolder: pythonsDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
      requireFigure: true,
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("proj-fullauto", projectDir, {
      mode: "full-auto",
      scope: "all",
      maxDurationMs: 60_000,
      maxRuns: 12,
      stopWhen: "separated",
      crossProviderBreakIt: true,
    });
    const finalStatus = await autopilot.waitForCompletion("proj-fullauto");

    assert.equal(finalStatus.mode, "full-auto");
    assert.equal(
      finalStatus.stopReason,
      "data-insufficient",
      `Expected competing group with live needsData explanation to stop with data-insufficient, got ${finalStatus.stopReason}`,
    );
    assert.deepEqual(eventOrder.slice(0, 3), ["agent:intake", "agent:break-it", "agent:rivals"]);

    const projectAfter = await readProject(projectDir);
    const claimObs = projectAfter.claims.find((c) => c.id === "claim-obs");
    assert.ok(claimObs);
    assert.equal(claimObs.reviewState, "unreviewed");
    assert.equal(
      projectAfter.trackedChanges.find((c) => c.claimId === "claim-obs")?.resolvedBy,
      "full-auto",
    );

    const detChecksAfterFirstRun = Object.keys(projectAfter.checks).filter((id) => id.startsWith("breakit-"));
    assert.equal(detChecksAfterFirstRun.length, 4, "Expected exactly 4 deterministic Break-It checks for 1 group_column + unit_column");

    // Verify persisted briefing was written cleanly with zero raw IDs/jargon.
    const briefing = await readPersistedBriefing(projectDir);
    assert.ok(briefing, "Expected briefing.json to be persisted after Full Auto");
    assert.equal(briefing.mode, "full-auto");
    assert.equal(briefing.undoAvailable, true);
    assertNoJargonInBriefingProse(briefing);

    // Running Full Auto a second time MUST NOT duplicate identical (scriptHash, paramsHash) deterministic Break-It checks,
    // AND because session #2 made zero disk mutations (runsCompleted === 0), it MUST discard its unfinalized snapshot
    // so session #1's Undo snapshot remains intact and usable (Astra M1 + Fable M2)!
    await autopilot.start("proj-fullauto", projectDir, {
      mode: "full-auto",
      scope: "break-it",
      maxDurationMs: 20_000,
      maxRuns: 5,
      stopWhen: "budget",
    });
    const secondStatus = await autopilot.waitForCompletion("proj-fullauto");
    assert.equal(secondStatus.runsCompleted, 0, "Re-running Full Auto break-it must skip already-run identical deterministic & agent Break-It checks");
    const projectAfterSecond = await readProject(projectDir);
    const detChecksAfterSecondRun = Object.keys(projectAfterSecond.checks).filter((id) => id.startsWith("breakit-"));
    assert.equal(detChecksAfterSecondRun.length, 4, "Must never duplicate identical (scriptHash, paramsHash) deterministic Break-It checks");

    // Session #1's snapshot is preserved across the no-op session #2; undoing it reverts session #1 byte-for-byte!
    assert.ok(briefing.snapshotId);
    const latestAfterNoop = await getLatestUndoableSnapshot(projectDir);
    assert.equal(
      latestAfterNoop?.snapshotId,
      briefing.snapshotId,
      "No-op Full Auto session must preserve the previous Undo snapshot",
    );
    await undoFullAutoSnapshot(projectDir, latestAfterNoop!.snapshotId);
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsBefore);
    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined, "No older snapshot becomes undoable after undo");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Full Auto policy respects scientist-confirmed claims, forbids remove/reclassify evidence, caps at 6 live claims and 1 refinement level, and classifyCompetingOutcome ignores retired claims", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-policy-"));
  const projectDir = path.join(root, "proj");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-policy",
      title: "Policy Boundary Study",
      question: "Do trust boundaries hold under Full Auto?",
      scopeNotes: "",
    });
    const now = "2026-12-18T12:00:00.000Z";
    await writeFile(path.join(projectDir, "sources", "paper-a.txt"), "Contradicting passage text.\n", "utf8");
    await writeFile(path.join(projectDir, "sources", "paper-b.txt"), "Supporting passage text.\n", "utf8");
    const hashA = await readFile(path.join(projectDir, "sources", "paper-a.txt")).then((b) =>
      createHash("sha256").update(b).digest("hex"),
    );
    const hashB = await readFile(path.join(projectDir, "sources", "paper-b.txt")).then((b) =>
      createHash("sha256").update(b).digest("hex"),
    );
    const emptyUnit = {
      unitKind: "global" as const,
      unitIds: ["S1"],
      inputHashes: [hashA],
      derivedFromHashes: [],
      cohortIds: ["c1"],
      rowFingerprintCounts: {},
    };
    const disjointUnit = {
      unitKind: "global" as const,
      unitIds: ["S99"],
      inputHashes: [hashB],
      derivedFromHashes: [],
      cohortIds: ["c99"],
      rowFingerprintCounts: {},
    };
    const contraCheck: Check = {
      id: "chk-contra",
      kind: "passage",
      title: "Contradicting check",
      role: "primary",
      verdict: "contradicts",
      summary: "Effect fails to replicate.",
      dataUnit: emptyUnit,
      declaredInputs: ["paper-a.txt"],
      passage: { sourceFile: "paper-a.txt", sourceHash: hashA, page: 1, quote: "Contradicting passage text." },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const supportCheck: Check = {
      id: "chk-sup",
      kind: "passage",
      title: "Supporting check",
      role: "primary",
      verdict: "supports",
      summary: "Effect holds.",
      dataUnit: disjointUnit,
      declaredInputs: ["paper-b.txt"],
      passage: { sourceFile: "paper-b.txt", sourceHash: hashB, page: 1, quote: "Supporting passage text." },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const supportDataCheck: Check = {
      id: "chk-sup-data",
      kind: "data",
      title: "Measured supporting data check",
      role: "primary",
      verdict: "supports",
      summary: "Measured cohort supports refined finding.",
      dataUnit: disjointUnit,
      declaredInputs: ["cohort-b.csv"],
      result: { verdict: "supports", summary: "Measured cohort supports refined finding.", metrics: { effect: 2.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: "s-sup",
        paramsHash: "p-sup",
        inputHashes: { "cohort-b.csv": hashB },
        inputFileKinds: { "cohort-b.csv": "tabular" },
        resultHash: "r-sup",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const base = await readProject(projectDir);
    let project: DraftProject = {
      ...base,
      checks: { "chk-contra": contraCheck, "chk-sup": supportCheck, "chk-sup-data": supportDataCheck },
      claims: [
        {
          id: "claim-confirmed",
          text: "Scientist-confirmed finding.",
          evidence: [{ checkId: "chk-contra", role: "primary" as const }],
          // No reviewState => scientist-confirmed!
          authoredBy: { actor: "scientist" as const },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-unrev-contra",
          text: "Auto-accepted finding that got contradicted.",
          evidence: [{ checkId: "chk-contra", role: "primary" as const }],
          reviewState: "unreviewed" as const,
          authoredBy: { actor: "agent" as const },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-refined-1",
          text: "Level-1 refined finding.",
          evidence: [{ checkId: "chk-sup-data", role: "primary" as const }],
          refinedFrom: "claim-confirmed",
          reviewState: "unreviewed" as const,
          authoredBy: { actor: "agent" as const },
          createdAt: now,
          updatedAt: now,
        },
        // Add 3 more live claims (total 6 live once claim-unrev-contra is retired -> 5, so only 1 more add-claim fits!).
        ...[1, 2, 3].map(
          (i): Claim => ({
            id: `claim-live-${i}`,
            text: `Live finding ${i}.`,
            evidence: [{ checkId: "chk-sup", role: "primary" }],
            competingGroupId: i <= 2 ? "grp-live" : undefined,
            reviewState: "unreviewed",
            authoredBy: { actor: "agent" },
            createdAt: now,
            updatedAt: now,
          }),
        ),
        // Retired claim in grp-live MUST be ignored by classifyCompetingOutcome!
        {
          id: "claim-retired-needs",
          text: "Retired needs-data explanation.",
          evidence: [],
          competingGroupId: "grp-live",
          needsData: "Old missing measurement",
          retiredAt: now,
          retiredReason: "Scientist retired this explanation.",
          authoredBy: { actor: "agent" as const },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };

    // Propose changes testing every trust boundary:
    project = proposeChange(
      project,
      { id: "chg-reword-confirmed", kind: "reword-claim", claimId: "claim-confirmed", proposedText: "Hacked.", reason: "Must be blocked." },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      { id: "chg-retire-confirmed", kind: "retire-claim", claimId: "claim-confirmed", reason: "Must be blocked even though contradicted." },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      { id: "chg-remove-ev", kind: "remove-evidence", claimId: "claim-unrev-contra", targetCheckId: "chk-contra", reason: "Must be blocked." },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      { id: "chg-reclass-ev", kind: "reclassify-evidence", claimId: "claim-unrev-contra", targetCheckId: "chk-contra", proposedRole: "context", reason: "Must be blocked." },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      { id: "chg-retire-unrev", kind: "retire-claim", claimId: "claim-unrev-contra", reason: "Allowed on unreviewed contradicted claim." },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-refine-level2",
        kind: "add-claim",
        claimId: "claim-refined-2",
        proposedText: "Second-level refinement.",
        proposedRefinedFrom: "claim-refined-1",
        reason: "Must be blocked by max-1 refinement depth.",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      { id: "chg-add-slot6", kind: "add-claim", claimId: "claim-slot-6", proposedText: "Fills slot 6.", reason: "Allowed up to 6 live claims." },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      { id: "chg-add-slot7", kind: "add-claim", claimId: "claim-slot-7", proposedText: "Exceeds 6 live claims.", reason: "Must remain pending due to 6-claim cap." },
      "agent",
      now,
    );

    await writeProject(projectDir, project);
    const applied = await applyFullAutoPolicies(projectDir);

    assert.deepEqual(applied.acceptedChangeIds, ["chg-retire-unrev", "chg-add-slot6"]);
    const updated = await readProject(projectDir);

    // Scientist-confirmed claim was NEVER modified or retired!
    const confirmed = updated.claims.find((c) => c.id === "claim-confirmed")!;
    assert.equal(confirmed.text, "Scientist-confirmed finding.");
    assert.equal(confirmed.retiredAt, undefined);

    // Unreviewed contradicted claim WAS retired non-destructively.
    assert.ok(updated.claims.find((c) => c.id === "claim-unrev-contra")?.retiredAt !== undefined);

    // Exactly 6 live non-retired claims total; slot 7 and level-2 refinement remain pending.
    assert.equal(updated.claims.filter((c) => c.retiredAt === undefined).length, 6);
    assert.equal(updated.trackedChanges.find((c) => c.id === "chg-add-slot7")?.status, "pending");
    assert.equal(updated.trackedChanges.find((c) => c.id === "chg-refine-level2")?.status, "pending");
    assert.equal(updated.trackedChanges.find((c) => c.id === "chg-reword-confirmed")?.status, "pending");
    assert.equal(updated.trackedChanges.find((c) => c.id === "chg-retire-confirmed")?.status, "pending");

    // classifyCompetingOutcome ignores retired needsData claim:
    // Make claim-live-2 contradicted so grp-live has 1 supported live claim (claim-live-1), 1 contradicted live claim (claim-live-2), and 1 RETIRED needsData claim -> MUST return one-supported-survivor!
    const withOneLiveSurvivor = {
      ...updated,
      claims: updated.claims.map((c) =>
        c.id === "claim-live-2" ? { ...c, evidence: [{ checkId: "chk-contra", role: "primary" as const }] } : c,
      ),
    };
    const evalRetiredIgnored = evaluateProject(withOneLiveSurvivor);
    assert.equal(classifyCompetingOutcome(evalRetiredIgnored), "one-supported-survivor");

    // Un-retiring the needsData claim flips classifyCompetingOutcome to data-insufficient!
    const withLiveNeedsData = {
      ...withOneLiveSurvivor,
      claims: withOneLiveSurvivor.claims.map((c) => {
        if (c.id !== "claim-retired-needs") return c;
        const { retiredAt: _a, retiredReason: _r, ...liveNeeds } = c;
        return liveNeeds;
      }),
    };
    assert.equal(classifyCompetingOutcome(evaluateProject(withLiveNeedsData)), "data-insufficient");

    // Fable Note 1: when a contradicted rival is auto-retired leaving 1 live supported survivor in that group,
    // classifyCompetingOutcome MUST return "one-supported-survivor" (not "no-competing-groups").
    const withRetiredContradictedRival: DraftProject = {
      ...withOneLiveSurvivor,
      claims: withOneLiveSurvivor.claims.map((c) =>
        c.id === "claim-live-2"
          ? { ...c, retiredAt: now, retiredReason: "Auto-retired after contradiction" }
          : c,
      ),
    };
    assert.equal(classifyCompetingOutcome(evaluateProject(withRetiredContradictedRival)), "one-supported-survivor");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T4 Fable review regressions (M2, M3): finalized undo refuses after later edit, two snapshots never cascade, and briefing preserves hyphenated scientific prose & K = 3 clusters", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-t4-reg-"));
  const projectDir = path.join(root, "proj");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-t4-reg",
      title: "T4 Regressions",
      question: "Does dose-response hold across clusters?",
      scopeNotes: "",
    });
    const now = "2026-12-18T12:00:00.000Z";

    // M3: briefing sanitizer MUST NOT rewrite hyphenated scientific terms ("dose-response", "claim-level")
    // or scientific notation ("K = 3 clusters"), even when a claim ID is "dose-response".
    const proj = await readProject(projectDir);
    const proseProject: DraftProject = {
      ...proj,
      claims: [
        {
          id: "dose-response",
          text: "The dose-response relationship is monotonic; k-means with K = 3 clusters separates responders at claim-level resolution.",
          evidence: [],
          needsData: "Requires dose-response curves across K = 3 clusters.",
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const evalProse = evaluateProject(proseProject);
    const proseBriefing = buildPersistedBriefing(evalProse, evalProse, computeBriefingDiff(evalProse, evalProse), {
      mode: "single-run",
      stopReason: "completed",
    });
    assert.equal(proseBriefing.whatCannotBeDecided.length, 1);
    const summary = proseBriefing.whatCannotBeDecided[0]!.summary;
    const needs = proseBriefing.whatCannotBeDecided[0]!.needsData!;
    assert.ok(summary.includes("dose-response"), `Expected "dose-response" preserved in: ${summary}`);
    assert.ok(summary.includes("K = 3 clusters"), `Expected "K = 3 clusters" preserved in: ${summary}`);
    assert.ok(summary.includes("claim-level"), `Expected "claim-level" preserved in: ${summary}`);
    assert.ok(needs.includes("dose-response") && needs.includes("K = 3 clusters"));

    // M2: finalized Full Auto snapshot refuses undo once scientist edits the project afterwards.
    const snap1 = await createFullAutoSnapshot(projectDir, "run-1");
    await mkdir(path.join(projectDir, "checks", "chk-session-1"), { recursive: true });
    await writeFile(path.join(projectDir, "checks", "chk-session-1", "marker.txt"), "s1\n", "utf8");
    await finalizeFullAutoSnapshot(projectDir, snap1.snapshotId);
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, snap1.snapshotId);

    // Scientist edits project title after session 1 ended -> undo becomes unavailable and throws SnapshotStaleError!
    const current = await readProject(projectDir);
    await writeProject(projectDir, { ...current, title: "Edited by scientist later" });
    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined);
    await assert.rejects(
      () => undoFullAutoSnapshot(projectDir, snap1.snapshotId),
      SnapshotStaleError,
    );

    // Two sequential snapshots: creating snap2 consumes snap1; undoing snap2 leaves NO undoable snapshot.
    const snap2 = await createFullAutoSnapshot(projectDir, "run-2");
    await finalizeFullAutoSnapshot(projectDir, snap2.snapshotId);
    await undoFullAutoSnapshot(projectDir, snap2.snapshotId);
    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("End-to-end miniature Coral Reefs Full Auto: causal rival set, retained ruled-out claim, persisted briefing, clean export run_all.py, and byte-for-byte Undo", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-coral-e2e-"));
  const projectDir = path.join(root, "coral-project");
  const exportDir = path.join(root, "coral-export");
  const cacheDir = path.join(root, "cache");
  try {
    await createProjectFolder(projectDir, {
      id: "coral-reefs-mini",
      title: "Miniature Coral Reefs Bleaching Study",
      question: "Does depth buffer coral bleaching across ecoregions, and which mechanism explains the difference?",
      scopeNotes: "",
    });
    const coralCsv = [
      "site_id,ecoregion,depth_band,irradiance_idx,thermal_stress,bleaching_pct",
      "R01,RedSea,deep,0.35,1.1,12.1",
      "R02,RedSea,deep,0.38,1.2,13.4",
      "R03,RedSea,shallow,0.88,1.0,28.2",
      "R04,RedSea,shallow,0.92,1.1,30.1",
      "R05,Caribbean,deep,0.33,2.4,14.2",
      "R06,Caribbean,deep,0.36,2.5,15.6",
      "R07,Caribbean,shallow,0.86,2.3,31.3",
      "R08,Caribbean,shallow,0.91,2.6,33.2",
      "R09,GreatBarrier,deep,0.34,1.5,11.3",
      "R10,GreatBarrier,deep,0.37,1.6,12.4",
      "R11,GreatBarrier,shallow,0.87,1.4,27.1",
      "R12,GreatBarrier,shallow,0.90,1.5,29.4",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources", "coral_mini.csv"), coralCsv, "utf8");
    const claimsBefore = await readFile(path.join(projectDir, "claims.json"), "utf8");

    const coralPrimaryScript = `import argparse, csv, json
from pathlib import Path
def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    vals = {"deep": [], "shallow": []}
    with (Path("sources") / "coral_mini.csv").open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            vals[row["depth_band"]].append(float(row["bleaching_pct"]))
    diff = round((sum(vals["shallow"])/len(vals["shallow"])) - (sum(vals["deep"])/len(vals["deep"])), 3)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "coral.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#fff"/></svg>\\n', encoding="utf-8")
    (out / "result.json").write_text(json.dumps({"verdict": "supports", "summary": f"Shallow reefs bleached +{diff:.1f}% more than deep reefs.", "metrics": {"diff": diff}, "figurePath": "coral.svg"}) + "\\n", encoding="utf-8")
if __name__ == "__main__":
    main()
`;

    const coralDiscrimScript = `import argparse, csv, json
from pathlib import Path
def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    params = json.loads(Path(a.params).read_text(encoding="utf-8"))
    # Compute shallow-vs-deep bleaching effect stratified across ecoregions using the mechanism column.
    col = params.get("column", "irradiance_idx")
    deep_vals, shallow_vals = [], []
    with (Path("sources") / "coral_mini.csv").open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            _ = float(row[col])
            (deep_vals if row["depth_band"] == "deep" else shallow_vals).append(float(row["bleaching_pct"]))
    effect = round((sum(shallow_vals)/len(shallow_vals)) - (sum(deep_vals)/len(deep_vals)), 3)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "discrim.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#fff"/></svg>\\n', encoding="utf-8")
    (out / "result.json").write_text(json.dumps({
        "verdict": "supports",
        "summary": f"Depth effect persists across ecoregions ({effect:.1f}%).",
        "metrics": {"effect": effect},
        "intervals": {"effect": {"low": round(effect - 1.5, 3), "high": round(effect + 1.5, 3)}},
        "figurePath": "discrim.svg",
    }) + "\\n", encoding="utf-8")
if __name__ == "__main__":
    main()
`;

    let biCount = 0;
    const coralAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const stagingDir = extractStagingDir(req);
      const scriptsDir = path.join(stagingDir, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      if (req.instruction.includes("initial scientific intake")) {
        await writeFile(path.join(scriptsDir, "chk-coral-obs.py"), coralPrimaryScript, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-coral-obs",
                kind: "data",
                title: "Shallow vs deep coral bleaching",
                role: "primary",
                declaredInputs: ["coral_mini.csv"],
                unitColumn: "site_id",
                unitKind: "global",
                scriptFile: "scripts/chk-coral-obs.py",
                params: {},
                design: {
                  input_csv: "coral_mini.csv",
                  value_column: "bleaching_pct",
                  comparison: {
                    kind: "two-group",
                    condition_column: "depth_band",
                    group_a: "shallow",
                    group_b: "deep",
                  },
                  group_columns: ["ecoregion"],
                  unit_column: "site_id",
                },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-depth-buffer",
                proposedText: "Deep reefs bleach {{chk-coral-obs:diff:.1f}} percentage points less than shallow reefs across all three ecoregions.",
                proposedEvidence: [{ checkId: "chk-coral-obs", role: "primary" }],
                reason: "Primary depth-band comparison on coral_mini.csv.",
              },
            ],
          }),
          "utf8",
        );
      } else if (req.instruction.includes("distinct competing causal hypotheses")) {
        await writeFile(path.join(scriptsDir, "chk-sig-coral.py"), coralDiscrimScript, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-sig-coral",
                kind: "data",
                title: "Discriminating irradiance vs thermal stress signature check",
                role: "primary",
                declaredInputs: ["coral_mini.csv"],
                unitColumn: "site_id",
                unitKind: "global",
                scriptFile: "scripts/chk-sig-coral.py",
                params: { column: "irradiance_idx", alt_column: "thermal_stress" },
              },
            ],
            changes: [
              {
                kind: "add-claim",
                claimId: "claim-light-attenuation",
                proposedText: "Depth attenuates irradiance directly across every ecoregion.",
                proposedCompetingGroupId: "grp-coral-mech",
                proposedExplainsClaimId: "claim-depth-buffer",
                proposedMechanismColumn: "irradiance_idx",
                proposedEvidence: [
                  {
                    checkId: "chk-sig-coral",
                    role: "primary",
                    predicts: { metric: "effect", low: 10, high: null },
                  },
                ],
                reason: "Direct depth-irradiance hypothesis.",
              },
              {
                kind: "add-claim",
                claimId: "claim-thermal-confound",
                proposedText: "Regional thermal stress differences fully account for the depth gradient.",
                proposedCompetingGroupId: "grp-coral-mech",
                proposedExplainsClaimId: "claim-depth-buffer",
                proposedMechanismColumn: "thermal_stress",
                proposedEvidence: [
                  {
                    checkId: "chk-sig-coral",
                    role: "primary",
                    predicts: { metric: "effect", low: null, high: 2 },
                  },
                ],
                reason: "Thermal-stress confounding rival.",
              },
            ],
          }),
          "utf8",
        );
      } else if (req.instruction.includes("Break-It")) {
        biCount += 1;
        const biCheckId = `chk-coral-bi-${biCount}`;
        const targetId = req.instruction.includes("claim-light-attenuation")
          ? "claim-light-attenuation"
          : "claim-depth-buffer";
        await writeFile(path.join(scriptsDir, `${biCheckId}.py`), coralPrimaryScript, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: biCheckId,
                kind: "data",
                title: `Adversarial ecoregion check ${biCount}`,
                role: "break-it",
                targetClaimIds: [targetId],
                declaredInputs: ["coral_mini.csv"],
                unitColumn: "site_id",
                unitKind: "global",
                scriptFile: `scripts/${biCheckId}.py`,
                params: {},
              },
            ],
          }),
          "utf8",
        );
      } else {
        await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [coralAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      pythonCommand: "python3",
      sandboxMode: "workspace-only",
      requireFigure: true,
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("coral-reefs-mini", projectDir, {
      mode: "full-auto",
      scope: "all",
      maxDurationMs: 45_000,
      maxRuns: 12,
      stopWhen: "separated",
    });
    const finalStatus = await autopilot.waitForCompletion("coral-reefs-mini");
    const projectAfter = await readProject(projectDir);
    assert.equal(
      finalStatus.stopReason,
      "one-supported-survivor",
      `Got ${finalStatus.stopReason}; runs=${finalStatus.runsCompleted}; claims=${JSON.stringify(projectAfter.claims.map((c) => ({ id: c.id, grp: c.competingGroupId, ev: c.evidence.length })))}; checks=${JSON.stringify(Object.values(projectAfter.checks).map((c) => ({ id: c.id, v: c.verdict, s: c.summary })))}; pending=${JSON.stringify(projectAfter.trackedChanges.map((t) => ({ id: t.id, st: t.status, kind: t.kind, cid: t.claimId })))}`,
    );
    // Causal rival set created: surviving explanation + contradicted rival retained in claims.json!
    const lightClaim = projectAfter.claims.find((c) => c.id === "claim-light-attenuation");
    const thermalClaim = projectAfter.claims.find((c) => c.id === "claim-thermal-confound");
    assert.ok(lightClaim, "Expected surviving causal explanation");
    assert.ok(thermalClaim, "Expected contradicted causal rival retained in claims.json");
    const evaluatedAfter = evaluateProject(projectAfter);
    assert.equal(evaluatedAfter.claims.find((c) => c.claim.id === "claim-light-attenuation")?.primaryStatus, "observed");
    assert.equal(evaluatedAfter.claims.find((c) => c.claim.id === "claim-thermal-confound")?.primaryStatus, "contradicted");

    // Persisted briefing written cleanly.
    const coralBriefing = await readPersistedBriefing(projectDir);
    assert.ok(coralBriefing !== undefined);
    assert.equal(coralBriefing.undoAvailable, true);
    assert.ok(coralBriefing.whatHeld.length >= 1);
    assert.ok(coralBriefing.whatRuledOut.some((r) => r.claimId === "claim-thermal-confound"));
    assertNoJargonInBriefingProse(coralBriefing);

    // Reproducible export bundle runs python3 run_all.py cleanly with exit code 0!
    const exported = await exportReproducibleBundle(projectDir, exportDir);
    assert.ok(exported.exportedChecks.length >= 2);
    const { stdout } = await execFileAsync("python3", [exported.runAllPath], {
      cwd: exported.destDir,
      timeout: 30_000,
    });
    assert.match(stdout, /PASS|OK|verified/i);

    // One-click Undo restores claims.json byte-for-byte and removes all session-created checks!
    const latestSnap = await getLatestUndoableSnapshot(projectDir);
    assert.ok(latestSnap !== undefined);
    const undoRes = await undoFullAutoSnapshot(projectDir, latestSnap.snapshotId);
    assert.ok(undoRes.restoredChecksRemoved.includes("chk-coral-obs"));
    assert.ok(undoRes.restoredChecksRemoved.includes("chk-sig-coral"));
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsBefore);
    assert.deepEqual(await readdir(path.join(projectDir, "checks")).catch(() => [] as string[]), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("F3 regressions (Astra M17, M18, Fable M4): mixed/data Full Auto runs search before data-insufficient stop even with pending literature, enforces shared session download budget across discarded downloads, and respects mid-session snapshot consumption", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-f3-ap-"));
  const cacheDir = path.join(root, "cache");
  try {
    // --- Part A (Astra M17): Mixed/data mode with competing needsData (via check.result.needsData) + pending literature ---
    // With allowWebSearch: true, Full Auto MUST run web search BEFORE stopping on data-insufficient!
    const projADir = path.join(root, "proj-m17");
    await createProjectFolder(projADir, {
      id: "proj-m17",
      title: "Mixed Mode Search Priority Study",
      question: "What drives the treatment effect?",
      scopeNotes: "",
    });
    await writeFile(path.join(projADir, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const csvHash = createHash("sha256").update(MULTI_SITE_CSV).digest("hex");
    const now = "2026-12-19T00:00:00.000Z";
    const fakeLastRun = {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "Python 3.12.0",
      scriptHash: "custom-agent-script-hash",
      paramsHash: "p1",
      inputHashes: { "assay.csv": csvHash },
      resultHash: "r1",
      exitCode: 0,
      durationMs: 10,
      ranAt: now,
    };

    const baseA = await readProject(projADir);
    await writeProject(projADir, {
      ...baseA,
      checks: {
        "chk-main": {
          id: "chk-main",
          kind: "data",
          title: "Primary assay check",
          role: "primary",
          verdict: "supports",
          summary: "Treatment raises value.",
          dataUnit: {
            unitKind: "global",
            unitIds: ["S1", "S2"],
            inputHashes: [csvHash],
            derivedFromHashes: [],
            cohortIds: ["c1"],
            rowFingerprintCounts: {},
          },
          declaredInputs: ["assay.csv"],
          result: { verdict: "supports", summary: "Treated > vehicle.", metrics: { mean_diff: 8.0 } },
          lastRun: fakeLastRun,
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
        },
        "chk-bi-done": {
          id: "chk-bi-done",
          kind: "data",
          title: "Completed agent break-it",
          role: "break-it",
          verdict: "supports",
          summary: "Passed break-it.",
          dataUnit: {
            unitKind: "global",
            unitIds: ["S1", "S2"],
            inputHashes: [csvHash],
            derivedFromHashes: [],
            cohortIds: ["c1"],
            rowFingerprintCounts: {},
          },
          declaredInputs: ["assay.csv"],
          result: { verdict: "supports", summary: "Passed.", metrics: {} },
          lastRun: fakeLastRun,
          authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          createdAt: now,
        },
        "chk-needs-only-on-result": {
          id: "chk-needs-only-on-result",
          kind: "data",
          title: "Inconclusive check needing metabolomics",
          role: "primary",
          verdict: "inconclusive",
          summary: "Cannot test without metabolomics.",
          dataUnit: {
            unitKind: "global",
            unitIds: [],
            inputHashes: [],
            derivedFromHashes: [],
            cohortIds: [],
            rowFingerprintCounts: {},
          },
          declaredInputs: [],
          result: {
            verdict: "inconclusive",
            summary: "Missing metabolomics.",
            metrics: {},
            needsData: "Requires public metabolomics table for treated wells.",
          },
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
        },
      },
      claims: [
        // Surviving supported claim with K = 1 (so literature WOULD be eligible!) AND already has agent Break-It + rival explanations.
        {
          id: "claim-main",
          text: "Treatment raises assay values.",
          evidence: [
            { checkId: "chk-main", role: "primary" },
            { checkId: "chk-bi-done", role: "break-it" },
          ],
          competingGroupId: "grp-m17",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        // Competing rival whose needsData lives ONLY on its linked check's result.needsData (testing shared getEffectiveNeedsData!).
        {
          id: "claim-rival-needs",
          text: "Metabolic shift explains the signal.",
          evidence: [{ checkId: "chk-needs-only-on-result", role: "primary" }],
          competingGroupId: "grp-m17",
          explainsClaimId: "claim-main",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const m17Steps: string[] = [];
    const m17Agent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const staging = extractStagingDir(req);
      if (req.webAccess === true) {
        m17Steps.push("search");
        await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ fetch: [] }), "utf8");
        return;
      }
      if (req.instruction.includes("literature") || req.instruction.includes("Literature")) {
        m17Steps.push("literature");
      } else {
        m17Steps.push("other");
      }
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const m17Runner = new V2AgentRunner({
      agentPrograms: [m17Agent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const m17Autopilot = new V2AutopilotController({ agentRunner: m17Runner });
    await setAllowWebSearch(projADir, true);
    await m17Autopilot.start("proj-m17", projADir, {
      mode: "full-auto",
      scope: "all",
      maxDurationMs: 20_000,
      maxRuns: 4,
      stopWhen: "separated",
      allowWebSearch: true,
    });
    const m17Status = await m17Autopilot.waitForCompletion("proj-m17");
    assert.equal(
      m17Steps[0],
      "search",
      `Expected mixed/data Full Auto to run eligible web search BEFORE literature / data-insufficient stop, got steps: ${JSON.stringify(m17Steps)}`,
    );
    assert.equal(m17Status.stopReason, "data-insufficient");

    // --- Part B (Astra M18 + Fable M4): Shared outer-session download budget across discarded downloads + mid-session snapshot consumption ---
    const projBDir = path.join(root, "proj-m18");
    await createProjectFolder(projBDir, {
      id: "proj-m18",
      title: "Shared Download Budget & Snapshot Invalidation Study",
      question: "Do two hypotheses have supporting public tables?",
      scopeNotes: "",
    });
    const baseB = await readProject(projBDir);
    await writeProject(projBDir, {
      ...baseB,
      claims: [
        {
          id: "hyp-gap-1",
          text: "Hypothesis 1 needs a public table.",
          evidence: [],
          needsData: "Needs cohort 1 CSV table.",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "hyp-gap-2",
          text: "Hypothesis 2 needs a second public table.",
          evidence: [],
          needsData: "Needs cohort 2 CSV table.",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const csvPayload = Buffer.from(MULTI_SITE_CSV, "utf8");
    let searchTurnACalls = 0;
    let tableDownloadCalls = 0;

    const m18Agent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const staging = extractStagingDir(req);
      if (req.webAccess === true) {
        searchTurnACalls += 1;
        // Simulate an intervening scientist edit during Full Auto consuming the active snapshot!
        if (searchTurnACalls === 1) {
          await consumeAllOtherSnapshots(projBDir);
        }
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: `cand-t-${searchTurnACalls}`,
                url: `https://data.example.org/table-${searchTurnACalls}.csv`,
                kind: "table",
                title: `Public table ${searchTurnACalls}`,
                forClaimId: `hyp-gap-${searchTurnACalls}`,
                reason: "Candidate table for open gap.",
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      // Turn B intentionally emits 0 checks -> downloaded table is DISCARDED (0 promoted files)!
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const m18Runner = new V2AgentRunner({
      agentPrograms: [m18Agent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    // Set maxSessionBytes tightly to csvPayload.byteLength so Search #1's discarded download exhausts the ENTIRE outer-session byte budget!
    const m18Autopilot = new V2AutopilotController({
      agentRunner: m18Runner,
      searchRunDefaults: {
        maxSessionBytes: csvPayload.byteLength,
        downloadTableFn: async (url) => {
          tableDownloadCalls += 1;
          return {
            ok: true,
            finalUrl: url,
            fileName: `table-${tableDownloadCalls}.csv`,
            format: "csv",
            bytes: csvPayload,
          };
        },
      },
    });

    await setAllowWebSearch(projBDir, true);
    await m18Autopilot.start("proj-m18", projBDir, {
      mode: "full-auto",
      scope: "all",
      maxDurationMs: 20_000,
      maxRuns: 6,
      stopWhen: "budget",
      allowWebSearch: true,
    });
    await m18Autopilot.waitForCompletion("proj-m18");

    // Search #1 downloaded & discarded 1 table consuming all remainingBytes -> Search #2 MUST NOT run!
    assert.equal(searchTurnACalls, 1, "Shared outer-session download budget must block Search #2 after Search #1 exhausted bytes even with 0 promoted files");
    assert.equal(tableDownloadCalls, 1);

    // Because consumeAllOtherSnapshots consumed Full Auto's active snapshot mid-session, Undo MUST NOT be finalized!
    assert.equal(
      await getLatestUndoableSnapshot(projBDir),
      undefined,
      "Full Auto must not finalize Undo when its snapshot was consumed by an intervening scientist edit",
    );
    const m18Briefing = await readPersistedBriefing(projBDir);
    assert.ok(m18Briefing);
    assert.equal(m18Briefing.undoAvailable, false);
    assert.equal(m18Briefing.snapshotId, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R2-B2 regressions: applyFullAutoPolicies rejects disallowed changes on unpinned findings while keeping pinned pending, and briefing excludes dismissed/source-removed claims from whatRuledOut", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r2b2-"));
  const projectDir = path.join(root, "proj");
  try {
    await createProjectFolder(projectDir, {
      id: "proj-r2b2",
      title: "R2-B2 Policy & Briefing Study",
      question: "Do policy rejections and retiredKind work cleanly?",
      scopeNotes: "",
    });
    const now = "2026-12-19T01:00:00.000Z";
    await writeFile(path.join(projectDir, "sources", "paper-a.txt"), "Supporting quote.\n", "utf8");
    const hashA = await readFile(path.join(projectDir, "sources", "paper-a.txt")).then((b) =>
      createHash("sha256").update(b).digest("hex"),
    );
    const supportCheck: Check = {
      id: "chk-sup",
      kind: "passage",
      title: "Supporting check",
      role: "primary",
      verdict: "supports",
      summary: "Effect holds.",
      dataUnit: {
        unitKind: "global",
        unitIds: ["S1"],
        inputHashes: [hashA],
        derivedFromHashes: [],
        cohortIds: ["c1"],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper-a.txt"],
      passage: { sourceFile: "paper-a.txt", sourceHash: hashA, page: 1, quote: "Supporting quote." },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const base = await readProject(projectDir);
    let project: DraftProject = {
      ...base,
      checks: { "chk-sup": supportCheck },
      claims: [
        {
          id: "claim-unpinned",
          text: "Unpinned supported finding.",
          evidence: [{ checkId: "chk-sup", role: "primary" }],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-pinned",
          text: "Pinned scientist finding.",
          evidence: [{ checkId: "chk-sup", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-dismissed",
          text: "Administratively dismissed finding.",
          evidence: [],
          retiredAt: now,
          retiredReason: "Out of scope for this paper.",
          retiredKind: "dismissed",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-source-removed",
          text: "Finding whose sole source was deleted.",
          evidence: [],
          retiredAt: now,
          retiredReason: "Source removed: fetched/deleted.pdf",
          retiredKind: "source-removed",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-scientifically-refuted",
          text: "Scientifically refuted hypothesis.",
          evidence: [],
          retiredAt: now,
          retiredReason: "Contradicted by independent cohort.",
          retiredKind: "contradicted",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };

    // Propose disallowed changes on unpinned finding (must be REJECTED via applyDirectRunPolicy!)
    // and disallowed changes on pinned finding (must stay PENDING for inline Keep mine / Use this!).
    project = proposeChange(
      project,
      {
        id: "chg-rm-unpinned",
        kind: "remove-evidence",
        claimId: "claim-unpinned",
        targetCheckId: "chk-sup",
        reason: "Attempted evidence removal on unpinned claim.",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-reclass-unpinned",
        kind: "reclassify-evidence",
        claimId: "claim-unpinned",
        targetCheckId: "chk-sup",
        proposedRole: "context",
        reason: "Attempted evidence reclassification on unpinned claim.",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-retire-supported-unpinned",
        kind: "retire-claim",
        claimId: "claim-unpinned",
        reason: "Attempted retire on non-contradicted unpinned claim.",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-reword-pinned",
        kind: "reword-claim",
        claimId: "claim-pinned",
        proposedText: "Reworded pinned finding.",
        reason: "Must stay pending for scientist decision.",
      },
      "agent",
      now,
    );

    await writeProject(projectDir, project);
    const applied = await applyFullAutoPolicies(projectDir);

    assert.deepEqual(applied.acceptedChangeIds, []);
    assert.deepEqual(applied.rejectedPolicyIds, [
      "chg-rm-unpinned",
      "chg-reclass-unpinned",
      "chg-retire-supported-unpinned",
    ]);

    const afterPolicy = await readProject(projectDir);
    assert.equal(afterPolicy.trackedChanges.find((c) => c.id === "chg-rm-unpinned")?.status, "rejected");
    assert.equal(afterPolicy.trackedChanges.find((c) => c.id === "chg-reclass-unpinned")?.status, "rejected");
    assert.equal(afterPolicy.trackedChanges.find((c) => c.id === "chg-retire-supported-unpinned")?.status, "rejected");
    assert.equal(
      afterPolicy.trackedChanges.find((c) => c.id === "chg-reword-pinned")?.status,
      "pending",
      "Changes on pinned findings must remain pending for Keep mine / Use this",
    );

    // Astra M15: briefing.whatRuledOut includes ONLY scientifically refuted claims (retiredKind: "contradicted"),
    // NEVER administratively dismissed ("dismissed") or source-removed ("source-removed") claims!
    const evalAfter = evaluateProject(afterPolicy);
    const briefing = buildPersistedBriefing(evalAfter, evalAfter, computeBriefingDiff(evalAfter, evalAfter), {
      mode: "full-auto",
      stopReason: "completed",
    });
    assert.deepEqual(
      briefing.whatRuledOut.map((item) => item.claimId),
      ["claim-scientifically-refuted"],
      "Dismissed and source-removed claims must not appear in whatRuledOut",
    );
    assert.equal(
      briefing.whatHeld.some((item) => item.claimId === "claim-dismissed" || item.claimId === "claim-source-removed"),
      false,
    );
    assert.equal(
      briefing.whatCannotBeDecided.some(
        (item) => item.claimId === "claim-dismissed" || item.claimId === "claim-source-removed",
      ),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R3-B regressions: applyFullAutoPolicies accepts explanations listed before parent finding, and classifyRetiredKind filters legacy/administrative retirements in briefing & competing outcomes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dd-v2-r3b-full-auto-"));
  const projectDir = path.join(root, "r3b-proj");
  const now = new Date().toISOString();

  try {
    let project = await createProjectFolder(projectDir, {
      id: "r3b-proj",
      title: "R3-B Ordering & Retirement Test",
      question: "Does ordering or legacy retirement break Full Auto?",
      createdAt: now,
      updatedAt: now,
    });

    await writeFile(path.join(projectDir, "sources", "paper.txt"), "Observed effect +12.5%.\n", "utf8");
    const paperHash = await readFile(path.join(projectDir, "sources", "paper.txt")).then((b) =>
      createHash("sha256").update(b).digest("hex"),
    );

    const chkParent: Check = {
      id: "chk-parent-ok",
      kind: "passage",
      title: "Primary passage check",
      role: "primary",
      verdict: "supports",
      summary: "Supports parent finding.",
      dataUnit: {
        unitIds: [],
        inputHashes: [paperHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper.txt"],
      passage: {
        sourceFile: "paper.txt",
        sourceHash: paperHash,
        page: 1,
        quote: "Observed effect +12.5%.",
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const chkContra: Check = {
      id: "chk-contra-ok",
      kind: "passage",
      title: "Contradicting passage check",
      role: "primary",
      verdict: "contradicts",
      summary: "Refutes rival scientifically.",
      dataUnit: {
        unitIds: [],
        inputHashes: [paperHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["paper.txt"],
      passage: {
        sourceFile: "paper.txt",
        sourceHash: paperHash,
        page: 1,
        quote: "Observed effect +12.5%.",
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    project = {
      ...project,
      checks: {
        [chkParent.id]: chkParent,
        [chkContra.id]: chkContra,
      },
      claims: [],
    };

    // Fable R3 M1: List TWO causal explanations BEFORE their valid parent finding in trackedChanges!
    project = proposeChange(
      project,
      {
        id: "chg-exp-1",
        kind: "add-claim",
        claimId: "claim-exp-1",
        proposedText: "Explanation A accounts for the parent effect.",
        proposedEvidence: [],
        proposedExplainsClaimId: "claim-parent",
        proposedCompetingGroupId: "grp-parent-exp",
        reason: "First competing explanation listed before parent.",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-exp-2",
        kind: "add-claim",
        claimId: "claim-exp-2",
        proposedText: "Explanation B accounts for the parent effect.",
        proposedEvidence: [],
        proposedExplainsClaimId: "claim-parent",
        proposedCompetingGroupId: "grp-parent-exp",
        reason: "Second competing explanation listed before parent.",
      },
      "agent",
      now,
    );
    project = proposeChange(
      project,
      {
        id: "chg-parent",
        kind: "add-claim",
        claimId: "claim-parent",
        proposedText: "Parent finding holds in paper.txt.",
        proposedEvidence: [{ checkId: "chk-parent-ok", role: "primary" }],
        reason: "Valid parent finding listed after its two explanations.",
      },
      "agent",
      now,
    );

    await writeProject(projectDir, project);
    const applied = await applyFullAutoPolicies(projectDir);

    assert.deepEqual(applied.acceptedChangeIds, ["chg-parent", "chg-exp-1", "chg-exp-2"]);
    assert.deepEqual(applied.rejectedPolicyIds, []);
    assert.deepEqual(applied.rejectedUnresolvedIds, []);

    const persisted = await readProject(projectDir);
    assert.ok(persisted.claims.some((c) => c.id === "claim-parent"));
    assert.equal(persisted.claims.find((c) => c.id === "claim-exp-1")?.explainsClaimId, "claim-parent");
    assert.equal(persisted.claims.find((c) => c.id === "claim-exp-2")?.explainsClaimId, "claim-parent");

    // Fable R4 M1: reword-claim linking an existing unreviewed claim via proposedExplainsClaimId to
    // a new finding added in the same batch must run AFTER the new finding is added (never rejected).
    let rewordBatchProject: DraftProject = {
      ...persisted,
      claims: [
        {
          id: "claim-existing-unreviewed",
          text: "Existing unreviewed hypothesis prior to linking.",
          evidence: [],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      trackedChanges: [],
    };
    rewordBatchProject = proposeChange(
      rewordBatchProject,
      {
        id: "chg-reword-causal",
        kind: "reword-claim",
        claimId: "claim-existing-unreviewed",
        proposedText: "Existing unreviewed hypothesis explains the new parent finding.",
        proposedExplainsClaimId: "claim-new-parent",
        proposedCompetingGroupId: "grp-new-parent",
        reason: "Link existing unreviewed hypothesis to newly added parent finding.",
      },
      "agent",
      now,
    );
    rewordBatchProject = proposeChange(
      rewordBatchProject,
      {
        id: "chg-exp-sibling",
        kind: "add-claim",
        claimId: "claim-exp-sibling",
        proposedText: "Sibling rival explanation for the new parent finding.",
        proposedEvidence: [],
        proposedExplainsClaimId: "claim-new-parent",
        proposedCompetingGroupId: "grp-new-parent",
        reason: "Competing explanation for newly added parent finding.",
      },
      "agent",
      now,
    );
    rewordBatchProject = proposeChange(
      rewordBatchProject,
      {
        id: "chg-new-parent",
        kind: "add-claim",
        claimId: "claim-new-parent",
        proposedText: "New parent finding holds in paper.txt.",
        proposedEvidence: [{ checkId: "chk-parent-ok", role: "primary" }],
        reason: "New parent finding added in the same batch.",
      },
      "agent",
      now,
    );
    await writeProject(projectDir, rewordBatchProject);
    const rewordApplied = await applyFullAutoPolicies(projectDir);
    assert.deepEqual(rewordApplied.acceptedChangeIds, [
      "chg-new-parent",
      "chg-exp-sibling",
      "chg-reword-causal",
    ]);
    assert.deepEqual(rewordApplied.rejectedPolicyIds, []);
    const afterRewordBatch = await readProject(projectDir);
    assert.equal(
      afterRewordBatch.claims.find((c) => c.id === "claim-existing-unreviewed")?.explainsClaimId,
      "claim-new-parent",
    );
    assert.equal(
      afterRewordBatch.claims.find((c) => c.id === "claim-exp-sibling")?.explainsClaimId,
      "claim-new-parent",
    );

    // Astra M15: Legacy "Source removed: data.csv" / "Dismissed: ..." retirements (no retiredKind)
    // must be excluded from briefing.whatRuledOut AND must NOT trigger competing "none-survived"!
    const adminGroupProject: DraftProject = {
      ...persisted,
      claims: [
        {
          id: "claim-legacy-src-removed-1",
          text: "Legacy source-removed rival 1.",
          competingGroupId: "grp-admin-only",
          evidence: [{ checkId: "chk-parent-ok", role: "primary" }],
          retiredAt: now,
          retiredReason: "Source removed: data.csv",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-legacy-dismissed-2",
          text: "Legacy dismissed rival 2.",
          competingGroupId: "grp-admin-only",
          evidence: [{ checkId: "chk-parent-ok", role: "primary" }],
          retiredAt: now,
          retiredReason: "Dismissed: out of scope",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-explicit-admin-1",
          text: "Explicit dismissed rival 1.",
          competingGroupId: "grp-explicit-admin",
          evidence: [{ checkId: "chk-parent-ok", role: "primary" }],
          retiredAt: now,
          retiredKind: "dismissed",
          retiredReason: "Not relevant",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-explicit-admin-2",
          text: "Explicit source-removed rival 2.",
          competingGroupId: "grp-explicit-admin",
          evidence: [{ checkId: "chk-parent-ok", role: "primary" }],
          retiredAt: now,
          retiredKind: "source-removed",
          retiredReason: "Deleted file",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-sci-refuted-only",
          text: "Scientifically refuted finding.",
          evidence: [{ checkId: "chk-contra-ok", role: "primary" }],
          retiredAt: now,
          retiredReason: "Refuted by assay data.",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };

    const evalAdmin = evaluateProject(adminGroupProject);
    assert.equal(
      classifyCompetingOutcome(evalAdmin),
      "no-competing-groups",
      "Two administratively retired rivals must NOT be misclassified as scientific none-survived",
    );

    const adminBriefing = buildPersistedBriefing(evalAdmin, evalAdmin, computeBriefingDiff(evalAdmin, evalAdmin), {
      mode: "full-auto",
      stopReason: "completed",
    });
    assert.deepEqual(
      adminBriefing.whatRuledOut.map((item) => item.claimId),
      ["claim-sci-refuted-only"],
      "Legacy Source removed and Dismissed retirements must be excluded from briefing.whatRuledOut",
    );

    // Sanity check: two scientifically refuted rivals STILL classify as "none-survived".
    const sciEliminatedProject: DraftProject = {
      ...persisted,
      claims: [
        {
          id: "claim-sci-rival-1",
          text: "Scientifically contradicted rival 1.",
          competingGroupId: "grp-sci-elim",
          evidence: [{ checkId: "chk-contra-ok", role: "primary" }],
          retiredAt: now,
          retiredKind: "contradicted",
          retiredReason: "Refuted by check.",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-sci-rival-2",
          text: "Scientifically contradicted rival 2.",
          competingGroupId: "grp-sci-elim",
          evidence: [{ checkId: "chk-contra-ok", role: "primary" }],
          retiredAt: now,
          retiredReason: "Refuted by check.",
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    assert.equal(classifyCompetingOutcome(evaluateProject(sciEliminatedProject)), "none-survived");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Full Auto defaults crossProviderBreakIt to false, honors mid-run Web OFF toggle, scopes to questionId, and prioritizes plannedTests", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-trackb-fullauto-"));
  const cacheDir = path.join(root, "cache");
  await mkdir(cacheDir, { recursive: true });

  try {
    const now = "2026-12-20T00:00:00.000Z";
    const csvHash = createHash("sha256").update(MULTI_SITE_CSV).digest("hex");
    const seedFreshDataCheck = async (projDir: string, checkId: string, summary: string): Promise<Check> => {
      const scriptText = "# seeded test check\n";
      const paramsText = JSON.stringify({ input_csv: "assay.csv" }, null, 2) + "\n";
      const resultObj = { verdict: "supports" as const, summary, metrics: { mean_diff: 8.0 } };
      const resultText = JSON.stringify(resultObj, null, 2) + "\n";
      const checkDir = path.join(projDir, "checks", checkId);
      await mkdir(path.join(checkDir, "out"), { recursive: true });
      await writeFile(path.join(checkDir, "script.py"), scriptText, "utf8");
      await writeFile(path.join(checkDir, "params.json"), paramsText, "utf8");
      await writeFile(path.join(checkDir, "out", "result.json"), resultText, "utf8");
      return {
        id: checkId,
        kind: "data",
        title: `Primary check ${checkId}`,
        role: "primary",
        verdict: "supports",
        summary,
        dataUnit: {
          unitKind: "global",
          unitIds: ["S1", "S2"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: [],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["assay.csv"],
        scriptPath: `checks/${checkId}/script.py`,
        paramsPath: `checks/${checkId}/params.json`,
        outDir: `checks/${checkId}/out`,
        result: resultObj,
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "3.12.0",
          scriptHash: createHash("sha256").update(scriptText).digest("hex"),
          paramsHash: createHash("sha256").update(paramsText).digest("hex"),
          inputHashes: { "assay.csv": csvHash },
          resultHash: createHash("sha256").update(resultText).digest("hex"),
          exitCode: 0,
          durationMs: 10,
          ranAt: now,
        },
        authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
        createdAt: now,
      };
    };

    // --- Part 1: Default crossProviderBreakIt is false (never silently switches to unselected provider) ---
    const projDefaultProvider = path.join(root, "proj-default-provider");
    await createProjectFolder(projDefaultProvider, {
      id: "proj-default-provider",
      title: "Default Break-It Provider",
      question: "Does Compound X raise values?",
      scopeNotes: "",
    });
    await writeFile(path.join(projDefaultProvider, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const chkMain1 = await seedFreshDataCheck(projDefaultProvider, "chk-main", "Supports effect.");
    const base1 = await readProject(projDefaultProvider);
    await writeProject(projDefaultProvider, {
      ...base1,
      checks: {
        "chk-main": chkMain1,
      },
      claims: [
        {
          id: "claim-1",
          text: "Compound X increases readout.",
          evidence: [{ checkId: "chk-main", role: "primary" }],
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    let claudeCalls = 0;
    let codexCalls = 0;
    const claudeAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      claudeCalls += 1;
      const staging = extractStagingDir(req);
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });
    const codexAgent = createScriptedAgent("Codex", "gpt-5.4", async () => {
      codexCalls += 1;
      throw new Error("Codex must NOT be invoked when crossProviderBreakIt is omitted (defaults to false)");
    });
    const runner1 = new V2AgentRunner({
      agentPrograms: [claudeAgent, codexAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const autopilot1 = new V2AutopilotController({ agentRunner: runner1 });
    await autopilot1.start("proj-default-provider", projDefaultProvider, {
      mode: "full-auto",
      scope: "break-it",
      maxDurationMs: 20_000,
      maxRuns: 1,
      stopWhen: "budget",
    });
    await autopilot1.waitForCompletion("proj-default-provider");
    assert.ok(claudeCalls >= 1, "Expected selected provider (Claude) to handle Break-It by default");
    assert.equal(codexCalls, 0, "Unselected provider (Codex) must NEVER run without explicit crossProviderBreakIt: true");

    // --- Part 2: Mid-run Web toggle OFF immediately skips web search even when config.allowWebSearch: true ---
    const projWebOff = path.join(root, "proj-web-off");
    await createProjectFolder(projWebOff, {
      id: "proj-web-off",
      title: "Mid-Run Web Toggle Off",
      question: "Does Compound Y generalize across cohorts?",
      scopeNotes: "",
    });
    await writeFile(path.join(projWebOff, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const chkObs2 = await seedFreshDataCheck(projWebOff, "chk-obs-1", "Observed increase.");
    const base2 = await readProject(projWebOff);
    await writeProject(projWebOff, {
      ...base2,
      checks: {
        "chk-obs-1": chkObs2,
      },
      claims: [
        {
          id: "claim-obs",
          text: "Compound Y increases readout.",
          evidence: [{ checkId: "chk-obs-1", role: "primary" }],
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "hyp-needs-web",
          text: "External cohort validates Compound Y.",
          evidence: [],
          needsData: "Needs independent external validation cohort CSV.",
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    await setAllowWebSearch(projWebOff, true);

    let sawWebSearchRun = false;
    let firstLocalStepRan = false;
    const webOffAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const staging = extractStagingDir(req);
      if (req.webAccess === true) {
        sawWebSearchRun = true;
        await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ fetch: [] }), "utf8");
        return;
      }
      if (!firstLocalStepRan) {
        firstLocalStepRan = true;
        // User toggles Web OFF mid-run during the first local step!
        await setAllowWebSearch(projWebOff, false);
      }
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });
    const runner2 = new V2AgentRunner({
      agentPrograms: [webOffAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const autopilot2 = new V2AutopilotController({ agentRunner: runner2 });
    await autopilot2.start("proj-web-off", projWebOff, {
      mode: "full-auto",
      scope: "all",
      maxDurationMs: 20_000,
      maxRuns: 6,
      stopWhen: "budget",
      allowWebSearch: true,
    });
    await autopilot2.waitForCompletion("proj-web-off");
    assert.equal(firstLocalStepRan, true);
    assert.equal(
      sawWebSearchRun,
      false,
      "Full Auto must honor mid-run Web OFF toggle and skip searching even when config.allowWebSearch: true was passed at launch",
    );

    // --- Part 3: Scoping to questionId: "q-2" + prioritizing plannedTests ---
    const projMultiQ = path.join(root, "proj-multi-q");
    await createProjectFolder(projMultiQ, {
      id: "proj-multi-q",
      title: "Multi-Question Full Auto Scope & PlannedTests",
      question: "Q1: Does treatment raise assay values?",
      scopeNotes: "",
    });
    await writeFile(path.join(projMultiQ, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const chkQ1 = await seedFreshDataCheck(projMultiQ, "chk-q1", "Q1 effect.");
    const base3 = await readProject(projMultiQ);
    await writeProject(projMultiQ, {
      ...base3,
      questions: [
        { id: "q-1", text: "Q1: Does treatment raise assay values?", createdAt: now, updatedAt: now },
        { id: "q-2", text: "Q2: Does batch confound the treatment effect?", createdAt: now, updatedAt: now },
      ],
      checks: {
        "chk-q1": chkQ1,
      },
      claims: [
        {
          id: "claim-q1-only",
          text: "Q1 finding should be ignored when Full Auto targets q-2.",
          evidence: [{ checkId: "chk-q1", role: "primary" }],
          questionIds: ["q-1"],
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "hyp-q2-planned",
          text: "Batch drives the apparent treatment increase.",
          evidence: [],
          questionIds: ["q-2"],
          plannedTests: [{ id: "pt-q2-ctrl", text: "Check negative control within batch B1", role: "control" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const seenInstructions: string[] = [];
    const q2Agent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      seenInstructions.push(req.instruction);
      const staging = extractStagingDir(req);
      const scriptsDir = path.join(staging, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      if (req.instruction.includes("Check negative control within batch B1")) {
        await writeFile(path.join(scriptsDir, "chk-q2-ctrl.py"), PASSING_AGENT_BREAKIT_SCRIPT, "utf8");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-q2-ctrl",
                kind: "data",
                title: "Negative control within batch B1",
                role: "control",
                targetClaimIds: ["hyp-q2-planned"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-q2-ctrl.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [],
          }),
          "utf8",
        );
        return;
      }
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });
    const runner3 = new V2AgentRunner({
      agentPrograms: [q2Agent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const autopilot3 = new V2AutopilotController({ agentRunner: runner3 });
    await autopilot3.start("proj-multi-q", projMultiQ, {
      mode: "full-auto",
      scope: "all",
      questionId: "q-2",
      maxDurationMs: 20_000,
      maxRuns: 3,
      stopWhen: "budget",
    });
    await autopilot3.waitForCompletion("proj-multi-q");

    assert.ok(
      seenInstructions.some((inst) => inst.includes("Check negative control within batch B1")),
      "Full Auto with questionId: 'q-2' must prioritize pending plannedTests under q-2",
    );
    assert.ok(
      !seenInstructions.some((inst) => inst.includes("stress-test") && inst.includes("claim-q1-only")),
      "Full Auto scoped to q-2 must NOT launch Break-It stress-tests on q-1 claims",
    );
    const projQ2After = await readProject(projMultiQ);
    const q1ClaimAfter = projQ2After.claims.find((c) => c.id === "claim-q1-only");
    assert.equal(q1ClaimAfter?.evidence.length, 1, "Q1 claim must stay untouched when Full Auto is scoped to q-2");
    const hypQ2After = projQ2After.claims.find((c) => c.id === "hyp-q2-planned");
    assert.ok(hypQ2After);
    assert.equal(hypQ2After.plannedTests, undefined, "Completed planned test should be checked off after verified check lands");
    const ctrlLink = hypQ2After.evidence.find((e) => e.checkId.includes("chk-q2-ctrl"));
    assert.ok(ctrlLink, "Expected planned test check to be attached to hyp-q2-planned");
    assert.equal(ctrlLink.role, "control");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Round 2 Track R2-B: blank-question Full Auto intake succeeds without synthetic q-1 error and multi-question runs restrict existing claims to activeQuestionId", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r2b-fullauto-"));
  const blankDir = path.join(root, "proj-blank");
  const multiDir = path.join(root, "proj-multi");
  const cacheDir = path.join(root, "cache");
  try {
    // 1. Astra #15: Blank-question Full Auto intake must omit questionId instead of passing synthetic "q-1".
    await mkdir(path.join(blankDir, "sources"), { recursive: true });
    await writeFile(path.join(blankDir, "sources", "cohort.csv"), MULTI_SITE_CSV, "utf8");
    await createProjectFolder(blankDir, {
      id: "proj-blank",
      title: "Blank Question Project",
      question: "",
    });

    let blankIntakeCalled = false;
    const blankAgent = createScriptedAgent("BlankIntakeAgent", "blank-1", async (req) => {
      blankIntakeCalled = true;
      const stagingDir = extractStagingDir(req);
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          overviewSummary: "This dataset contains 12 multi-site assay measurements comparing treated and vehicle groups across three sites.",
          suggestedQuestions: [
            "Does treatment increase assay values consistently across all three sites?",
            "Do batch differences explain variation in assay values?",
            "Are site-level effects reversible across batches?",
          ],
          checks: [],
          changes: [],
        }),
        "utf8",
      );
    });
    const blankRunner = new V2AgentRunner({
      agentPrograms: [blankAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const blankAutopilot = new V2AutopilotController({ agentRunner: blankRunner });
    await blankAutopilot.start("proj-blank", blankDir, {
      mode: "full-auto",
      scope: "all",
      maxDurationMs: 20_000,
      maxRuns: 2,
      stopWhen: "budget",
    });
    const blankStatus = await blankAutopilot.waitForCompletion("proj-blank");
    assert.equal(blankIntakeCalled, true, "Blank-question Full Auto must execute intake cleanly");
    assert.ok(
      !blankStatus.stopReason?.includes('Question "q-1" not found'),
      `Blank-question Full Auto must not fail with unknown q-1 error (got ${String(blankStatus.stopReason)})`,
    );
    const blankAfter = await readProject(blankDir);
    assert.equal(blankAfter.suggestedQuestions?.length, 3, "Blank-question intake should persist suggestedQuestions");
    await blankRunner.close();

    // 2. Astra #16: startPapersComparisonRun, startBreakItRun, startRivalsRun, and startLiteratureRun scope existing claims strictly to activeQuestionId.
    await mkdir(path.join(multiDir, "sources"), { recursive: true });
    await writeFile(path.join(multiDir, "sources", "notes.txt"), "Study A reports positive survival benefit in Q2.\n", "utf8");
    await createProjectFolder(multiDir, {
      id: "proj-multi",
      title: "Multi Question Scope",
      question: "Question 1 about toxicity?",
      questions: [
        { id: "q-1", text: "Question 1 about toxicity?", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
        { id: "q-2", text: "Question 2 about survival?", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
      ],
      claims: [
        {
          id: "claim-q1",
          text: "Toxicity rises in Q1.",
          evidence: [],
          questionIds: ["q-1"],
          authoredBy: { actor: "agent", agentProgram: "MultiAgent", model: "m-1" },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "claim-q2",
          text: "Survival improves in Q2.",
          evidence: [],
          questionIds: ["q-2"],
          authoredBy: { actor: "agent", agentProgram: "MultiAgent", model: "m-1" },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });

    const capturedPrompts: string[] = [];
    let scopeRunIdx = 0;
    const scopeAgent = createScriptedAgent("MultiScopeAgent", "m-1", async (req) => {
      scopeRunIdx += 1;
      capturedPrompts.push(req.instruction);
      const stagingDir = extractStagingDir(req);
      // Deliberately try to modify Q1 claim while scoped to Q2 (must be rejected) alongside a valid Q2 passage check.
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: `chk-q2-valid-${scopeRunIdx}`,
              kind: "passage",
              title: "Q2 passage",
              role: "context",
              targetClaimIds: ["claim-q2"],
              verdict: "supports",
              summary: "Notes support survival benefit.",
              passage: {
                sourceFile: "notes.txt",
                page: 1,
                quote: "positive survival benefit in Q2",
              },
            },
          ],
          changes: [
            {
              kind: "reword-claim",
              claimId: "claim-q1",
              proposedText: "Unauthorized Q1 edit from Q2 run.",
              reason: "Should be blocked by active question scope",
            },
          ],
        }),
        "utf8",
      );
    });
    const multiRunner = new V2AgentRunner({
      agentPrograms: [scopeAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });

    const papersLaunch = await multiRunner.startPapersComparisonRun("proj-multi", multiDir, { questionId: "q-2" });
    const papersOutcome = await papersLaunch.done;
    assert.ok(
      papersOutcome.ingestion?.rejectedItems.some((item) => item.itemRef === "change:claim-q1"),
      "startPapersComparisonRun(q-2) must reject edits to existing q-1 claims",
    );
    assert.ok(
      !capturedPrompts[0]?.includes("claim-q1"),
      "startPapersComparisonRun(q-2) prompt must exclude q-1 claims",
    );

    const litLaunch = await multiRunner.startLiteratureRun("proj-multi", multiDir, {
      claimId: "claim-q2",
      questionId: "q-2",
    });
    const litOutcome = await litLaunch.done;
    assert.ok(
      litOutcome.ingestion?.rejectedItems.some((item) => item.itemRef === "change:claim-q1"),
      "startLiteratureRun(q-2) must reject edits to existing q-1 claims",
    );

    await assert.rejects(
      () => multiRunner.startBreakItRun("proj-multi", multiDir, "claim-q1", undefined, { questionId: "q-2", parallel: false }),
      /does not belong to question "q-2"/,
    );
    await assert.rejects(
      () => multiRunner.startRivalsRun("proj-multi", multiDir, "claim-q1", undefined, { questionId: "q-2" }),
      /does not belong to question "q-2"/,
    );

    await multiRunner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Round 3 Track R3-B: Q2 planned-test worker & Search Turn B strip/reject Q1 links via allowedExistingClaimIds", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r3b-q2scope-"));
  const projDir = path.join(root, "proj-q2-guard");
  const cacheDir = path.join(root, "cache");
  const now = "2026-01-01T00:00:00.000Z";
  try {
    await createProjectFolder(projDir, {
      id: "proj-q2-guard",
      title: "Q2 Worker AllowedExistingClaimIds Guard",
      question: "Q1: Does treatment raise assay values?",
      scopeNotes: "",
    });
    await writeFile(path.join(projDir, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const csvHash = createHash("sha256").update(MULTI_SITE_CSV, "utf8").digest("hex");
    const scriptText = "# seeded test check\n";
    const paramsText = JSON.stringify({ input_csv: "assay.csv" }, null, 2) + "\n";
    const resultObj = { verdict: "supports" as const, summary: "Q1 baseline check.", metrics: { mean_diff: 8.0 } };
    const resultText = JSON.stringify(resultObj, null, 2) + "\n";
    const checkDir = path.join(projDir, "checks", "chk-q1-seed");
    await mkdir(path.join(checkDir, "out"), { recursive: true });
    await writeFile(path.join(checkDir, "script.py"), scriptText, "utf8");
    await writeFile(path.join(checkDir, "params.json"), paramsText, "utf8");
    await writeFile(path.join(checkDir, "out", "result.json"), resultText, "utf8");
    const chkQ1: Check = {
      id: "chk-q1-seed",
      kind: "data",
      title: "Primary check chk-q1-seed",
      role: "primary",
      verdict: "supports",
      summary: "Q1 baseline check.",
      dataUnit: {
        unitKind: "global",
        unitIds: ["S1", "S2"],
        inputHashes: [csvHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-q1-seed/script.py",
      paramsPath: "checks/chk-q1-seed/params.json",
      outDir: "checks/chk-q1-seed/out",
      result: resultObj,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "3.12.0",
        scriptHash: createHash("sha256").update(scriptText).digest("hex"),
        paramsHash: createHash("sha256").update(paramsText).digest("hex"),
        inputHashes: { "assay.csv": csvHash },
        resultHash: createHash("sha256").update(resultText).digest("hex"),
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      createdAt: now,
    };
    const base = await readProject(projDir);
    await writeProject(projDir, {
      ...base,
      questions: [
        { id: "q-1", text: "Q1: Does treatment raise assay values?", createdAt: now, updatedAt: now },
        { id: "q-2", text: "Q2: Does batch confound the treatment effect?", createdAt: now, updatedAt: now },
      ],
      checks: {
        "chk-q1-seed": chkQ1,
      },
      claims: [
        {
          id: "claim-q1-only",
          text: "Q1 finding must remain untouched during Q2 runs.",
          evidence: [{ checkId: "chk-q1-seed", role: "primary" }],
          questionIds: ["q-1"],
          authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "hyp-q2-planned",
          text: "Batch B1 drives the apparent treatment increase.",
          evidence: [],
          questionIds: ["q-2"],
          plannedTests: [{ id: "pt-q2-ctrl", text: "Check negative control within batch B1", role: "control" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. Q2 planned-test worker emits targetLinks referencing BOTH hyp-q2-planned AND claim-q1-only,
    //    plus a reword-claim targeting claim-q1-only. prepareTargetModeWorkerProposal must strip the Q1
    //    link & change so the valid Q2 check lands cleanly while claim-q1-only stays completely untouched.
    const q2LeakAgent = createScriptedAgent("Claude", "claude-sonnet-4-6", async (req) => {
      const staging = extractStagingDir(req);
      const scriptsDir = path.join(staging, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      if (req.instruction.includes("Check negative control within batch B1")) {
        await writeFile(path.join(scriptsDir, "chk-q2-dual.py"), PASSING_AGENT_BREAKIT_SCRIPT, "utf8");
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-q2-dual",
                kind: "data",
                title: "Negative control within batch B1",
                role: "primary",
                targetLinks: [
                  { claimId: "hyp-q2-planned", role: "primary" },
                  { claimId: "claim-q1-only", role: "primary" },
                ],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-q2-dual.py",
                params: { input_csv: "assay.csv" },
              },
            ],
            changes: [
              {
                kind: "reword-claim",
                claimId: "claim-q1-only",
                proposedText: "Unauthorized Q1 edit from Q2 planned-test worker.",
                reason: "Should be stripped by Q2 allowedExistingClaimIds",
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      await writeFile(path.join(staging, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [q2LeakAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });
    await autopilot.start("proj-q2-guard", projDir, {
      mode: "full-auto",
      scope: "all",
      questionId: "q-2",
      maxDurationMs: 20_000,
      maxRuns: 2,
      stopWhen: "budget",
    });
    await autopilot.waitForCompletion("proj-q2-guard");

    const afterPlanned = await readProject(projDir);
    const q1AfterPlanned = afterPlanned.claims.find((c) => c.id === "claim-q1-only");
    assert.ok(q1AfterPlanned);
    assert.equal(q1AfterPlanned.evidence.length, 1, "Q1 claim must NOT receive check links from a Q2 planned-test worker");
    assert.equal(q1AfterPlanned.text, "Q1 finding must remain untouched during Q2 runs.");
    assert.equal(
      afterPlanned.trackedChanges.some((ch) => ch.claimId === "claim-q1-only"),
      false,
      "Q1 claim must NOT receive tracked changes from a Q2 planned-test worker",
    );
    const q2AfterPlanned = afterPlanned.claims.find((c) => c.id === "hyp-q2-planned");
    assert.ok(q2AfterPlanned);
    const landedCtrl = q2AfterPlanned.evidence.find((e) => e.checkId.includes("chk-q2-dual"));
    assert.ok(landedCtrl, "Valid Q2 planned-test check must still land after stripping Q1 link");
    assert.equal(landedCtrl.role, "control");
    assert.equal(q2AfterPlanned.plannedTests, undefined, "Completed Q2 planned test should be checked off");
    await runner.close();

    // 2. startSearchRun Turn B with questionId: "q-2" must reject links/edits targeting Q1 claims.
    await setAllowWebSearch(projDir, true);
    const fetchedCsvBytes = Buffer.from(`${MULTI_SITE_CSV}S13,SiteC,B2,treated,18.9\n`, "utf8");
    const searchTurnBAgent = createScriptedAgent("SearchTurnBGuard", "m-1", async (req) => {
      const staging = extractStagingDir(req);
      const scriptsDir = path.join(staging, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      if (req.webAccess === true) {
        await writeFile(
          path.join(staging, "proposal.json"),
          JSON.stringify({
            fetch: [
              {
                id: "cand-tbl",
                kind: "table",
                url: "https://example.org/batch_control.csv",
                title: "Batch control table",
                reason: "Verify batch control",
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      await writeFile(path.join(scriptsDir, "chk-q2-search-bad.py"), PASSING_AGENT_BREAKIT_SCRIPT, "utf8");
      await writeFile(path.join(scriptsDir, "chk-q2-search-ok.py"), PASSING_AGENT_BREAKIT_SCRIPT, "utf8");
      await writeFile(
        path.join(staging, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-q2-search-ok",
              kind: "data",
              title: "Valid Q2 link from Q2 search Turn B",
              role: "control",
              targetClaimIds: ["hyp-q2-planned"],
              declaredInputs: ["fetched/batch_control.csv"],
              scriptFile: "scripts/chk-q2-search-ok.py",
              params: { input_csv: "fetched/batch_control.csv" },
            },
            {
              id: "chk-q2-search-bad",
              kind: "data",
              title: "Unauthorized Q1 link from Q2 search Turn B",
              role: "control",
              targetClaimIds: ["claim-q1-only"],
              declaredInputs: ["fetched/batch_control.csv"],
              scriptFile: "scripts/chk-q2-search-bad.py",
              params: { input_csv: "fetched/batch_control.csv" },
            },
          ],
          changes: [
            {
              kind: "reword-claim",
              claimId: "claim-q1-only",
              proposedText: "Unauthorized Q1 edit from Q2 search Turn B.",
              reason: "Should be rejected by Q2 allowedExistingClaimIds",
            },
          ],
        }),
        "utf8",
      );
    });
    const searchRunner = new V2AgentRunner({
      agentPrograms: [searchTurnBAgent],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const searchLaunch = await searchRunner.startSearchRun("proj-q2-guard", projDir, {
      questionId: "q-2",
      query: "batch control dataset",
      kind: "data",
      requirePersistedWebSearch: true,
      downloadTableFn: async (url) => ({
        ok: true,
        finalUrl: url,
        fileName: "batch_control.csv",
        format: "csv",
        bytes: fetchedCsvBytes,
      }),
    });
    const searchOutcome = await searchLaunch.done;
    assert.ok(
      searchOutcome.ingestion?.rejectedItems.some((item) => item.itemRef === "check:chk-q2-search-bad"),
      "Search Turn B scoped to q-2 must reject check links targeting q-1 claims",
    );
    assert.ok(
      searchOutcome.ingestion?.rejectedItems.some((item) => item.itemRef === "change:claim-q1-only"),
      "Search Turn B scoped to q-2 must reject edits targeting q-1 claims",
    );
    const afterSearch = await readProject(projDir);
    const q1AfterSearch = afterSearch.claims.find((c) => c.id === "claim-q1-only");
    assert.equal(q1AfterSearch?.evidence.length, 1, "Q1 claim must remain untouched after Q2 search Turn B");
    await searchRunner.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T3: reversible-staging multi-file Undo rolls back on mid-cleanup failure, preserves snapshot for second Undo, never creates DRAFT.html, and uses 'last run' wording", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-t3-undo-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-28T10:00:00.000Z";
  try {
    await createProjectFolder(projectDir, {
      id: "proj-t3-undo",
      title: "Reversible Undo Test",
      question: "Does mid-Undo failure roll back cleanly?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    const prevBriefingJson = `${JSON.stringify({ mode: "guided", oneSentenceAnswer: "Before run." }, null, 2)}\n`;
    await writeFile(path.join(projectDir, BRIEFING_FILE), prevBriefingJson, "utf8");
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    await writeFile(path.join(projectDir, "sources", "fetched", "existing.csv"), "a,b\n1,2\n", "utf8");

    const projectBefore = await readFile(path.join(projectDir, "project.json"), "utf8");
    const claimsBefore = await readFile(path.join(projectDir, "claims.json"), "utf8");

    const snap = await createFullAutoSnapshot(projectDir, "run-t3-1");

    // Unfinalized Undo error uses "last run" wording (never "Full Auto").
    await assert.rejects(
      () => undoFullAutoSnapshot(projectDir, snap.snapshotId),
      (err: unknown) => {
        assert.ok(err instanceof SnapshotStaleError);
        assert.match(err.message, /last run/i);
        assert.doesNotMatch(err.message, /Full Auto/);
        return true;
      },
    );

    // Simulate a run creating 2 check folders, 2 fetched files, and mutating core JSONs + briefing.json.
    const proj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj,
      title: "After Run Title",
      claims: [
        {
          id: "clm-session",
          text: "Added during last run.",
          evidence: [],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });
    const newCheckA = path.join(projectDir, "checks", "chk-new-a");
    const newCheckB = path.join(projectDir, "checks", "chk-new-b");
    await mkdir(newCheckA, { recursive: true });
    await mkdir(newCheckB, { recursive: true });
    await writeFile(path.join(newCheckA, "marker.txt"), "check-a\n", "utf8");
    await writeFile(path.join(newCheckB, "marker.txt"), "check-b\n", "utf8");

    const newFetchedA = path.join(projectDir, "sources", "fetched", "added-a.csv");
    const newFetchedB = path.join(projectDir, "sources", "fetched", "added-b.pdf");
    await writeFile(newFetchedA, "x,y\n1,2\n", "utf8");
    await writeFile(newFetchedB, "%PDF-1.4 added\n", "utf8");

    const postBriefingJson = `${JSON.stringify({ mode: "full-auto", oneSentenceAnswer: "After run." }, null, 2)}\n`;
    await writeFile(path.join(projectDir, BRIEFING_FILE), postBriefingJson, "utf8");

    await finalizeFullAutoSnapshot(projectDir, snap.snapshotId);
    const projectAfterRun = await readFile(path.join(projectDir, "project.json"), "utf8");
    const claimsAfterRun = await readFile(path.join(projectDir, "claims.json"), "utf8");

    // 1. Mid-cleanup failure on 2nd check dir (AFTER 1st check dir was already moved to rollback staging)
    // must restore 1st check dir and keep snapshot intact!
    await assert.rejects(
      () =>
        undoFullAutoSnapshot(projectDir, snap.snapshotId, {
          onBeforeStageCheckRemoval: (checkId) => {
            if (checkId === "chk-new-b") {
              throw new Error("Simulated failure midway through check cleanup");
            }
          },
        }),
      /Simulated failure midway through check cleanup/,
    );
    assert.equal(await readFile(path.join(newCheckA, "marker.txt"), "utf8"), "check-a\n");
    assert.equal(await readFile(path.join(newCheckB, "marker.txt"), "utf8"), "check-b\n");
    assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectAfterRun);
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsAfterRun);
    assert.equal(await readFile(path.join(projectDir, BRIEFING_FILE), "utf8"), postBriefingJson);
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, snap.snapshotId);

    // 2. Mid-cleanup failure on 2nd fetched file (AFTER both check dirs and 1st fetched file were staged)
    // must restore both check dirs and 1st fetched file and keep snapshot intact!
    await assert.rejects(
      () =>
        undoFullAutoSnapshot(projectDir, snap.snapshotId, {
          onBeforeStageFetchedRemoval: (relPath) => {
            if (relPath.endsWith("added-b.pdf")) {
              throw new Error("Simulated failure midway through fetched file cleanup");
            }
          },
        }),
      /Simulated failure midway through fetched file cleanup/,
    );
    assert.equal(await readFile(path.join(newCheckA, "marker.txt"), "utf8"), "check-a\n");
    assert.equal(await readFile(path.join(newCheckB, "marker.txt"), "utf8"), "check-b\n");
    assert.equal(await readFile(newFetchedA, "utf8"), "x,y\n1,2\n");
    assert.equal(await readFile(newFetchedB, "utf8"), "%PDF-1.4 added\n");
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, snap.snapshotId);

    // 3. Failure right before consuming snapshot (AFTER project.json, claims.json, briefing.json were restored)
    // must roll back ALL core JSONs, check dirs, and fetched files and keep snapshot intact!
    await assert.rejects(
      () =>
        undoFullAutoSnapshot(projectDir, snap.snapshotId, {
          onBeforeConsumeSnapshot: () => {
            throw new Error("Simulated failure before consuming snapshot");
          },
        }),
      /Simulated failure before consuming snapshot/,
    );
    assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectAfterRun);
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsAfterRun);
    assert.equal(await readFile(path.join(projectDir, BRIEFING_FILE), "utf8"), postBriefingJson);
    assert.equal(await readFile(path.join(newCheckA, "marker.txt"), "utf8"), "check-a\n");
    assert.equal(await readFile(newFetchedB, "utf8"), "%PDF-1.4 added\n");
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, snap.snapshotId);

    // 4. Subsequent Undo succeeds cleanly, regenerates DRAFT.md, and NEVER creates DRAFT.html!
    const undone = await undoFullAutoSnapshot(projectDir, snap.snapshotId);
    assert.deepEqual(undone.restoredChecksRemoved, ["chk-new-a", "chk-new-b"]);
    assert.deepEqual(undone.restoredFetchedFilesRemoved, ["fetched/added-a.csv", "fetched/added-b.pdf"]);
    assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectBefore);
    assert.equal(await readFile(path.join(projectDir, "claims.json"), "utf8"), claimsBefore);
    assert.equal(await readFile(path.join(projectDir, BRIEFING_FILE), "utf8"), prevBriefingJson);
    assert.equal(
      await stat(path.join(projectDir, "sources", "fetched", "existing.csv")).then(() => true, () => false),
      true,
      "Pre-existing fetched file must be preserved",
    );
    assert.equal(
      await stat(path.join(projectDir, "DRAFT.md")).then(() => true, () => false),
      true,
      "Undo must regenerate app-owned DRAFT.md",
    );
    assert.equal(
      await stat(path.join(projectDir, "DRAFT.html")).then(() => true, () => false),
      false,
      "Undo must NEVER create DRAFT.html",
    );
    assert.equal(await getLatestUndoableSnapshot(projectDir), undefined);

    // Already-undone error uses "last run" wording (never "Full Auto").
    await assert.rejects(
      () => undoFullAutoSnapshot(projectDir, snap.snapshotId),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /last run/i);
        assert.doesNotMatch(err.message, /Full Auto/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("T3: retry recording supersedesCheckId on new check -> Undo -> reopen automatically un-supersedes old check without mutating old check.json", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-t3-supersede-undo-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-28T11:00:00.000Z";
  try {
    await createProjectFolder(projectDir, {
      id: "proj-supersede-undo",
      title: "Retry Undo Superseding Test",
      question: "Does Undo restore an old check without mutating old check.json?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(projectDir, "sources", "assay.csv"), MULTI_SITE_CSV, "utf8");
    const csvHash = createHash("sha256").update(MULTI_SITE_CSV, "utf8").digest("hex");

    const oldFailedCheck: Check = {
      id: "chk-old-failed",
      kind: "data",
      title: "Initial failed primary check",
      role: "primary",
      verdict: "failed",
      summary: "Check failed: initial script error",
      dataUnit: {
        unitIds: [],
        inputHashes: [csvHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["assay.csv"],
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: "s-old",
        paramsHash: "p-old",
        inputHashes: { "assay.csv": csvHash },
        inputFileKinds: { "assay.csv": "tabular" },
        resultHash: "",
        exitCode: 1,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const base = await readProject(projectDir);
    await writeProject(projectDir, {
      ...base,
      checks: { "chk-old-failed": oldFailedCheck },
      claims: [
        {
          id: "clm-main",
          text: "Treatment raises assay values.",
          evidence: [{ checkId: "chk-old-failed", role: "primary" }],
          authoredBy: { actor: "agent" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const oldCheckJsonPath = path.join(projectDir, "checks", "chk-old-failed", "check.json");
    const oldCheckJsonBefore = await readFile(oldCheckJsonPath, "utf8");

    const snap = await createFullAutoSnapshot(projectDir, "run-retry-1");

    // Retry creates a new check recording supersedesCheckId on the NEW check only (old check.json untouched).
    const retryCheck: Check = {
      id: "chk-retry-ok",
      kind: "data",
      title: "Retried primary check",
      role: "primary",
      verdict: "supports",
      summary: "Treated exceeds vehicle by 8.1 units.",
      supersedesCheckId: "chk-old-failed",
      supersedesMeta: { claimId: "clm-main", role: "primary" },
      dataUnit: {
        unitKind: "global",
        unitIds: ["S1", "S2"],
        inputHashes: [csvHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      declaredInputs: ["assay.csv"],
      result: { verdict: "supports", summary: "Treated exceeds vehicle.", metrics: { mean_diff: 8.1 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12.0",
        scriptHash: "s-retry",
        paramsHash: "p-retry",
        inputHashes: { "assay.csv": csvHash },
        inputFileKinds: { "assay.csv": "tabular" },
        resultHash: "r-retry",
        exitCode: 0,
        durationMs: 15,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const afterRetryProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...afterRetryProj,
      checks: {
        ...afterRetryProj.checks,
        "chk-retry-ok": retryCheck,
      },
      claims: afterRetryProj.claims.map((c) =>
        c.id === "clm-main"
          ? { ...c, evidence: [...c.evidence, { checkId: "chk-retry-ok", role: "primary" as const }] }
          : c,
      ),
      updatedAt: now,
    });
    await finalizeFullAutoSnapshot(projectDir, snap.snapshotId);

    // Before Undo: chk-old-failed is dynamically superseded and its check.json was NEVER mutated.
    assert.equal(await readFile(oldCheckJsonPath, "utf8"), oldCheckJsonBefore);
    const evalBeforeUndo = evaluateProject(await readProject(projectDir));
    assert.deepEqual(evalBeforeUndo.claims[0]?.supersededCheckIds, ["chk-old-failed"]);
    assert.equal(evalBeforeUndo.claims[0]?.primaryStatus, "observed");

    // Undo deletes chk-retry-ok and restores claims.json/project.json -> reopening un-supersedes chk-old-failed!
    const undoRes = await undoFullAutoSnapshot(projectDir, snap.snapshotId);
    assert.deepEqual(undoRes.restoredChecksRemoved, ["chk-retry-ok"]);
    const reopened = await readProject(projectDir);
    assert.equal(reopened.checks["chk-retry-ok"], undefined);
    assert.ok(reopened.checks["chk-old-failed"]);
    assert.equal(await readFile(oldCheckJsonPath, "utf8"), oldCheckJsonBefore);
    const evalReopened = evaluateProject(reopened);
    assert.equal(evalReopened.claims[0]?.supersededCheckIds, undefined);
    assert.equal(evalReopened.claims[0]?.primaryStatus, "untested");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Undo rollback preserves rollbackDir when restoring a moved check dir or fetched file fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-undo-keep-rollback-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-28T12:00:00.000Z";
  try {
    await createProjectFolder(projectDir, {
      id: "proj-rollback-keep",
      title: "Rollback Preservation Test",
      question: "Does failed rollback retain rollbackDir?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await mkdir(path.join(projectDir, "sources", "fetched"), { recursive: true });
    const snap = await createFullAutoSnapshot(projectDir, "run-rb-1");

    const checkDir = path.join(projectDir, "checks", "chk-rb-1");
    await mkdir(checkDir, { recursive: true });
    await writeFile(path.join(checkDir, "marker.txt"), "precious-check-data\n", "utf8");
    const fetchedPath = path.join(projectDir, "sources", "fetched", "precious.csv");
    await writeFile(fetchedPath, "col\n1\n", "utf8");
    await finalizeFullAutoSnapshot(projectDir, snap.snapshotId);

    // During Undo (after checkDir and fetchedPath were moved into rollbackDir), create non-empty colliding
    // directories at both original paths so rollback rename() fails, then throw.
    await assert.rejects(
      () =>
        undoFullAutoSnapshot(projectDir, snap.snapshotId, {
          onBeforeConsumeSnapshot: async () => {
            await mkdir(checkDir, { recursive: true });
            await writeFile(path.join(checkDir, "blocker.txt"), "conflict\n", "utf8");
            await mkdir(fetchedPath, { recursive: true });
            await writeFile(path.join(fetchedPath, "blocker.txt"), "conflict\n", "utf8");
            throw new Error("Simulated commit failure with colliding restore paths");
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Simulated commit failure with colliding restore paths/);
        assert.match(err.message, /undo rollback also failed/i);
        assert.match(err.message, /restore fetched file "fetched\/precious\.csv"/);
        assert.match(err.message, /restore check "chk-rb-1"/);
        assert.match(err.message, /rollback staging preserved at/);
        return true;
      },
    );

    const snapshotsDir = path.join(projectDir, "work", "v2-snapshots");
    const entries = await readdir(snapshotsDir);
    const rollbackDirs = entries.filter((name) => name.startsWith(`.undo-staging-${snap.snapshotId}-`));
    assert.equal(rollbackDirs.length, 1, "rollbackDir must NOT be deleted when rollback restore fails");
    const preservedRollbackDir = path.join(snapshotsDir, rollbackDirs[0]!);
    assert.equal(
      await readFile(path.join(preservedRollbackDir, "checks", "chk-rb-1", "marker.txt"), "utf8"),
      "precious-check-data\n",
    );
    const stagedFetched = await readdir(path.join(preservedRollbackDir, "fetched"));
    assert.equal(stagedFetched.length, 1);
    assert.equal(await readFile(path.join(preservedRollbackDir, "fetched", stagedFetched[0]!), "utf8"), "col\n1\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("check-runner regressions: failed-check param rerun preserves paramsHash, successful rerun clears sourceRemovedFiles, publish window rolls back on failure, and execProcess kills forked grandchildren", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-check-runner-reg-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-28T12:30:00.000Z";
  try {
    await createProjectFolder(projectDir, {
      id: "proj-chk-reg",
      title: "Check Runner Regressions",
      question: "Do check-runner invariants hold?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });
    await writeFile(path.join(projectDir, "sources", "data.csv"), "x\n1\n2\n", "utf8");
    const dataHash = await sha256File(path.join(projectDir, "sources", "data.csv"));

    const marker = String(8100 + (process.pid % 400));
    const scriptBody = `import argparse, json, shutil, subprocess, sys
from pathlib import Path

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    params = json.loads(Path(a.params).read_text(encoding="utf-8"))
    if params.get("spawn_grandchild"):
        sleep_bin = shutil.which("sleep") or "/bin/sleep"
        subprocess.Popen([sleep_bin, str(params["marker"])])
    if params.get("fail"):
        sys.stderr.write("intentional failure\\n")
        sys.exit(2)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "result.json").write_text(json.dumps({
        "verdict": "supports",
        "summary": f"Succeeded with scale={params.get('scale', 1)}.",
        "metrics": {"scale": params.get("scale", 1)},
    }) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;
    const failedSnap = await createFullAutoSnapshot(projectDir, "run-before-failed-check");
    const checkDir = path.join(projectDir, "checks", "chk-reg");
    await mkdir(checkDir, { recursive: true });
    await writeFile(path.join(checkDir, "script.py"), scriptBody, "utf8");
    const initialParamsText = `${JSON.stringify({ fail: true, scale: 1 }, null, 2)}\n`;
    await writeFile(path.join(checkDir, "params.json"), initialParamsText, "utf8");

    const seedFailedRegCheck = async (): Promise<void> => {
      await mkdir(checkDir, { recursive: true });
      await writeFile(path.join(checkDir, "script.py"), scriptBody, "utf8");
      await writeFile(path.join(checkDir, "params.json"), initialParamsText, "utf8");
      const base = await readProject(projectDir);
      await writeProject(projectDir, {
        ...base,
        checks: {
          ...base.checks,
          "chk-reg": {
            id: "chk-reg",
            kind: "data",
            title: "Regression check",
            role: "primary",
            verdict: "failed",
            summary: "Check failed: initial error",
            declaredInputs: ["data.csv"],
            sourceRemovedFiles: ["data.csv"],
            scriptPath: "checks/chk-reg/script.py",
            paramsPath: "checks/chk-reg/params.json",
            outDir: "checks/chk-reg/out",
            dataUnit: {
              unitIds: [],
              inputHashes: [dataHash],
              derivedFromHashes: [],
              cohortIds: [],
              rowFingerprintCounts: {},
            },
            authoredBy: { actor: "agent" },
            createdAt: now,
          },
        },
        updatedAt: now,
      });
    };
    await seedFailedRegCheck();
    await finalizeFullAutoSnapshot(projectDir, failedSnap.snapshotId);
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, failedSnap.snapshotId);

    const projectJsonBeforeFailedRerun = await readFile(path.join(projectDir, "project.json"), "utf8");
    const checkJsonBeforeFailedRerun = await readFile(path.join(checkDir, "check.json"), "utf8");

    // 1. Parameter rerun with modified params on a previously FAILED check (result === undefined) that still fails
    // MUST throw CheckRerunFailedError and NEVER write a mismatched lastRun.paramsHash!
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-reg", { scale: 2, fail: true }),
      CheckRerunFailedError,
    );
    assert.equal(await readFile(path.join(checkDir, "params.json"), "utf8"), initialParamsText);
    assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectJsonBeforeFailedRerun);
    assert.equal(await readFile(path.join(checkDir, "check.json"), "utf8"), checkJsonBeforeFailedRerun);
    const afterRejectedPatch = await readProject(projectDir);
    assert.equal(afterRejectedPatch.checks["chk-reg"]?.lastRun, undefined);

    // 2. MF #13: Plain Rerun (empty paramsPatch {}) on a previously FAILED check that still fails
    // MUST throw CheckRerunFailedError with diagnostics, preserve project.json & check.json untouched,
    // and keep undoFullAutoSnapshot working cleanly!
    await assert.rejects(
      () => updateCheckParamsAndRerun(projectDir, "chk-reg", {}),
      (err: unknown) => {
        assert.ok(err instanceof CheckRerunFailedError, `Expected CheckRerunFailedError, got ${String(err)}`);
        assert.equal(err.exitCode, 2);
        assert.match(err.stderrTail ?? "", /intentional failure/);
        return true;
      },
    );
    assert.equal(await readFile(path.join(checkDir, "params.json"), "utf8"), initialParamsText);
    assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectJsonBeforeFailedRerun);
    assert.equal(await readFile(path.join(checkDir, "check.json"), "utf8"), checkJsonBeforeFailedRerun);
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, failedSnap.snapshotId);
    const undoneAfterFailedRerun = await undoFullAutoSnapshot(projectDir, failedSnap.snapshotId);
    assert.deepEqual(undoneAfterFailedRerun.restoredChecksRemoved, ["chk-reg"]);
    const afterUndoProject = await readProject(projectDir);
    assert.equal(
      afterUndoProject.checks["chk-reg"],
      undefined,
      "undoFullAutoSnapshot must succeed cleanly after rerunning an already-failed check with unchanged params",
    );

    // Re-seed chk-reg for steps 3 & 4.
    await seedFailedRegCheck();

    // 3. Successful rerun clears sourceRemovedFiles AND kills forked grandchild inheriting stdio promptly!
    await writeProject(projectDir, {
      ...(await readProject(projectDir)),
      checks: {
        ...(await readProject(projectDir)).checks,
        "chk-reg": {
          ...(await readProject(projectDir)).checks["chk-reg"]!,
          sourceRemovedFiles: ["data.csv"],
        },
      },
    });
    const startedAt = Date.now();
    const okRerun = await updateCheckParamsAndRerun(projectDir, "chk-reg", {
      fail: false,
      scale: 3,
      spawn_grandchild: true,
      marker,
    });
    assert.ok(Date.now() - startedAt < 10_000, "execProcess must not hang waiting for forked grandchild stdio");
    assert.equal(await waitUntilGone(`sleep ${marker}`), 0, "execProcess must kill forked grandchild on exit");
    assert.equal(okRerun.check.verdict, "supports");
    assert.equal(okRerun.check.sourceRemovedFiles, undefined, "successful rerun must clear sourceRemovedFiles");

    // 4. Failure during persistProject rolls back both out/ and params.json atomically AND leaves Undo intact,
    // even if a partial check.json write occurred before persistProject threw.
    const undoSnap = await createFullAutoSnapshot(projectDir, "run-before-persist-fail");
    await finalizeFullAutoSnapshot(projectDir, undoSnap.snapshotId);
    assert.equal((await getLatestUndoableSnapshot(projectDir))?.snapshotId, undoSnap.snapshotId);

    const goodParamsText = await readFile(path.join(checkDir, "params.json"), "utf8");
    const goodResultText = await readFile(path.join(checkDir, "out", "result.json"), "utf8");
    const goodCheckJsonText = await readFile(path.join(checkDir, "check.json"), "utf8");
    await assert.rejects(
      () =>
        updateCheckParamsAndRerun(
          projectDir,
          "chk-reg",
          { scale: 42, spawn_grandchild: false },
          {
            writeProjectFn: async (_dir, nextProj) => {
              // Simulate a partial check.json write followed by a project.json write failure (then store rollback).
              await writeFile(
                path.join(checkDir, "check.json"),
                `${JSON.stringify(nextProj.checks["chk-reg"], null, 2)}\n`,
                "utf8",
              );
              await writeFile(path.join(checkDir, "check.json"), goodCheckJsonText, "utf8");
              throw new Error("Simulated persist failure");
            },
          },
        ),
      /Simulated persist failure/,
    );
    assert.equal(await readFile(path.join(checkDir, "params.json"), "utf8"), goodParamsText);
    assert.equal(await readFile(path.join(checkDir, "out", "result.json"), "utf8"), goodResultText);
    assert.equal(
      (await getLatestUndoableSnapshot(projectDir))?.snapshotId,
      undoSnap.snapshotId,
      "Failed persistProject rollback must leave finalized Undo snapshot intact",
    );

    // 4b. If rollback itself fails after persistProject throws, the rollback error is surfaced loudly (not swallowed).
    await assert.rejects(
      () =>
        updateCheckParamsAndRerun(
          projectDir,
          "chk-reg",
          { scale: 99, spawn_grandchild: false },
          {
            writeProjectFn: async () => {
              // Replace out/ backup target collision by removing the backup dir before rollback runs.
              const entries = await readdir(checkDir);
              for (const name of entries) {
                if (name.startsWith(".out.prev.")) {
                  await rm(path.join(checkDir, name), { recursive: true, force: true });
                }
              }
              throw new Error("Simulated persist failure with broken backup");
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Simulated persist failure with broken backup/);
        assert.match(err.message, /additionally, rollback failed: restore out\//);
        return true;
      },
    );
    // Restore clean out/result.json after the intentional broken-backup rollback test.
    await mkdir(path.join(checkDir, "out"), { recursive: true });
    await writeFile(path.join(checkDir, "out", "result.json"), goodResultText, "utf8");
    await writeFile(path.join(checkDir, "params.json"), goodParamsText, "utf8");

    // Also verify runDataCheck on a check with sourceRemovedFiles clears it on success.
    await writeProject(projectDir, {
      ...(await readProject(projectDir)),
      checks: {
        ...(await readProject(projectDir)).checks,
        "chk-reg": {
          ...(await readProject(projectDir)).checks["chk-reg"]!,
          sourceRemovedFiles: ["data.csv"],
        },
      },
    });
    const directRun = await runDataCheck(projectDir, "chk-reg");
    assert.equal(directRun.check.sourceRemovedFiles, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LocalFakeV2AgentProgram emits valid DirectionQuestion schema grounded in sources/ and server.close() closes agent programs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-fake-dir-server-close-"));
  const boardDir = path.join(root, "board");
  const stagingDir = path.join(root, "staging");
  try {
    await mkdir(path.join(boardDir, "sources"), { recursive: true });
    await mkdir(stagingDir, { recursive: true });
    const fake = new LocalFakeV2AgentProgram();

    // Empty sources/ -> directionQuestions falls back to [].
    await fake.startRun(
      {
        boardFolder: boardDir,
        instruction: 'Return directionQuestions with EXACTLY 1 question with `"effect": "sets-question"`.',
        model: "fake-v2",
        effort: "medium",
        runLogFile: path.join(root, "log1.jsonl"),
        packageCacheFolder: root,
        pythonsFolder: root,
        uvPath: "uv",
        extraWritableFolders: [stagingDir],
      },
      () => {},
    ).done;
    const emptyProposal = JSON.parse(await readFile(path.join(stagingDir, "proposal.json"), "utf8")) as {
      directionQuestions: unknown[];
    };
    assert.deepEqual(emptyProposal.directionQuestions, []);

    // With a real file in sources/, emits valid DirectionQuestion schema grounded in that file.
    await writeFile(path.join(boardDir, "sources", "assay.csv"), "a,b\n1,2\n", "utf8");
    await fake.startRun(
      {
        boardFolder: boardDir,
        instruction: 'Return directionQuestions with EXACTLY 1 question with `"effect": "sets-question"`.',
        model: "fake-v2",
        effort: "medium",
        runLogFile: path.join(root, "log2.jsonl"),
        packageCacheFolder: root,
        pythonsFolder: root,
        uvPath: "uv",
        extraWritableFolders: [stagingDir],
      },
      () => {},
    ).done;
    const validProposal = JSON.parse(await readFile(path.join(stagingDir, "proposal.json"), "utf8")) as {
      directionQuestions: Array<{
        id: string;
        effect: string;
        prompt: string;
        groundedIn: string[];
        options: Array<{ id: string; label: string; recommended?: boolean }>;
      }>;
    };
    assert.equal(validProposal.directionQuestions.length, 1);
    const q = validProposal.directionQuestions[0]!;
    assert.equal(q.effect, "sets-question");
    assert.ok(q.prompt.length > 0 && q.prompt.length <= 120);
    assert.deepEqual(q.groundedIn, ["assay.csv"]);
    assert.equal(q.options.length, 2);
    assert.equal(q.options[0]!.id, "opt-primary");
    assert.equal(q.options[0]!.recommended, true);
    assert.equal(q.options[1]!.id, "opt-summary");
    assert.equal(q.options[1]!.recommended, undefined);

    // Verify server.close() calls program.close() on all agent programs.
    let closedCount = 0;
    const closableProgram: AgentProgram = {
      name: "ClosableAgent",
      defaultChoice: { model: "m" },
      async listModels() {
        return [{ name: "m", displayName: "M", efforts: [] }];
      },
      startRun() {
        return { done: Promise.resolve(), stop: async () => {} };
      },
      async close() {
        closedCount += 1;
      },
    };
    const rendererDir = path.join(root, "renderer");
    await mkdir(rendererDir, { recursive: true });
    await writeFile(path.join(rendererDir, "index.html"), "<html><head></head><body></body></html>", "utf8");
    const srv = await startServer({
      boardsFolder: path.join(root, "boards"),
      settingsFile: path.join(root, "settings.json"),
      rendererFolder: rendererDir,
      agentPrograms: [closableProgram],
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: {
        uvFolders: [],
        dataFolder: path.join(root, "data"),
        uvDownload: { version: "0.0.0", url: "https://example.invalid/uv.tar.gz", sha256: "0".repeat(64), archiveMember: "uv", timeoutMs: 1000 },
      },
    });
    await srv.close();
    assert.equal(closedCount, 1, "server.close() must invoke program.close() on all agent programs");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R2 Builder B regressions: alpha preserves design, design-absent drugA->drugB stays stale, max_control_abs normalizes to max_control_abs_effect, real multi-file save failure rolls back cleanly, and sampleIdColumn rerun refreshes dataUnit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r2-builder-b-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-29T10:00:00.000Z";
  try {
    await createProjectFolder(projectDir, {
      id: "proj-r2-b",
      title: "Duo R2 Builder B Regressions",
      question: "Does drugA raise response compared to vehicle?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });

    const assayCsv = [
      "plate_id,participant_id,condition,value",
      "P1,U01,vehicle,10.00",
      "P1,U02,vehicle,10.02",
      "P1,U03,vehicle,9.98",
      "P1,U04,vehicle,10.01",
      "P1,U05,vehicle,9.99",
      "P1,U06,vehicle,10.00",
      "P1,U07,sham,10.11",
      "P1,U08,sham,10.13",
      "P1,U09,sham,10.10",
      "P1,U10,sham,10.12",
      "P1,U11,sham,10.14",
      "P1,U12,sham,10.12",
      "P1,U13,drugA,14.00",
      "P1,U14,drugA,14.05",
      "P1,U15,drugA,13.95",
      "P1,U16,drugA,14.02",
      "P1,U17,drugA,13.98",
      "P1,U18,drugA,14.00",
      "P1,U19,drugB,12.00",
      "P1,U20,drugB,12.04",
      "P1,U21,drugB,11.96",
      "P1,U22,drugB,12.02",
      "P1,U23,drugB,11.98",
      "P1,U24,drugB,12.00",
      "",
    ].join("\n");
    const assayPath = path.join(projectDir, "sources", "assay.csv");
    await writeFile(assayPath, assayCsv, "utf8");
    const assayHash = await sha256File(assayPath);

    const twoGroupScript = `import argparse, csv, json
from pathlib import Path

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    params = json.loads(Path(a.params).read_text(encoding="utf-8"))
    ga = params.get("group_a", "drugA")
    gb = params.get("group_b", "vehicle")
    alpha = float(params.get("alpha", 0.05))
    vals_a, vals_b = [], []
    with (Path("sources") / params["input_csv"]).open("r", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            if row["condition"] == ga:
                vals_a.append(float(row["value"]))
            elif row["condition"] == gb:
                vals_b.append(float(row["value"]))
    diff = round((sum(vals_a) / len(vals_a)) - (sum(vals_b) / len(vals_b)), 4)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "result.json").write_text(json.dumps({
        "verdict": "supports" if diff > 0.5 else "contradicts",
        "summary": f"{ga} vs {gb} diff={diff} (alpha={alpha}).",
        "metrics": {"diff": diff, "alpha": alpha},
    }) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

    const primaryDir = path.join(projectDir, "checks", "chk-primary");
    const negCtrlDir = path.join(projectDir, "checks", "chk-negctrl");
    await Promise.all([mkdir(primaryDir, { recursive: true }), mkdir(negCtrlDir, { recursive: true })]);
    await writeFile(path.join(primaryDir, "script.py"), twoGroupScript, "utf8");
    await writeFile(
      path.join(primaryDir, "params.json"),
      `${JSON.stringify({ input_csv: "assay.csv", condition_column: "condition", value_column: "value", group_a: "drugA", group_b: "vehicle", alpha: 0.05 }, null, 2)}\n`,
      "utf8",
    );

    await writeFile(path.join(negCtrlDir, "script.py"), createNegativeControlScript(), "utf8");
    await writeFile(
      path.join(negCtrlDir, "params.json"),
      `${JSON.stringify(
        {
          input_csv: "sources/assay.csv",
          condition_column: "condition",
          value_column: "value",
          baseline_label: "vehicle",
          active_label: "drugA",
          control_label: "sham",
          max_control_ratio: 0.5,
          max_control_abs_effect: 0.2,
          max_control_abs: 0.2,
          alpha: 0.05,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const baseProject = await readProject(projectDir);
    const primaryCheck: Check = {
      id: "chk-primary",
      kind: "data",
      title: "Primary drugA vs vehicle",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending.",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-primary/script.py",
      paramsPath: "checks/chk-primary/params.json",
      outDir: "checks/chk-primary/out",
      design: {
        input_csv: "assay.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "drugA",
          group_b: "vehicle",
          control_label: "sham",
        },
      },
      dataUnit: {
        unitColumn: "plate_id",
        unitColumnByInput: { "assay.csv": "plate_id" },
        unitIds: ["P1"],
        inputHashes: [assayHash],
        derivedFromHashes: [],
        cohortIds: ["cohort-a"],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const negCtrlCheck: Check = {
      id: "chk-negctrl",
      kind: "data",
      title: "Negative control (sham)",
      role: "control",
      verdict: "inconclusive",
      summary: "Pending.",
      targetCheckId: "chk-primary",
      builtInBreakItKind: "negative-control",
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-negctrl/script.py",
      paramsPath: "checks/chk-negctrl/params.json",
      outDir: "checks/chk-negctrl/out",
      dataUnit: {
        unitColumn: "plate_id",
        unitColumnByInput: { "assay.csv": "plate_id" },
        unitIds: ["P1"],
        inputHashes: [assayHash],
        derivedFromHashes: [],
        cohortIds: ["cohort-a"],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    await writeProject(projectDir, {
      ...baseProject,
      checks: {
        "chk-primary": primaryCheck,
        "chk-negctrl": negCtrlCheck,
      },
      claims: [
        {
          id: "clm-drug",
          text: "drugA increases value by {{chk-primary:diff:.2f}}.",
          evidence: [
            { checkId: "chk-primary", role: "primary" },
            { checkId: "chk-negctrl", role: "control" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    // Baseline runs.
    const basePrimaryRun = await runDataCheck(projectDir, "chk-primary");
    assert.equal(basePrimaryRun.check.verdict, "supports");
    const basePrimaryHash = computeTargetCheckRunHash(basePrimaryRun.check);
    assert.ok(basePrimaryHash);

    const baseNegCtrlRun = await runDataCheck(projectDir, "chk-negctrl");
    assert.equal(baseNegCtrlRun.check.verdict, "supports", "Control effect ~0.12 should pass under max_control_abs=0.20");
    assert.equal(baseNegCtrlRun.check.targetCheckRunHash, basePrimaryHash);

    // 1. MF #5b: Changing non-structural `alpha` on a two-group primary check preserves `design`
    //    AND allows dependent stress-test Rerun to refresh cleanly!
    const alphaRerun = await updateCheckParamsAndRerun(projectDir, "chk-primary", { alpha: 0.01 });
    assert.equal(alphaRerun.check.verdict, "supports");
    assert.deepEqual(alphaRerun.check.design, primaryCheck.design, "Changing alpha must NOT remove check.design");
    assert.equal(alphaRerun.after.project.checks["chk-negctrl"]?.verdict, "stale");
    const primaryHashAfterAlpha = computeTargetCheckRunHash(alphaRerun.check);
    assert.ok(primaryHashAfterAlpha && primaryHashAfterAlpha !== basePrimaryHash);

    const refreshedNegCtrl = await updateCheckParamsAndRerun(projectDir, "chk-negctrl", {});
    assert.equal(refreshedNegCtrl.check.verdict, "supports");
    assert.equal(refreshedNegCtrl.check.targetCheckRunHash, primaryHashAfterAlpha);

    // 2. MF #5e: Patching `max_control_abs` from 0.20 -> 0.05 updates canonical `max_control_abs_effect`
    //    and deletes `max_control_abs` so Python enforces 0.05 (control effect ~0.12 now fails/contradicts)!
    const tighterNegCtrl = await updateCheckParamsAndRerun(projectDir, "chk-negctrl", { max_control_abs: 0.05 });
    const persistedNegParams = JSON.parse(
      await readFile(path.join(negCtrlDir, "params.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(persistedNegParams.max_control_abs_effect, 0.05);
    assert.equal(Object.hasOwn(persistedNegParams, "max_control_abs"), false, "Duplicate max_control_abs must be deleted");
    assert.notEqual(
      tighterNegCtrl.check.verdict,
      "supports",
      `Control effect ~0.12 must fail once max_control_abs=0.05 is enforced (got ${tighterNegCtrl.check.verdict}: ${tighterNegCtrl.check.summary})`,
    );

    // Also verify patching max_control_abs_effect back to 0.20 restores passing verdict and keeps no stale alias.
    const relaxedNegCtrl = await updateCheckParamsAndRerun(projectDir, "chk-negctrl", { max_control_abs_effect: 0.2 });
    assert.equal(relaxedNegCtrl.check.verdict, "supports");
    const relaxedNegParams = JSON.parse(
      await readFile(path.join(negCtrlDir, "params.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(relaxedNegParams.max_control_abs_effect, 0.2);
    assert.equal(Object.hasOwn(relaxedNegParams, "max_control_abs"), false);

    // 3. MF #5c: Target check WITHOUT `design` switching group_a from "drugA" -> "drugB"
    //    must cause findTargetDesignMismatches to catch the mismatch and keep the drugA control `stale`!
    const drugBRerun = await updateCheckParamsAndRerun(projectDir, "chk-primary", { group_a: "drugB" });
    assert.equal(drugBRerun.check.design, undefined, "Changing group_a to drugB invalidates cached drugA design");
    assert.equal(drugBRerun.after.project.checks["chk-negctrl"]?.verdict, "stale");

    // Direct unit check on exported findTargetDesignMismatches for design-absent target (active_label & custom cutoff).
    const activeMismatches = findTargetDesignMismatches(
      { active_label: "drugA", baseline_label: "vehicle" },
      drugBRerun.check,
      { group_a: "drugB", group_b: "vehicle" },
    );
    assert.ok(activeMismatches.some((m) => m.includes("drugA") && m.includes("drugB")));

    const customCutoffMismatches = findTargetDesignMismatches(
      { baseline_cutoff: 5, cutoffs: [3, 5, 7] },
      drugBRerun.check,
      { dose_cutoff: 7 },
      { isCutoffSweep: true },
    );
    assert.ok(customCutoffMismatches.some((m) => m.includes("dose_cutoff") && m.includes("7")));

    const missingCutoffMismatches = findTargetDesignMismatches(
      { baseline_cutoff: 5, cutoffs: [3, 5, 7] },
      drugBRerun.check,
      { alpha: 0.05 },
      { isCutoffSweep: true },
    );
    assert.ok(
      missingCutoffMismatches.some((m) => m.includes("Target check has no structured design to verify baseline_cutoff")),
    );

    // End-to-end Rerun of the drugA negative control while target has no design and group_a="drugB" stays stale!
    const staleNegCtrlRerun = await updateCheckParamsAndRerun(projectDir, "chk-negctrl", {});
    assert.equal(staleNegCtrlRerun.check.verdict, "stale", "drugA negative control must remain stale after target switches to drugB");
    assert.equal(
      staleNegCtrlRerun.check.targetCheckRunHash,
      primaryHashAfterAlpha,
      "Stale negative control must NOT advance targetCheckRunHash",
    );

    // 4. Multi-file save failure (real writeProject writes check.json then fails on project.json)
    //    rolls back BOTH params.json/out/ AND project.json/check.json cleanly!
    const paramsBeforeFail = await readFile(path.join(primaryDir, "params.json"), "utf8");
    const resultBeforeFail = await readFile(path.join(primaryDir, "out", "result.json"), "utf8");
    const projectJsonBeforeFail = await readFile(path.join(projectDir, "project.json"), "utf8");
    const checkJsonBeforeFail = await readFile(path.join(primaryDir, "check.json"), "utf8");
    if (process.geteuid?.() !== 0) {
      await assert.rejects(
        () =>
          updateCheckParamsAndRerun(
            projectDir,
            "chk-primary",
            { alpha: 0.02 },
            {
              writeProjectFn: async (dir, nextProj) => {
                // Make projectDir read-only while checks/chk-primary/ remains writable so real writeProject
                // writes check.json first, then fails on claims.json/project.json and rolls back check.json.
                await chmod(dir, 0o555);
                try {
                  await writeProject(dir, nextProj);
                } finally {
                  await chmod(dir, 0o755);
                }
              },
            },
          ),
        /EACCES|EPERM/,
      );
      assert.equal(await readFile(path.join(primaryDir, "params.json"), "utf8"), paramsBeforeFail);
      assert.equal(await readFile(path.join(primaryDir, "out", "result.json"), "utf8"), resultBeforeFail);
      assert.equal(await readFile(path.join(projectDir, "project.json"), "utf8"), projectJsonBeforeFail);
      assert.equal(await readFile(path.join(primaryDir, "check.json"), "utf8"), checkJsonBeforeFail);
    }

    // 5. MF #1: Correcting sampleIdColumn in sourceSamplingRecords (matching exact SHA-256) and rerunning
    //    refreshes dataUnit.unitIds, unitColumn, and unitColumnByInput from the new column!
    const projBeforeSampling = await readProject(projectDir);
    assert.deepEqual(projBeforeSampling.checks["chk-primary"]?.dataUnit.unitIds, ["P1"]);
    assert.equal(projBeforeSampling.checks["chk-primary"]?.dataUnit.unitColumn, "plate_id");

    // Wrong sourceHash must be ignored.
    await writeProject(projectDir, {
      ...projBeforeSampling,
      sourceSamplingRecords: {
        "assay.csv": {
          sourceFile: "assay.csv",
          sourceHash: "0".repeat(64),
          sampledPopulation: "Assay cohort",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "participant_id",
          cohortId: "cohort-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      updatedAt: now,
    });
    const wrongHashRerun = await runDataCheck(projectDir, "chk-primary");
    assert.equal(wrongHashRerun.check.dataUnit.unitColumn, "plate_id");
    assert.deepEqual(wrongHashRerun.check.dataUnit.unitIds, ["P1"]);

    // Exact matching sourceHash refreshes unitIds, unitColumn, and unitColumnByInput on rerun!
    const projBeforeExact = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projBeforeExact,
      sourceSamplingRecords: {
        "assay.csv": {
          sourceFile: "assay.csv",
          sourceHash: assayHash,
          sampledPopulation: "Assay cohort",
          sampleIdSystem: "participant_id",
          sampleIdColumn: "participant_id",
          cohortId: "cohort-a",
          confirmedBy: "scientist",
          confirmedAt: now,
        },
      },
      updatedAt: now,
    });
    const refreshedSamplingRerun = await runDataCheck(projectDir, "chk-primary");
    assert.equal(refreshedSamplingRerun.check.dataUnit.unitColumn, "participant_id");
    assert.deepEqual(refreshedSamplingRerun.check.dataUnit.unitColumnByInput, { "assay.csv": "participant_id" });
    assert.equal(refreshedSamplingRerun.check.dataUnit.unitIds.length, 24);
    assert.ok(refreshedSamplingRerun.check.dataUnit.unitIds.includes("U01"));
    assert.ok(refreshedSamplingRerun.check.dataUnit.unitIds.includes("U24"));
  } finally {
    await chmod(projectDir, 0o755).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R3 Builder B regressions: unknown target param removes design (MF #3a), full stress-test param & unverifiable checks stay stale (MF #3b), custom primary max_control_abs preserved (MF #4c), and separate baseline_cutoff passes cutoff-sweep validation (SF)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r3-builder-b-"));
  const projectDir = path.join(root, "proj");
  const now = "2026-12-29T12:00:00.000Z";
  try {
    await createProjectFolder(projectDir, {
      id: "proj-r3-b",
      title: "Duo R3 Builder B Regressions",
      question: "Does drugA outperform placebo across blocks?",
      scopeNotes: "",
      createdAt: now,
      updatedAt: now,
    });

    const trialCsv = [
      "sample_id,block,visit,condition,value",
      "S01,B1,V1,placebo,10.0",
      "S02,B1,V1,placebo,10.2",
      "S03,B1,V1,placebo,10.1",
      "S04,B1,V1,drugA,15.0",
      "S05,B1,V1,drugA,15.2",
      "S06,B1,V1,drugA,15.1",
      "S07,B2,V1,placebo,10.1",
      "S08,B2,V1,placebo,9.9",
      "S09,B2,V1,placebo,10.0",
      "S10,B2,V1,drugA,14.9",
      "S11,B2,V1,drugA,15.1",
      "S12,B2,V1,drugA,15.0",
      "S13,B1,V1,drugB,12.5",
      "S14,B1,V1,drugB,12.7",
      "S15,B1,V1,drugB,12.6",
      "S16,B2,V1,drugB,12.4",
      "S17,B2,V1,drugB,12.6",
      "S18,B2,V1,drugB,12.5",
      "",
    ].join("\n");
    const trialPath = path.join(projectDir, "sources", "trial.csv");
    await writeFile(trialPath, trialCsv, "utf8");
    const trialHash = await sha256File(trialPath);

    const customTreatmentScript = `import argparse, csv, json
from pathlib import Path

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--params", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    params = json.loads(Path(a.params).read_text(encoding="utf-8"))
    tx = params["treatment"]
    ctrl = params["control"]
    max_abs = float(params["max_control_abs"])
    alpha = float(params.get("alpha", 0.05))
    vt, vc = [], []
    with (Path("sources") / "trial.csv").open("r", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            if row["condition"] == tx:
                vt.append(float(row["value"]))
            elif row["condition"] == ctrl:
                vc.append(float(row["value"]))
    diff = round((sum(vt) / len(vt)) - (sum(vc) / len(vc)), 4)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "result.json").write_text(json.dumps({
        "verdict": "supports" if diff > max_abs else "contradicts",
        "summary": f"{tx} vs {ctrl}: diff={diff} (alpha={alpha}, max_control_abs={max_abs}).",
        "metrics": {"diff": diff, "alpha": alpha, "max_control_abs": max_abs},
    }) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

    const primaryDir = path.join(projectDir, "checks", "chk-r3-primary");
    const permDir = path.join(projectDir, "checks", "chk-r3-perm");
    await Promise.all([mkdir(primaryDir, { recursive: true }), mkdir(permDir, { recursive: true })]);
    await writeFile(path.join(primaryDir, "script.py"), customTreatmentScript, "utf8");
    await writeFile(
      path.join(primaryDir, "params.json"),
      `${JSON.stringify(
        {
          treatment: "drugA",
          control: "placebo",
          block_column: "block",
          claim_assertion: "effect",
          alpha: 0.05,
          max_control_abs: 0.4,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(path.join(permDir, "script.py"), createLabelPermutationScript(), "utf8");
    await writeFile(
      path.join(permDir, "params.json"),
      `${JSON.stringify(
        {
          input_csv: "sources/trial.csv",
          condition_column: "condition",
          value_column: "value",
          group_a: "drugA",
          group_b: "placebo",
          block_column: "block",
          claim_assertion: "effect",
          n_permutations: 100,
          alpha: 0.05,
          seed: 7,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const baseProject = await readProject(projectDir);
    const primaryCheck: Check = {
      id: "chk-r3-primary",
      kind: "data",
      title: "Primary drugA vs placebo",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending.",
      declaredInputs: ["trial.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-r3-primary/script.py",
      paramsPath: "checks/chk-r3-primary/params.json",
      outDir: "checks/chk-r3-primary/out",
      design: {
        input_csv: "trial.csv",
        value_column: "value",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "drugA",
          group_b: "placebo",
        },
        unit_column: "sample_id",
        block_column: "block",
        claimAssertion: "effect",
      },
      dataUnit: {
        unitColumn: "sample_id",
        unitIds: ["S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08"],
        inputHashes: [trialHash],
        derivedFromHashes: [],
        cohortIds: ["trial-c1"],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const permCheck: Check = {
      id: "chk-r3-perm",
      kind: "data",
      title: "Label permutation (drugA vs placebo)",
      role: "break-it",
      verdict: "inconclusive",
      summary: "Pending.",
      targetCheckId: "chk-r3-primary",
      declaredInputs: ["trial.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-r3-perm/script.py",
      paramsPath: "checks/chk-r3-perm/params.json",
      outDir: "checks/chk-r3-perm/out",
      dataUnit: {
        unitColumn: "sample_id",
        unitIds: ["S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08"],
        inputHashes: [trialHash],
        derivedFromHashes: [],
        cohortIds: ["trial-c1"],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    await writeProject(projectDir, {
      ...baseProject,
      checks: {
        "chk-r3-primary": primaryCheck,
        "chk-r3-perm": permCheck,
      },
      claims: [
        {
          id: "clm-trial",
          text: "drugA increases value by {{chk-r3-primary:diff:.2f}}.",
          evidence: [
            { checkId: "chk-r3-primary", role: "primary" },
            { checkId: "chk-r3-perm", role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const runPrimary0 = await runDataCheck(projectDir, "chk-r3-primary");
    assert.equal(runPrimary0.check.verdict, "supports");
    const runPerm0 = await runDataCheck(projectDir, "chk-r3-perm");
    assert.equal(runPerm0.check.verdict, "supports");
    const primaryHash0 = computeTargetCheckRunHash(runPrimary0.check);
    assert.equal(runPerm0.check.targetCheckRunHash, primaryHash0);

    // MF #4c: Editing an unrelated param (`alpha`) OR `max_control_abs` on a custom primary script MUST leave
    // `max_control_abs` untouched in params.json (never renamed to `max_control_abs_effect`)!
    const alphaEdit = await updateCheckParamsAndRerun(projectDir, "chk-r3-primary", { alpha: 0.01 });
    assert.equal(alphaEdit.check.verdict, "supports");
    assert.deepEqual(alphaEdit.check.design, primaryCheck.design, "Allowlisted alpha change preserves design");
    const paramsAfterAlpha = JSON.parse(await readFile(path.join(primaryDir, "params.json"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(paramsAfterAlpha.max_control_abs, 0.4, "Custom primary max_control_abs must stay untouched");
    assert.equal(Object.hasOwn(paramsAfterAlpha, "max_control_abs_effect"), false);

    const directMaxControlAbsEdit = await updateCheckParamsAndRerun(projectDir, "chk-r3-primary", {
      max_control_abs: 0.5,
    });
    assert.equal(directMaxControlAbsEdit.check.verdict, "supports");
    const paramsAfterDirect = JSON.parse(await readFile(path.join(primaryDir, "params.json"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(paramsAfterDirect.max_control_abs, 0.5, "Custom primary max_control_abs must NOT be renamed");
    assert.equal(Object.hasOwn(paramsAfterDirect, "max_control_abs_effect"), false);
    // Non-allowlisted param `max_control_abs` on a primary check invalidates cached design.
    assert.equal(directMaxControlAbsEdit.check.design, undefined);

    // Restore design for MF #3a test: unknown target parameter `treatment: "drugA" -> "drugB"` MUST remove `design`!
    const projRestore = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projRestore,
      checks: {
        ...projRestore.checks,
        "chk-r3-primary": {
          ...projRestore.checks["chk-r3-primary"]!,
          design: primaryCheck.design,
        },
      },
    });
    const switchTreatment = await updateCheckParamsAndRerun(projectDir, "chk-r3-primary", { treatment: "drugB" });
    assert.equal(switchTreatment.check.verdict, "supports");
    assert.equal(
      switchTreatment.check.design,
      undefined,
      "Changing unknown parameter `treatment` from drugA to drugB MUST invalidate cached design",
    );
    const trialProfile = await profileCsvFile(trialPath);
    assert.deepEqual(
      planDeterministicBreakIts(switchTreatment.check.design, trialProfile),
      [],
      "Planner must NOT plan obsolete drugA stress tests once design is removed",
    );
    assert.equal(switchTreatment.after.project.checks["chk-r3-perm"]?.verdict, "stale");

    // MF #3b: Rerunning the drugA permutation against target `treatment: "drugB"` MUST keep it stale!
    const rerunStalePerm = await updateCheckParamsAndRerun(projectDir, "chk-r3-perm", {});
    assert.equal(rerunStalePerm.check.verdict, "stale");
    assert.equal(rerunStalePerm.check.targetCheckRunHash, primaryHash0);

    // MF #3b: claim_assertion ("effect" vs "equivalence" / "no-difference") and block_column mismatches keep stress test stale!
    const claimAssertMismatch = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "drugB",
        group_b: "placebo",
        block_column: "block",
        claim_assertion: "effect",
        n_permutations: 100,
      },
      switchTreatment.check,
      {
        treatment: "drugB",
        control: "placebo",
        block_column: "block",
        claim_assertion: "equivalence",
      },
    );
    assert.ok(
      claimAssertMismatch.some((m) => m.includes("claim_assertion") && m.includes("equivalence")),
      `Expected claim_assertion mismatch, got: ${JSON.stringify(claimAssertMismatch)}`,
    );

    const noDiffMismatch = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "drugA",
        group_b: "placebo",
        block_column: "block",
        claim_assertion: "effect",
        n_permutations: 100,
      },
      {
        ...switchTreatment.check,
        design: {
          ...primaryCheck.design!,
          claimAssertion: "no-difference",
        },
      },
      { treatment: "drugA", control: "placebo", block_column: "block" },
    );
    assert.ok(
      noDiffMismatch.some((m) => m.includes("claim_assertion") && m.includes("no-difference")),
      `Expected design claimAssertion mismatch, got: ${JSON.stringify(noDiffMismatch)}`,
    );

    const blockColMismatch = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "drugB",
        group_b: "placebo",
        block_column: "block",
        claim_assertion: "effect",
        n_permutations: 100,
      },
      switchTreatment.check,
      {
        treatment: "drugB",
        control: "placebo",
        block_column: "site_block",
        claim_assertion: "effect",
      },
    );
    assert.ok(
      blockColMismatch.some((m) => m.includes("block_column") && m.includes("site_block")),
      `Expected block_column mismatch, got: ${JSON.stringify(blockColMismatch)}`,
    );

    // MF #3b: Unverifiable unknown target key (`cohort`) or missing `control_label` when design is absent keeps stress test stale!
    const unknownTargetKeyMismatch = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "drugB",
        group_b: "placebo",
      },
      switchTreatment.check,
      {
        treatment: "drugB",
        control: "placebo",
        cohort: "Cohort2",
      },
    );
    assert.ok(
      unknownTargetKeyMismatch.some((m) => m.includes("cohort")),
      `Expected unverifiable unknown target parameter mismatch, got: ${JSON.stringify(unknownTargetKeyMismatch)}`,
    );

    const unverifiableControlLabel = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        condition_column: "condition",
        value_column: "value",
        active_label: "drugB",
        baseline_label: "placebo",
        control_label: "sham",
      },
      switchTreatment.check,
      {
        treatment: "drugB",
        control: "placebo",
      },
    );
    assert.ok(
      unverifiableControlLabel.some((m) => m.includes("control_label")),
      `Expected unverifiable control_label mismatch, got: ${JSON.stringify(unverifiableControlLabel)}`,
    );

    // SF Stress tests: cutoff-sweep with separately specified baseline_cutoff=10 and cutoffs=[8, 12] (omitting 10)
    // MUST pass validation against target cutoff=10 (both with design and without design)!
    const thresholdTargetWithDesign: Check = {
      ...switchTreatment.check,
      design: {
        input_csv: "trial.csv",
        value_column: "value",
        comparison: {
          kind: "threshold",
          threshold_column: "value",
          cutoff: 10,
          cutoff_param: "cutoff",
        },
        low_operator: "lt",
      },
    };
    const separateBaselineWithDesign = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        threshold_column: "value",
        value_column: "value",
        baseline_cutoff: 10,
        cutoffs: [8, 12],
        low_operator: "lt",
      },
      thresholdTargetWithDesign,
      { cutoff: 10 },
      { isCutoffSweep: true },
    );
    assert.deepEqual(
      separateBaselineWithDesign,
      [],
      `Expected separate baseline_cutoff=10 + cutoffs=[8, 12] to pass with design, got: ${JSON.stringify(separateBaselineWithDesign)}`,
    );

    const separateBaselineWithoutDesign = findTargetDesignMismatches(
      {
        input_csv: "trial.csv",
        threshold_column: "value",
        value_column: "value",
        baseline_cutoff: 10,
        cutoffs: [8, 12],
        low_operator: "lt",
      },
      { ...thresholdTargetWithDesign, design: undefined },
      { cutoff: 10 },
      { isCutoffSweep: true },
    );
    assert.deepEqual(
      separateBaselineWithoutDesign,
      [],
      `Expected separate baseline_cutoff=10 + cutoffs=[8, 12] to pass without design, got: ${JSON.stringify(separateBaselineWithoutDesign)}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R4: design-first mismatch checks (MF #4), cleared unit_column / omitted estimand (MF #5), custom Quick Confound grouping (MF #6), and builtInBreakItKind-gated negative-control rename", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-r4-runner-"));
  try {
    const projectDir = path.join(root, "proj");
    await createProjectFolder(projectDir, {
      id: "proj-r4",
      title: "Duo R4 Runner Fixes",
      question: "Does treatment A increase score over B?",
    });

    // 4-participant paired dataset (A=10, B=0 -> paired min p = 2 / 2^4 = 0.125 > 0.05; unpaired min p ~ 0.0286 <= 0.05).
    const pairedCsv = [
      "patient_id,site,batch,arm,score",
      "P1,SiteA,B1,B,0.0",
      "P1,SiteA,B1,A,10.0",
      "P2,SiteA,B2,B,0.0",
      "P2,SiteA,B2,A,10.0",
      "P3,SiteB,B1,B,0.0",
      "P3,SiteB,B1,A,10.0",
      "P4,SiteB,B2,B,0.0",
      "P4,SiteB,B2,A,10.0",
      "",
    ].join("\n");
    const pairedPath = path.join(projectDir, "sources", "paired.csv");
    await writeFile(pairedPath, pairedCsv, "utf8");
    const pairedHash = await sha256File(pairedPath);

    const pairedPrimaryScript = `import argparse, csv, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
gcol = params["group_column"]
va, vb = [], []
with (Path("sources") / "paired.csv").open("r", encoding="utf-8") as fh:
    for row in csv.DictReader(fh):
        if row[gcol] == "A":
            va.append(float(row["score"]))
        elif row[gcol] == "B":
            vb.append(float(row["score"]))
diff = round((sum(va) / len(va)) - (sum(vb) / len(vb)), 4)
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports" if diff > 0 else "contradicts",
    "summary": f"Paired diff={diff}",
    "metrics": {"diff": diff},
}) + "\\n", encoding="utf-8")
`;
    const customAgentCtrlScript = `import argparse, json
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument("--params", required=True)
p.add_argument("--out", required=True)
a = p.parse_args()
params = json.loads(Path(a.params).read_text(encoding="utf-8"))
val = float(params["max_control_abs"])
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
(out / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"Custom agent control max_control_abs={val}",
    "metrics": {"max_control_abs": val},
    "details": {"break_it_kind": "negative-control"},
}) + "\\n", encoding="utf-8")
`;

    const now = "2026-12-29T12:00:00.000Z";
    const primaryDir = path.join(projectDir, "checks", "chk-r4-paired");
    const permDir = path.join(projectDir, "checks", "breakit-label-permutation-r4");
    const customCtrlDir = path.join(projectDir, "checks", "breakit-negative-control-custom");
    await Promise.all([
      mkdir(primaryDir, { recursive: true }),
      mkdir(permDir, { recursive: true }),
      mkdir(customCtrlDir, { recursive: true }),
    ]);

    await writeFile(path.join(primaryDir, "script.py"), pairedPrimaryScript, "utf8");
    // Notice colliding free-form key `group_column: "arm"` in params.json while design.group_columns = ["site"]!
    await writeFile(
      path.join(primaryDir, "params.json"),
      `${JSON.stringify({ group_column: "arm", value_column: "score", alpha: 0.05 }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(path.join(permDir, "script.py"), createLabelPermutationScript(), "utf8");
    await writeFile(
      path.join(permDir, "params.json"),
      `${JSON.stringify(
        {
          input_csv: "sources/paired.csv",
          condition_column: "arm",
          value_column: "score",
          group_a: "A",
          group_b: "B",
          unit_column: "patient_id",
          n_permutations: 200,
          alpha: 0.05,
          seed: 42,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(path.join(customCtrlDir, "script.py"), customAgentCtrlScript, "utf8");
    await writeFile(
      path.join(customCtrlDir, "params.json"),
      `${JSON.stringify({ max_control_abs: 0.25 }, null, 2)}\n`,
      "utf8",
    );

    const baseProject = await readProject(projectDir);
    const pairedPrimary: Check = {
      id: "chk-r4-paired",
      kind: "data",
      title: "Paired primary check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending.",
      declaredInputs: ["paired.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/chk-r4-paired/script.py",
      paramsPath: "checks/chk-r4-paired/params.json",
      outDir: "checks/chk-r4-paired/out",
      design: {
        input_csv: "paired.csv",
        value_column: "score",
        comparison: { kind: "two-group", condition_column: "arm", group_a: "A", group_b: "B" },
        unit_column: "patient_id",
        group_columns: ["site"],
      },
      dataUnit: {
        unitColumn: "patient_id",
        unitIds: ["P1", "P2", "P3", "P4"],
        inputHashes: [pairedHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const pairedPerm: Check = {
      id: "breakit-label-permutation-r4",
      kind: "data",
      title: "Paired label permutation",
      role: "break-it",
      verdict: "inconclusive",
      summary: "Pending.",
      targetCheckId: pairedPrimary.id,
      builtInBreakItKind: "label-permutation",
      declaredInputs: ["paired.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/breakit-label-permutation-r4/script.py",
      paramsPath: "checks/breakit-label-permutation-r4/params.json",
      outDir: "checks/breakit-label-permutation-r4/out",
      dataUnit: {
        unitColumn: "patient_id",
        unitIds: ["P1", "P2", "P3", "P4"],
        inputHashes: [pairedHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    const customAgentCtrl: Check = {
      id: "breakit-negative-control-custom",
      kind: "data",
      title: "Custom agent control reporting break_it_kind",
      role: "control",
      verdict: "inconclusive",
      summary: "Pending.",
      supersedesMeta: { claimId: "clm-r4", role: "control", kind: "negative-control" },
      declaredInputs: ["paired.csv"],
      evidenceSourceKind: "measured",
      scriptPath: "checks/breakit-negative-control-custom/script.py",
      paramsPath: "checks/breakit-negative-control-custom/params.json",
      outDir: "checks/breakit-negative-control-custom/out",
      dataUnit: {
        unitColumn: "patient_id",
        unitIds: ["P1", "P2", "P3", "P4"],
        inputHashes: [pairedHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    await writeProject(projectDir, {
      ...baseProject,
      checks: {
        [pairedPrimary.id]: pairedPrimary,
        [pairedPerm.id]: pairedPerm,
        [customAgentCtrl.id]: customAgentCtrl,
      },
      claims: [
        {
          id: "clm-r4",
          text: "A increases score over B by {{chk-r4-paired:diff:.2f}}.",
          evidence: [
            { checkId: pairedPrimary.id, role: "primary" },
            { checkId: pairedPerm.id, role: "break-it" },
            { checkId: customAgentCtrl.id, role: "control" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    });

    const priRun = await runDataCheck(projectDir, pairedPrimary.id);
    assert.equal(priRun.check.verdict, "supports");
    const priHash = computeTargetCheckRunHash(priRun.check);
    assert.ok(priHash);

    // MF #4: Structured design takes precedence over colliding free-form targetParamsOnDisk.group_column = "arm"!
    const targetParams = { group_column: "arm", value_column: "score", alpha: 0.05 };
    const logoMatches = findTargetDesignMismatches(
      {
        input_csv: "paired.csv",
        group_column: "site",
        condition_column: "arm",
        value_column: "score",
        group_a: "A",
        group_b: "B",
      },
      priRun.check,
      targetParams,
    );
    assert.deepEqual(logoMatches, [], `MF #4: planned LOGO on "site" must not collide with targetParams.group_column="arm": ${JSON.stringify(logoMatches)}`);

    const subRevMatches = findTargetDesignMismatches(
      {
        input_csv: "paired.csv",
        stratum_column: "site",
        condition_column: "arm",
        value_column: "score",
        group_a: "A",
        group_b: "B",
      },
      priRun.check,
      targetParams,
    );
    assert.deepEqual(subRevMatches, [], `MF #4: planned subgroup-reversal on "site" must be accepted: ${JSON.stringify(subRevMatches)}`);

    // MF #6: Quick Confound testing custom grouping column "batch" (not in design.group_columns: ["site"]) is accepted!
    const quickConfoundBatch = findTargetDesignMismatches(
      {
        input_csv: "paired.csv",
        stratum_column: "batch",
        condition_column: "arm",
        value_column: "score",
        group_a: "A",
        group_b: "B",
      },
      priRun.check,
      targetParams,
    );
    assert.deepEqual(quickConfoundBatch, [], `MF #6: custom Quick Confound grouping column "batch" must be accepted: ${JSON.stringify(quickConfoundBatch)}`);

    const logoBatch = findTargetDesignMismatches(
      {
        input_csv: "paired.csv",
        group_column: "batch",
        condition_column: "arm",
        value_column: "score",
        group_a: "A",
        group_b: "B",
      },
      priRun.check,
      targetParams,
    );
    assert.deepEqual(logoBatch, [], `MF #6: custom LOGO grouping column "batch" must be accepted: ${JSON.stringify(logoBatch)}`);

    // MF #5: Baseline paired permutation runs honestly (4 participants -> min paired p = 0.125 -> inconclusive).
    const permRun0 = await runDataCheck(projectDir, pairedPerm.id);
    assert.equal(permRun0.check.verdict, "inconclusive");
    assert.equal(permRun0.check.targetCheckRunHash, priHash);

    // Patching unit_column: "" over required paired design.unit_column MUST keep check stale (never "supports" / current)!
    const clearedUnitRerun = await updateCheckParamsAndRerun(projectDir, pairedPerm.id, { unit_column: "" });
    assert.equal(
      clearedUnitRerun.check.verdict,
      "stale",
      `MF #5: clearing unit_column on paired permutation must stay stale, got ${clearedUnitRerun.check.verdict}: ${clearedUnitRerun.check.summary}`,
    );
    assert.match(clearedUnitRerun.check.summary, /unit_column.*patient_id/i);
    assert.equal(clearedUnitRerun.after.checkFreshness[pairedPerm.id]?.isStale, true);

    // Omitting unit_column altogether on a repeated-unit paired target is also caught!
    const omittedUnitMismatches = findTargetDesignMismatches(
      {
        input_csv: "paired.csv",
        condition_column: "arm",
        value_column: "score",
        group_a: "A",
        group_b: "B",
        n_permutations: 200,
      },
      priRun.check,
      targetParams,
    );
    assert.ok(
      omittedUnitMismatches.some((m) => m.includes("unit_column") && m.includes("patient_id")),
      `MF #5: omitting unit_column on paired target must report mismatch, got: ${JSON.stringify(omittedUnitMismatches)}`,
    );

    // MF #5: Omitting or changing estimand on adjusted / equivalence / non-parametric target must report mismatch!
    for (const reqEstimand of ["adjusted", "equivalence", "non-parametric"] as const) {
      const targetWithEstimand: Check = {
        ...priRun.check,
        design: { ...priRun.check.design!, estimand: reqEstimand },
      };
      const omittedEst = findTargetDesignMismatches(
        {
          input_csv: "paired.csv",
          condition_column: "arm",
          value_column: "score",
          group_a: "A",
          group_b: "B",
          unit_column: "patient_id",
          n_permutations: 200,
        },
        targetWithEstimand,
        targetParams,
      );
      assert.ok(
        omittedEst.some((m) => m.includes("estimand") && m.includes(reqEstimand)),
        `MF #5: omitting estimand for ${reqEstimand} target must report mismatch, got: ${JSON.stringify(omittedEst)}`,
      );
      const changedEst = findTargetDesignMismatches(
        {
          input_csv: "paired.csv",
          condition_column: "arm",
          value_column: "score",
          group_a: "A",
          group_b: "B",
          unit_column: "patient_id",
          estimand: "mean-difference",
          n_permutations: 200,
        },
        targetWithEstimand,
        targetParams,
      );
      assert.ok(
        changedEst.some((m) => m.includes("estimand") && m.includes(reqEstimand)),
        `MF #5: changing estimand for ${reqEstimand} target must report mismatch, got: ${JSON.stringify(changedEst)}`,
      );
    }

    // SF Negative-control rename: custom agent script reporting details.break_it_kind & supersedesMeta.kind MUST NOT rename max_control_abs!
    const customRun0 = await runDataCheck(projectDir, customAgentCtrl.id);
    assert.equal(customRun0.check.verdict, "supports");
    const customPatch = await updateCheckParamsAndRerun(projectDir, customAgentCtrl.id, { max_control_abs: 0.4 });
    assert.equal(customPatch.check.verdict, "supports");
    const customParamsOnDisk = JSON.parse(
      await readFile(path.join(customCtrlDir, "params.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(customParamsOnDisk.max_control_abs, 0.4, "Custom agent script max_control_abs must NOT be renamed");
    assert.equal(Object.hasOwn(customParamsOnDisk, "max_control_abs_effect"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
