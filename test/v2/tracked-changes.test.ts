import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { createProjectFolder, readProject, writeProject } from "../../src/v2/store.ts";
import {
  acceptChangeForFullAuto,
  applyDirectRunPolicy,
  isFullAutoAcceptable,
  proposeChange,
} from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, DraftProject } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

function makeDataCheck(id: string, overrides: Partial<Check> = {}): Check {
  return {
    id,
    kind: "data",
    title: `Check ${id}`,
    role: "primary",
    verdict: "supports",
    summary: "Measured effect.",
    dataUnit: {
      unitIds: ["S1", "S2"],
      inputHashes: ["a".repeat(64)],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    },
    declaredInputs: ["assay.csv"],
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: "s".repeat(64),
      paramsHash: "p".repeat(64),
      resultHash: "r".repeat(64),
      inputHashes: { "assay.csv": "a".repeat(64) },
      exitCode: 0,
      durationMs: 12,
      ranAt: "2026-12-20T00:00:00Z",
    },
    result: {
      verdict: "supports",
      summary: "Measured effect.",
      metrics: { wt_rise_pct: 20.5, n_samples: 12 },
    },
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeProject(claims: Claim[], checks: Check[]): DraftProject {
  return {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "proj-tracked-changes",
    title: "Tracked Changes Regression",
    question: "Does Compound X raise growth?",
    scopeNotes: "",
    requireBreakItForReplication: false,
    claims,
    checks: Object.fromEntries(checks.map((c) => [c.id, c])),
    trackedChanges: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
}

test("isFullAutoAcceptable blocks agent reword-claim that drops active live value refs, while allowing preserved/failed/unlinked refs", () => {
  const chkSup = makeDataCheck("chk-sup", { verdict: "supports" });
  const chkFailed = makeDataCheck("chk-fail", { verdict: "failed", result: undefined });

  const activeBoundClaim: Claim = {
    id: "clm-bound",
    text: "Compound X increases growth by {{chk-sup:wt_rise_pct:.1f}}% across {{chk-sup:n_samples:d}} replicates.",
    evidence: [{ checkId: "chk-sup", role: "primary" }],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };

  const failedRefClaim: Claim = {
    id: "clm-failed-ref",
    text: "Growth changed by {{chk-fail:wt_rise_pct:.1f}}%.",
    evidence: [{ checkId: "chk-fail", role: "primary" }],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };

  const unlinkedRefClaim: Claim = {
    id: "clm-unlinked-ref",
    text: "Growth changed by {{chk-sup:wt_rise_pct:.1f}}%.",
    evidence: [],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };

  let proj = makeProject([activeBoundClaim, failedRefClaim, unlinkedRefClaim], [chkSup, chkFailed]);

  // 1. Dropping one or all live value refs from an active linked non-failed check -> BLOCKED for Full-Auto!
  proj = proposeChange(
    proj,
    {
      id: "chg-drop-all",
      kind: "reword-claim",
      claimId: "clm-bound",
      proposedText: "Compound X increases growth by 20.5% across 12 replicates.",
      reason: "Replace live value refs with hardcoded text",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-drop-one",
      kind: "reword-claim",
      claimId: "clm-bound",
      proposedText: "Compound X increases growth by {{chk-sup:wt_rise_pct:.1f}}%.",
      reason: "Drop second live value ref",
    },
    "agent",
  );

  // 2. Keeping all live value refs (even with adjusted precision/wording) -> ALLOWED for Full-Auto!
  proj = proposeChange(
    proj,
    {
      id: "chg-keep-refs",
      kind: "reword-claim",
      claimId: "clm-bound",
      proposedText: "Compound X raises growth by {{chk-sup:wt_rise_pct:.2f}}% (n={{chk-sup:n_samples:d}}).",
      reason: "Tighten phrasing while preserving bound values",
    },
    "agent",
  );

  // 3. Dropping a ref whose check is failed or no longer linked -> ALLOWED for Full-Auto!
  proj = proposeChange(
    proj,
    {
      id: "chg-drop-failed",
      kind: "reword-claim",
      claimId: "clm-failed-ref",
      proposedText: "Growth response remains to be re-measured.",
      reason: "Remove reference to failed check",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-drop-unlinked",
      kind: "reword-claim",
      claimId: "clm-unlinked-ref",
      proposedText: "Growth response hypothesis.",
      reason: "Remove reference to unlinked check",
    },
    "agent",
  );

  const evaluated = evaluateProject(proj);
  const byId = (id: string) => proj.trackedChanges.find((c) => c.id === id)!;

  assert.equal(isFullAutoAcceptable(byId("chg-drop-all"), evaluated), false);
  assert.equal(isFullAutoAcceptable(byId("chg-drop-one"), evaluated), false);
  assert.throws(() => acceptChangeForFullAuto(proj, "chg-drop-all", evaluated), /Full-Auto policy forbids/);

  assert.equal(isFullAutoAcceptable(byId("chg-keep-refs"), evaluated), true);
  assert.equal(isFullAutoAcceptable(byId("chg-drop-failed"), evaluated), true);
  assert.equal(isFullAutoAcceptable(byId("chg-drop-unlinked"), evaluated), true);

  const accepted = acceptChangeForFullAuto(proj, "chg-keep-refs", evaluated, "2026-12-20T01:00:00Z");
  assert.equal(
    accepted.claims.find((c) => c.id === "clm-bound")?.text,
    "Compound X raises growth by {{chk-sup:wt_rise_pct:.2f}}% (n={{chk-sup:n_samples:d}}).",
  );
});

test("v1.4.3 Council R2 (Astra M2): consecutive rewrites in applyDirectRunPolicy cannot drop a live ref introduced by the first rewrite", () => {
  const now = "2026-12-20T00:00:00Z";
  const supportingCheck = makeDataCheck("chk-sup");
  let proj: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "proj-consecutive-reword",
    title: "Consecutive Reword Policy",
    question: "Does Compound X raise growth?",
    checks: { "chk-sup": supportingCheck },
    claims: [
      {
        id: "clm-seq",
        text: "Compound X may raise growth.",
        evidence: [{ checkId: "chk-sup", role: "primary" }],
        reviewState: "unreviewed",
        authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
        createdAt: now,
        updatedAt: now,
      },
    ],
    trackedChanges: [],
    scopeNotes: "",
    requireBreakItForReplication: false,
    createdAt: now,
    updatedAt: now,
  };

  // First rewrite introduces a live value reference; second rewrite hardcodes it and drops the ref.
  proj = proposeChange(
    proj,
    {
      id: "chg-intro-ref",
      kind: "reword-claim",
      claimId: "clm-seq",
      proposedText: "Compound X increases growth by {{chk-sup:wt_rise_pct:.1f}}%.",
      reason: "Bind measured growth metric",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-drop-intro-ref",
      kind: "reword-claim",
      claimId: "clm-seq",
      proposedText: "Compound X increases growth by 18.4%.",
      reason: "Replace live ref with hardcoded number",
    },
    "agent",
  );

  const evaluated = evaluateProject(proj);
  const applied = applyDirectRunPolicy(proj, evaluated);
  assert.deepEqual(applied.acceptedChangeIds, ["chg-intro-ref"]);
  assert.deepEqual(applied.rejectedPolicyIds, ["chg-drop-intro-ref"]);
  assert.equal(
    applied.project.claims.find((c) => c.id === "clm-seq")?.text,
    "Compound X increases growth by {{chk-sup:wt_rise_pct:.1f}}%.",
  );
});

test("v1.4.3 Council R3 (Astra M6 / Opus Medium / Fable Low 3): live ref to a corrupt check placeholder cannot be dropped automatically", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-tc-corrupt-ref-"));
  try {
    await createProjectFolder(dir, {
      id: "proj-corrupt-ref-guard",
      title: "Corrupt Ref Guard",
      question: "Does X raise Y?",
    });
    const now = "2026-12-20T00:00:00Z";
    const corruptDir = path.join(dir, "checks", "chk-corrupt-ref");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(path.join(corruptDir, "check.json"), "{corrupt-json", "utf8");

    const loaded = await readProject(dir);
    let proj: DraftProject = {
      ...loaded,
      claims: [
        {
          id: "clm-corrupt-ref",
          text: "Value {{chk-corrupt-ref:delta}} rises.",
          evidence: [{ checkId: "chk-corrupt-ref", role: "primary" }],
          reviewState: "unreviewed",
          authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
    };
    proj = proposeChange(
      proj,
      {
        id: "chg-drop-corrupt-ref",
        kind: "reword-claim",
        claimId: "clm-corrupt-ref",
        proposedText: "Value rises by 5 percent.",
        reason: "Replace metric ref with literal",
      },
      "agent",
    );
    await writeProject(dir, proj);

    const reloaded = await readProject(dir);
    const evaluated = evaluateProject(reloaded);
    const applied = applyDirectRunPolicy(reloaded, evaluated);
    assert.deepEqual(applied.acceptedChangeIds, []);
    assert.deepEqual(applied.rejectedPolicyIds, ["chg-drop-corrupt-ref"]);
    assert.equal(
      applied.project.claims.find((c) => c.id === "clm-corrupt-ref")?.text,
      "Value {{chk-corrupt-ref:delta}} rises.",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
