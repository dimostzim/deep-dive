import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { createProjectFolder, readProject, writeProject } from "../../src/v2/store.ts";
import {
  acceptChange,
  acceptChangeForFullAuto,
  appendAgentCheck,
  applyDirectRunPolicy,
  isFullAutoAcceptable,
  isRecoveryChangeForClaim,
  isSubstantiveClaimTextChange,
  proposeChange,
  rejectChange,
  restoreDismissedClaim,
  TrackedChangeConflictError,
} from "../../src/v2/tracked-changes.ts";
import { computeClaimWordingBasis } from "../../src/v2/draft-renderer.ts";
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

  // 2. Keeping all live value refs while substantively rewriting text on an evidence-backed claim
  //    is BLOCKED for Full-Auto (queued for scientist review); metadata-only reword (same trimmed text)
  //    IS allowed for Full-Auto!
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
  proj = proposeChange(
    proj,
    {
      id: "chg-meta-only",
      kind: "reword-claim",
      claimId: "clm-bound",
      proposedText: activeBoundClaim.text,
      proposedNeedsData: "",
      reason: "Clear needsData without altering claim wording",
    },
    "agent",
  );

  // 3. Substantive rewrite on a claim with failed linked evidence is still blocked for Full-Auto,
  //    whereas an evidence-free hypothesis dropping an unlinked ref is allowed.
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

  assert.equal(isFullAutoAcceptable(byId("chg-keep-refs"), evaluated), false);
  assert.equal(isFullAutoAcceptable(byId("chg-drop-failed"), evaluated), false);
  assert.equal(isFullAutoAcceptable(byId("chg-meta-only"), evaluated), true);
  assert.equal(isFullAutoAcceptable(byId("chg-drop-unlinked"), evaluated), true);

  const accepted = acceptChangeForFullAuto(proj, "chg-meta-only", evaluated, "2026-12-20T01:00:00Z");
  assert.equal(accepted.claims.find((c) => c.id === "clm-bound")?.text, activeBoundClaim.text);
  assert.equal(accepted.claims.find((c) => c.id === "clm-bound")?.textEditedAfterEvidenceAt, undefined);
});

test("v1.4.3 Council R2 (Astra M2): substantive rewrites on evidence-backed claims stay pending in applyDirectRunPolicy; evidence-free consecutive rewrites preserve live refs", () => {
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

  // On an evidence-backed claim, valid substantive text rewrites stay PENDING for explicit scientist review
  // (never auto-accepted and never auto-rejected), and a valid pending change with proposedNeedsData: ""
  // immediately clears resolved needsData rather than leaving it stuck.
  proj = {
    ...proj,
    claims: proj.claims.map((c) => (c.id === "clm-seq" ? { ...c, needsData: "Missing treated cohort readout" } : c)),
  };
  proj = proposeChange(
    proj,
    {
      id: "chg-intro-ref",
      kind: "reword-claim",
      claimId: "clm-seq",
      proposedText: "Compound X increases growth by {{chk-sup:wt_rise_pct:.1f}}%.",
      proposedNeedsData: "",
      reason: "Bind measured growth metric and clear resolved data gap",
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
      reason: "Replace wording with plain prose",
    },
    "agent",
  );

  const evaluated = evaluateProject(proj);
  const applied = applyDirectRunPolicy(proj, evaluated);
  assert.deepEqual(applied.acceptedChangeIds, []);
  assert.deepEqual(applied.rejectedPolicyIds, []);
  assert.deepEqual(applied.keptPendingForReviewIds, ["chg-intro-ref", "chg-drop-intro-ref"]);
  assert.equal(applied.project.trackedChanges.find((c) => c.id === "chg-intro-ref")?.status, "pending");
  assert.equal(applied.project.trackedChanges.find((c) => c.id === "chg-drop-intro-ref")?.status, "pending");
  assert.equal(applied.project.claims.find((c) => c.id === "clm-seq")?.text, "Compound X may raise growth.");
  assert.equal(
    applied.project.claims.find((c) => c.id === "clm-seq")?.needsData,
    "Missing treated cohort readout",
    "Pending rewording must NOT clear claim.needsData until explicitly accepted",
  );

  // Rejecting the pending rewording leaves claim.needsData untouched; accepting it clears claim.needsData.
  const rejectedReword = rejectChange(applied.project, "chg-intro-ref", "scientist");
  assert.equal(
    rejectedReword.claims.find((c) => c.id === "clm-seq")?.needsData,
    "Missing treated cohort readout",
    "Rejecting pending rewording must keep claim.needsData intact",
  );
  const acceptedReword = acceptChange(applied.project, "chg-intro-ref", "scientist");
  assert.equal(
    acceptedReword.claims.find((c) => c.id === "clm-seq")?.needsData,
    undefined,
    "Accepting pending rewording with proposedNeedsData: '' must clear claim.needsData",
  );

  // Dropping an existing live value ref on an evidence-backed claim is still rejected by policy.
  let boundProj: DraftProject = {
    ...proj,
    claims: proj.claims.map((c) =>
      c.id === "clm-seq" ? { ...c, text: "Compound X increases growth by {{chk-sup:wt_rise_pct:.1f}}%." } : c,
    ),
    trackedChanges: [],
  };
  boundProj = proposeChange(
    boundProj,
    {
      id: "chg-drops-live-ref",
      kind: "reword-claim",
      claimId: "clm-seq",
      proposedText: "Compound X increases growth by 18.4%.",
      reason: "Drop live value ref",
    },
    "agent",
  );
  const boundApplied = applyDirectRunPolicy(boundProj, evaluateProject(boundProj));
  assert.deepEqual(boundApplied.rejectedPolicyIds, ["chg-drops-live-ref"]);
  assert.equal(boundApplied.project.trackedChanges.find((c) => c.id === "chg-drops-live-ref")?.status, "rejected");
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

test("T4: accepted substantive reword sets textEditedAfterEvidenceAt & clears wordingConfirmedBasis; whitespace-only preserves them; appendAgentCheck strips refutesClaimOnFailure", () => {
  const chk = makeDataCheck("chk-ev");
  const baseClaim: Claim = {
    id: "clm-ev",
    text: "Compound X raised growth by +5.0% (p < 0.01).",
    evidence: [{ checkId: "chk-ev", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  let proj = makeProject([baseClaim], [chk]);
  const initialBasis = computeClaimWordingBasis(baseClaim, proj.checks);
  proj = {
    ...proj,
    claims: [{ ...baseClaim, wordingConfirmedBasis: initialBasis }],
  };

  assert.equal(isSubstantiveClaimTextChange("A +5.0%", "  A +5.0%  "), false);
  assert.equal(isSubstantiveClaimTextChange("A +5.0%", "A -5.0%"), true);
  assert.equal(isSubstantiveClaimTextChange("p < 0.01", "p > 0.01"), true);

  // Whitespace-only / metadata-only reword preserves wordingConfirmedBasis and does NOT set textEditedAfterEvidenceAt.
  proj = proposeChange(
    proj,
    {
      id: "chg-ws",
      kind: "reword-claim",
      claimId: "clm-ev",
      proposedText: `  ${baseClaim.text}  `,
      proposedNeedsData: "",
      reason: "Clear needsData without altering wording",
    },
    "scientist",
  );
  const afterWs = acceptChange(proj, "chg-ws", "scientist", "2026-12-20T01:00:00Z");
  const clmAfterWs = afterWs.claims.find((c) => c.id === "clm-ev")!;
  assert.equal(clmAfterWs.wordingConfirmedBasis, initialBasis);
  assert.equal(clmAfterWs.textEditedAfterEvidenceAt, undefined);

  // Substantive reword (single sign flip + -> -) sets textEditedAfterEvidenceAt and clears wordingConfirmedBasis.
  const withSubst = proposeChange(
    afterWs,
    {
      id: "chg-sign-flip",
      kind: "reword-claim",
      claimId: "clm-ev",
      proposedText: "Compound X raised growth by -5.0% (p < 0.01).",
      reason: "Sign edit",
    },
    "scientist",
  );
  const afterSubst = acceptChange(withSubst, "chg-sign-flip", "scientist", "2026-12-20T02:00:00Z");
  const clmAfterSubst = afterSubst.claims.find((c) => c.id === "clm-ev")!;
  assert.equal(clmAfterSubst.textEditedAfterEvidenceAt, "2026-12-20T02:00:00Z");
  assert.equal(clmAfterSubst.wordingConfirmedBasis, undefined);

  // appendAgentCheck always stamps actor="agent" and strips refutesClaimOnFailure: true (scientist-only privilege).
  const agentChk: Check = {
    ...makeDataCheck("chk-agent-bi"),
    role: "break-it",
    refutesClaimOnFailure: true,
    authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
  };
  const falseFlagChk: Check = {
    ...makeDataCheck("chk-agent-bi-false"),
    role: "break-it",
    refutesClaimOnFailure: false,
    authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
  };
  let withChecks = appendAgentCheck(afterSubst, agentChk, [{ claimId: "clm-ev", role: "break-it" }]);
  withChecks = appendAgentCheck(withChecks, falseFlagChk, [{ claimId: "clm-ev", role: "break-it" }]);
  assert.equal(withChecks.checks["chk-agent-bi"]?.refutesClaimOnFailure, undefined);
  assert.equal(withChecks.checks["chk-agent-bi-false"]?.refutesClaimOnFailure, false);
});

test("T4: restoreDismissedClaim restores ONLY dismissed claims, preserves refinedFromCheckIds, never resurrects rejected changes, cleans dismissal Focus notes, marks Answer stale, and reports removed sources", () => {
  const now = "2026-12-20T00:00:00Z";
  const dismissedAt = "2026-12-20T03:00:00Z";
  const chkWithRemovedSource: Check = {
    ...makeDataCheck("chk-removed-src"),
    declaredInputs: ["deleted-cohort.csv"],
    sourceRemovedFiles: ["deleted-cohort.csv"],
  };
  const chkActive: Check = makeDataCheck("chk-ok");
  const dismissedClaim: Claim = {
    id: "clm-dismissed",
    text: "Dismissed finding.",
    questionIds: ["q-1"],
    evidence: [
      { checkId: "chk-removed-src", role: "primary" },
      { checkId: "chk-ok", role: "replication" },
    ],
    refinedFromCheckIds: ["chk-ancestor-1"],
    retiredAt: dismissedAt,
    retiredKind: "dismissed",
    retiredReason: "Out of current scope",
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: dismissedAt,
  };
  const childClaim: Claim = {
    id: "clm-descendant",
    text: "Refined descendant.",
    questionIds: ["q-1"],
    evidence: [],
    refinedFromCheckIds: ["chk-ancestor-1", "chk-removed-src"],
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: now,
  };
  const contradictedClaim: Claim = {
    id: "clm-contra",
    text: "Contradicted claim.",
    questionIds: ["q-1"],
    evidence: [],
    retiredAt: dismissedAt,
    retiredKind: "contradicted",
    retiredReason: "Refuted",
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: dismissedAt,
  };
  const sourceRemovedClaim: Claim = {
    id: "clm-src-rm",
    text: "Source-removed claim.",
    questionIds: ["q-1"],
    evidence: [],
    retiredAt: dismissedAt,
    retiredKind: "source-removed",
    retiredReason: "Source file deleted",
    authoredBy: { actor: "scientist" },
    createdAt: now,
    updatedAt: dismissedAt,
  };

  const proj: DraftProject = {
    ...makeProject([dismissedClaim, childClaim, contradictedClaim, sourceRemovedClaim], [chkWithRemovedSource, chkActive]),
    answerSummary: "Existing answer on Q1.",
    questions: [
      {
        id: "q-1",
        text: "Does Compound X increase growth?",
        answerSummary: "Existing answer on Q1.",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "q-2",
        text: "Unrelated question?",
        answerSummary: "Unrelated answer on Q2.",
        createdAt: now,
        updatedAt: now,
      },
    ],
    guidance: [
      {
        id: "g-dismiss-note",
        text: "Dismissed finding: Out of current scope",
        claimId: "clm-dismissed",
        createdAt: dismissedAt,
      },
      {
        id: "g-keep-project",
        text: "Keep focus on primary endpoint",
        createdAt: now,
      },
    ],
    trackedChanges: [
      {
        id: "chg-rejected-earlier",
        kind: "reword-claim",
        claimId: "clm-dismissed",
        proposedText: "Old rejected rewrite.",
        reason: "Earlier rewrite",
        authoredBy: { actor: "agent" },
        createdAt: now,
        status: "rejected",
        resolvedAt: now,
        resolvedBy: "scientist",
        resolutionNote: "Do not reword",
      },
    ],
  };

  // Rejects non-dismissed claims with TrackedChangeConflictError.
  assert.throws(() => restoreDismissedClaim(proj, "clm-descendant"), TrackedChangeConflictError);
  assert.throws(() => restoreDismissedClaim(proj, "clm-contra"), TrackedChangeConflictError);
  assert.throws(() => restoreDismissedClaim(proj, "clm-src-rm"), TrackedChangeConflictError);

  const restored = restoreDismissedClaim(proj, "clm-dismissed", "scientist", "2026-12-20T05:00:00Z");
  assert.equal(restored.restoredClaim.retiredAt, undefined);
  assert.equal(restored.restoredClaim.retiredKind, undefined);
  assert.equal(restored.restoredClaim.retiredReason, undefined);
  // Preserves refinedFromCheckIds on both restored claim and descendant.
  assert.deepEqual(restored.restoredClaim.refinedFromCheckIds, ["chk-ancestor-1"]);
  assert.deepEqual(
    restored.project.claims.find((c) => c.id === "clm-descendant")?.refinedFromCheckIds,
    ["chk-ancestor-1", "chk-removed-src"],
  );
  // Never resurrects rejected tracked changes.
  assert.equal(restored.project.trackedChanges[0]?.status, "rejected");
  // Cleans up dismissal-created Focus note, keeps unrelated Focus note.
  assert.deepEqual(restored.removedGuidanceIds, ["g-dismiss-note"]);
  assert.deepEqual(
    restored.project.guidance?.map((g) => g.id),
    ["g-keep-project"],
  );
  // Reports linked checks with removed sources.
  assert.deepEqual(restored.removedSourceCheckIds, ["chk-removed-src"]);
  assert.deepEqual(restored.removedSourceFiles, ["deleted-cohort.csv"]);
  // Marks affected Q1 Answer stale without clearing answerSummary, leaves Q2 untouched.
  const q1 = restored.project.questions?.find((q) => q.id === "q-1");
  const q2 = restored.project.questions?.find((q) => q.id === "q-2");
  assert.equal(q1?.answerSummary, "Existing answer on Q1.");
  assert.equal(q1?.answerStaleReason, "edited");
  assert.equal(q2?.answerStaleReason, undefined);
});

test("R6 MF #1: recovery reword-claim (live-ref migration) and remove-evidence on default unpinned (unreviewed) finding stay pending for scientist acceptance", () => {
  const now = "2026-12-29T00:00:00Z";
  const oldPrimary = makeDataCheck("chk-pri-v1", {
    role: "primary",
    verdict: "supports",
    design: undefined,
  });
  const newPrimary = makeDataCheck("chk-pri-v2", {
    role: "primary",
    verdict: "supports",
    result: {
      verdict: "supports",
      summary: "Replacement primary check.",
      metrics: { wt_rise_pct: 21.2, n_samples: 12 },
    },
  });
  const staleNegCtrl = makeDataCheck("chk-neg-stale", {
    role: "control",
    verdict: "stale",
    targetCheckId: "chk-pri-v1",
    builtInBreakItKind: "negative-control",
  });
  const soleHealthyPrimary = makeDataCheck("chk-sole-healthy", {
    role: "primary",
    verdict: "supports",
  });

  const unpinnedRecoveryClaim: Claim = {
    id: "clm-unpinned-recovery",
    text: "Compound X increases growth by {{chk-pri-v1:wt_rise_pct:.1f}}%.",
    evidence: [
      { checkId: "chk-pri-v1", role: "primary" },
      { checkId: "chk-neg-stale", role: "control" },
      { checkId: "chk-pri-v2", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
    createdAt: now,
    updatedAt: now,
  };
  const unpinnedSoleClaim: Claim = {
    id: "clm-unpinned-sole",
    text: "Sole healthy check finding by {{chk-sole-healthy:wt_rise_pct:.1f}}%.",
    evidence: [{ checkId: "chk-sole-healthy", role: "primary" }],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
    createdAt: now,
    updatedAt: now,
  };

  let proj = makeProject(
    [unpinnedRecoveryClaim, unpinnedSoleClaim],
    [oldPrimary, newPrimary, staleNegCtrl, soleHealthyPrimary],
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-rec-reword",
      kind: "reword-claim",
      claimId: "clm-unpinned-recovery",
      proposedText: "Compound X increases growth by {{chk-pri-v2:wt_rise_pct:.1f}}%.",
      reason: "Update live value ref to replacement primary chk-pri-v2.",
    },
    "agent",
    now,
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-rec-rm-primary",
      kind: "remove-evidence",
      claimId: "clm-unpinned-recovery",
      targetCheckId: "chk-pri-v1",
      reason: "Remove obsolete design-less primary check.",
    },
    "agent",
    now,
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-rec-rm-neg",
      kind: "remove-evidence",
      claimId: "clm-unpinned-recovery",
      targetCheckId: "chk-neg-stale",
      reason: "Remove stale negative control targeting obsolete primary.",
    },
    "agent",
    now,
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-bad-rm-sole",
      kind: "remove-evidence",
      claimId: "clm-unpinned-sole",
      targetCheckId: "chk-sole-healthy",
      reason: "Unilaterally strip sole healthy primary.",
    },
    "agent",
    now,
  );

  const applied = applyDirectRunPolicy(proj, evaluateProject(proj), { nowIso: "2026-12-29T01:00:00Z" });
  assert.deepEqual(applied.acceptedChangeIds, []);
  assert.deepEqual(applied.keptPendingForReviewIds, [
    "chg-rec-reword",
    "chg-rec-rm-primary",
    "chg-rec-rm-neg",
  ]);
  assert.deepEqual(applied.rejectedPolicyIds, ["chg-bad-rm-sole"]);
  assert.equal(applied.project.trackedChanges.find((c) => c.id === "chg-rec-reword")?.status, "pending");
  assert.equal(applied.project.trackedChanges.find((c) => c.id === "chg-rec-rm-primary")?.status, "pending");
  assert.equal(applied.project.trackedChanges.find((c) => c.id === "chg-rec-rm-neg")?.status, "pending");
  assert.equal(applied.project.trackedChanges.find((c) => c.id === "chg-bad-rm-sole")?.status, "rejected");

  // Guard preserved: accepting remove-evidence for chk-pri-v1 BEFORE reword-claim must throw TrackedChangeConflictError!
  assert.throws(
    () => acceptChange(applied.project, "chg-rec-rm-primary", "scientist"),
    TrackedChangeConflictError,
  );

  // Accepting reword-claim first, then remove-evidence for obsolete primary & stale negative control succeeds cleanly!
  let after = acceptChange(applied.project, "chg-rec-reword", "scientist", "2026-12-29T01:01:00Z");
  after = acceptChange(after, "chg-rec-rm-primary", "scientist", "2026-12-29T01:02:00Z");
  after = acceptChange(after, "chg-rec-rm-neg", "scientist", "2026-12-29T01:03:00Z");
  const recovered = after.claims.find((c) => c.id === "clm-unpinned-recovery")!;
  assert.equal(recovered.text, "Compound X increases growth by {{chk-pri-v2:wt_rise_pct:.1f}}%.");
  assert.deepEqual(
    recovered.evidence.map((e) => e.checkId),
    ["chk-pri-v2"],
  );
});

test("R7 MF #1: isRecoveryChangeForClaim allows live-ref migration and recovery removals while rejecting unrelated edits", () => {
  const priOld = makeDataCheck("chk-old-pri", {
    role: "primary",
    verdict: "supports",
    design: undefined,
  });
  const priNew = makeDataCheck("chk-new-pri", {
    role: "primary",
    verdict: "supports",
    design: {
      input_csv: "assay.csv",
      value_column: "value",
      comparison: { kind: "two-group", condition_column: "condition", group_a: "drug", group_b: "placebo" },
    },
  });
  const staleNeg = makeDataCheck("chk-stale-neg", {
    role: "control",
    verdict: "stale",
    targetCheckId: "chk-old-pri",
  });
  const healthyNeg = makeDataCheck("chk-healthy-neg", {
    role: "control",
    verdict: "supports",
    targetCheckId: "chk-new-pri",
  });
  const healthyCtx = makeDataCheck("chk-healthy-ctx", {
    role: "context",
    verdict: "supports",
  });
  const claim: Claim = {
    id: "clm-rec",
    text: "Drug increases growth by {{chk-old-pri:wt_rise_pct:.1f}}%.",
    evidence: [
      { checkId: "chk-old-pri", role: "primary" },
      { checkId: "chk-new-pri", role: "primary" },
      { checkId: "chk-stale-neg", role: "control" },
      { checkId: "chk-healthy-neg", role: "control" },
      { checkId: "chk-healthy-ctx", role: "context" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const solePrimaryClaim: Claim = {
    id: "clm-sole",
    text: "Drug increases growth by {{chk-new-pri:wt_rise_pct:.1f}}%.",
    evidence: [{ checkId: "chk-new-pri", role: "primary" }],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const project: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "proj-r7-recovery-pred",
    title: "R7 Recovery Predicate",
    question: "Does drug increase growth?",
    scopeNotes: "",
    claims: [claim, solePrimaryClaim],
    checks: {
      "chk-old-pri": priOld,
      "chk-new-pri": priNew,
      "chk-stale-neg": staleNeg,
      "chk-healthy-neg": healthyNeg,
      "chk-healthy-ctx": healthyCtx,
    },
    trackedChanges: [],
    requireBreakItForReplication: false,
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  };
  const staleSet = new Set(["chk-stale-neg"]);
  const pendingRem = new Set(["chk-old-pri"]);

  // Allowed recovery proposals:
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-rec", proposedText: "Drug increases growth by {{chk-new-pri:wt_rise_pct:.1f}}%." },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    true,
    "Live-ref migration to linked replacement check must be allowed",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-rec", targetCheckId: "chk-old-pri" },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    true,
    "Removing obsolete primary when healthy replacement is linked must be allowed",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-rec", targetCheckId: "chk-stale-neg" },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    true,
    "Removing stale stress test targeting obsolete primary must be allowed",
  );

  // Rejected unrelated edits:
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-rec", proposedText: "Unrelated prose tweak {{chk-old-pri:wt_rise_pct:.1f}}%." },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    false,
    "Arbitrary rewording without live-ref migration must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-rec", proposedText: "Drug increases growth substantially." },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    false,
    "Dropping live value ref without replacement check ref must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-sole", targetCheckId: "chk-new-pri" },
      solePrimaryClaim,
      project,
      staleSet,
      new Set(),
    ),
    false,
    "Removing sole healthy primary without replacement must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-rec", targetCheckId: "chk-healthy-neg" },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    false,
    "Removing healthy stress test targeting healthy replacement primary must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-rec", targetCheckId: "chk-healthy-ctx" },
      claim,
      project,
      staleSet,
      pendingRem,
    ),
    false,
    "Removing healthy context check in target mode must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim({ kind: "retire-claim", claimId: "clm-rec" }, claim, project, staleSet, pendingRem),
    false,
    "retire-claim in target mode must be rejected",
  );
});

test("R8 MF #3: two pre-existing healthy primaries do NOT justify unrelated rewording or removal without a new replacement check", () => {
  const now = "2026-12-30T00:00:00Z";
  const designA = {
    input_csv: "cohort_a.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const designB = {
    input_csv: "cohort_b.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const chkA = makeDataCheck("chk-a", {
    role: "primary",
    verdict: "supports",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A positive.", metrics: { x: 12.4 } },
  });
  const chkB = makeDataCheck("chk-b", {
    role: "primary",
    verdict: "supports",
    design: designB,
    result: { verdict: "supports", summary: "Cohort B positive.", metrics: { y: 15.8 } },
  });
  const chkANew = makeDataCheck("chk-a-new", {
    role: "primary",
    verdict: "supports",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A replacement.", metrics: { x: 12.9 } },
  });

  const twoPrimaryClaim: Claim = {
    id: "clm-two",
    text: "{{chk-a:x}} vs {{chk-b:y}}",
    evidence: [
      { checkId: "chk-a", role: "primary" },
      { checkId: "chk-b", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  const projectTwo = makeProject([twoPrimaryClaim], [chkA, chkB]);

  // Negative controls with NO new replacement check:
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-two", proposedText: "12 vs {{chk-b:y}}" },
      twoPrimaryClaim,
      projectTwo,
      new Set(),
      new Set(["chk-a"]),
      { replacementCheckIds: new Set() },
    ),
    false,
    "Rewording {{chk-a:x}} to hardcoded 12 while keeping pre-existing chk-b must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-two", proposedText: "Unrelated prose keeping {{chk-b:y}}" },
      twoPrimaryClaim,
      projectTwo,
      new Set(),
      new Set(["chk-a"]),
      { replacementCheckIds: new Set() },
    ),
    false,
    "Unrelated prose retaining only pre-existing chk-b must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-two", targetCheckId: "chk-a" },
      twoPrimaryClaim,
      projectTwo,
      new Set(),
      new Set(["chk-a"]),
      { replacementCheckIds: new Set() },
    ),
    false,
    "Removing healthy chk-a merely because pre-existing sibling chk-b exists must be rejected",
  );

  // applyDirectRunPolicy must also reject both when no new replacement check was added!
  let projNeg = proposeChange(
    projectTwo,
    {
      id: "chg-r8-bad-reword",
      kind: "reword-claim",
      claimId: "clm-two",
      proposedText: "12 vs {{chk-b:y}}",
      reason: "Drop chk-a live ref to hardcoded prose.",
    },
    "agent",
    now,
  );
  projNeg = proposeChange(
    projNeg,
    {
      id: "chg-r8-bad-remove",
      kind: "remove-evidence",
      claimId: "clm-two",
      targetCheckId: "chk-a",
      reason: "Drop healthy chk-a without replacement.",
    },
    "agent",
    now,
  );
  const appliedNeg = applyDirectRunPolicy(projNeg, evaluateProject(projNeg), {
    newlyAddedCheckIds: new Set(),
    nowIso: "2026-12-30T00:01:00Z",
  });
  assert.deepEqual(appliedNeg.keptPendingForReviewIds, []);
  assert.deepEqual(appliedNeg.rejectedPolicyIds, ["chg-r8-bad-reword", "chg-r8-bad-remove"]);

  // Positive control: when chk-a-new IS newly staged/added, migrating chk-a -> chk-a-new and removing chk-a succeeds!
  const claimWithReplacement: Claim = {
    ...twoPrimaryClaim,
    evidence: [
      { checkId: "chk-a", role: "primary" },
      { checkId: "chk-b", role: "primary" },
      { checkId: "chk-a-new", role: "primary" },
    ],
  };
  const projectWithReplacement = makeProject([claimWithReplacement], [chkA, chkB, chkANew]);
  const newIds = new Set(["chk-a-new"]);
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-two", proposedText: "{{chk-a-new:x}} vs {{chk-b:y}}" },
      claimWithReplacement,
      projectWithReplacement,
      new Set(),
      new Set(["chk-a"]),
      { replacementCheckIds: newIds },
    ),
    true,
    "Migrating {{chk-a:x}} -> {{chk-a-new:x}} while preserving {{chk-b:y}} must be allowed",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-two", proposedText: "{{chk-a-new:x}} vs 99" },
      claimWithReplacement,
      projectWithReplacement,
      new Set(),
      new Set(["chk-a"]),
      { replacementCheckIds: newIds },
    ),
    false,
    "Dropping BOTH chk-a and chk-b while introducing only chk-a-new (hardcoding chk-b to 99) must be rejected",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-two", targetCheckId: "chk-a" },
      claimWithReplacement,
      projectWithReplacement,
      new Set(),
      new Set(["chk-a"]),
      { replacementCheckIds: newIds, migratedCheckIds: new Set(["chk-a"]) },
    ),
    true,
    "Removing chk-a when newly staged healthy replacement chk-a-new migrates chk-a must be allowed",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-two", targetCheckId: "chk-b" },
      claimWithReplacement,
      projectWithReplacement,
      new Set(),
      new Set(["chk-b"]),
      { replacementCheckIds: newIds, migratedCheckIds: new Set(["chk-a"]) },
    ),
    false,
    "Replacing chk-a with chk-a-new must NOT unlock removing unrelated healthy sibling primary chk-b",
  );

  let projPos = proposeChange(
    projectWithReplacement,
    {
      id: "chg-r8-good-reword",
      kind: "reword-claim",
      claimId: "clm-two",
      proposedText: "{{chk-a-new:x}} vs {{chk-b:y}}",
      reason: "Migrate chk-a live ref to replacement chk-a-new.",
    },
    "agent",
    now,
  );
  projPos = proposeChange(
    projPos,
    {
      id: "chg-r8-good-remove",
      kind: "remove-evidence",
      claimId: "clm-two",
      targetCheckId: "chk-a",
      reason: "Remove replaced chk-a.",
    },
    "agent",
    now,
  );
  const appliedPos = applyDirectRunPolicy(projPos, evaluateProject(projPos), {
    newlyAddedCheckIds: newIds,
    nowIso: "2026-12-30T00:02:00Z",
  });
  assert.deepEqual(appliedPos.keptPendingForReviewIds, ["chg-r8-good-reword", "chg-r8-good-remove"]);
  assert.deepEqual(appliedPos.rejectedPolicyIds, []);
});

test("R9 SF #1: auxiliary check cannot justify primary live-ref migration, and replacing A never unlocks removing unrelated healthy sibling B", () => {
  const now = "2026-12-30T11:00:00Z";
  const designA = {
    input_csv: "cohort_a.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const designB = {
    input_csv: "cohort_b.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const chkA = makeDataCheck("chk-a", {
    role: "primary",
    verdict: "supports",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A positive.", metrics: { x: 12.4 } },
  });
  const chkAObsolete = makeDataCheck("chk-a-obs", {
    role: "primary",
    verdict: "stale",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A stale.", metrics: { x: 11.0 } },
  });
  const chkB = makeDataCheck("chk-b", {
    role: "primary",
    verdict: "supports",
    design: designB,
    result: { verdict: "supports", summary: "Cohort B positive.", metrics: { y: 15.8 } },
  });
  const chkC = makeDataCheck("chk-c", {
    role: "primary",
    verdict: "supports",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A replacement C.", metrics: { x: 12.9 } },
  });
  const chkCtx = makeDataCheck("chk-ctx", {
    role: "context",
    verdict: "supports",
    result: { verdict: "supports", summary: "Auxiliary background context.", metrics: { z: 42 } },
  });
  const chkBi = makeDataCheck("chk-bi", {
    role: "break-it",
    verdict: "supports",
    targetCheckId: "chk-a",
    result: { verdict: "supports", summary: "Auxiliary stress test.", metrics: { z: 42 } },
  });

  // (a) Auxiliary `context` (or `break-it`) check CANNOT justify live-ref migration of a `primary` check!
  const claimWithAux: Claim = {
    id: "clm-aux-mig",
    text: "{{chk-a:x}} vs {{chk-b:y}}",
    evidence: [
      { checkId: "chk-a", role: "primary" },
      { checkId: "chk-b", role: "primary" },
      { checkId: "chk-ctx", role: "context" },
      { checkId: "chk-bi", role: "break-it" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  const projAux = makeProject([claimWithAux], [chkA, chkB, chkCtx, chkBi]);
  const auxNewIds = new Set(["chk-ctx", "chk-bi"]);

  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-aux-mig", proposedText: "{{chk-ctx:z}} vs {{chk-b:y}}" },
      claimWithAux,
      projAux,
      new Set(),
      new Set(),
      { replacementCheckIds: auxNewIds },
    ),
    false,
    "Auxiliary context check chk-ctx must NEVER justify live-ref migration of primary chk-a",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "reword-claim", claimId: "clm-aux-mig", proposedText: "{{chk-bi:z}} vs {{chk-b:y}}" },
      claimWithAux,
      projAux,
      new Set(),
      new Set(),
      { replacementCheckIds: auxNewIds },
    ),
    false,
    "Auxiliary break-it check chk-bi must NEVER justify live-ref migration of primary chk-a",
  );

  const projAuxPol = proposeChange(
    projAux,
    {
      id: "chg-aux-bad-mig",
      kind: "reword-claim",
      claimId: "clm-aux-mig",
      proposedText: "{{chk-ctx:z}} vs {{chk-b:y}}",
      reason: "Attempt to migrate primary live ref to context check.",
    },
    "agent",
    now,
  );
  const appliedAux = applyDirectRunPolicy(projAuxPol, evaluateProject(projAuxPol), {
    newlyAddedCheckIds: auxNewIds,
    nowIso: "2026-12-30T11:01:00Z",
  });
  assert.deepEqual(appliedAux.keptPendingForReviewIds, []);
  assert.deepEqual(appliedAux.rejectedPolicyIds, ["chg-aux-bad-mig"]);

  // (b) New primary C replacing obsolete/migrated A allows removing A, but NEVER unlocks removing unrelated healthy B!
  const claimObsAAndHealthyB: Claim = {
    id: "clm-obs-a",
    text: "{{chk-a-obs:x}} vs {{chk-b:y}}",
    evidence: [
      { checkId: "chk-a-obs", role: "primary" },
      { checkId: "chk-b", role: "primary" },
      { checkId: "chk-c", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  const projObs = makeProject([claimObsAAndHealthyB], [chkAObsolete, chkB, chkC]);
  const newC = new Set(["chk-c"]);

  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-obs-a", targetCheckId: "chk-a-obs" },
      claimObsAAndHealthyB,
      projObs,
      new Set(["chk-a-obs"]),
      new Set(["chk-a-obs"]),
      { replacementCheckIds: newC },
    ),
    true,
    "Removing obsolete primary chk-a-obs must be allowed",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-obs-a", targetCheckId: "chk-b" },
      claimObsAAndHealthyB,
      projObs,
      new Set(["chk-a-obs"]),
      new Set(["chk-b"]),
      { replacementCheckIds: newC },
    ),
    false,
    "Adding new primary chk-c to replace obsolete chk-a-obs must NOT unlock removing unrelated healthy chk-b",
  );

  // Also test applyDirectRunPolicy when chk-c replaces healthy chk-a via paired live-ref migration AND
  // the batch ALSO tries to remove unrelated healthy sibling chk-b!
  const claimMigratedA: Claim = {
    id: "clm-mig-a",
    text: "{{chk-a:x}} vs {{chk-b:y}}",
    evidence: [
      { checkId: "chk-a", role: "primary" },
      { checkId: "chk-b", role: "primary" },
      { checkId: "chk-c", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  let projMig = makeProject([claimMigratedA], [chkA, chkB, chkC]);
  projMig = proposeChange(
    projMig,
    {
      id: "chg-mig-reword",
      kind: "reword-claim",
      claimId: "clm-mig-a",
      proposedText: "{{chk-c:x}} vs {{chk-b:y}}",
      reason: "Migrate chk-a live ref to chk-c.",
    },
    "agent",
    now,
  );
  projMig = proposeChange(
    projMig,
    {
      id: "chg-mig-rem-a",
      kind: "remove-evidence",
      claimId: "clm-mig-a",
      targetCheckId: "chk-a",
      reason: "Remove replaced chk-a.",
    },
    "agent",
    now,
  );
  projMig = proposeChange(
    projMig,
    {
      id: "chg-mig-rem-b",
      kind: "remove-evidence",
      claimId: "clm-mig-a",
      targetCheckId: "chk-b",
      reason: "Unrelated removal of healthy sibling chk-b.",
    },
    "agent",
    now,
  );
  const appliedMig = applyDirectRunPolicy(projMig, evaluateProject(projMig), {
    newlyAddedCheckIds: newC,
    nowIso: "2026-12-30T11:02:00Z",
  });
  assert.deepEqual(
    appliedMig.keptPendingForReviewIds,
    ["chg-mig-reword", "chg-mig-rem-a"],
    "Paired live-ref migration + removing replaced chk-a must stay pending",
  );
  assert.deepEqual(
    appliedMig.rejectedPolicyIds,
    ["chg-mig-rem-b"],
    "Removing unrelated healthy sibling chk-b must be rejected even when chk-c replaces chk-a",
  );
});

test("R10 SF (recovery without live values): qualitative finding with fresh design-less primary A + healthy design-intact sibling B + new design-intact primary C keeps remove-evidence(A) pending while rejecting remove-evidence(B)", () => {
  const now = "2026-12-30T11:55:00Z";
  const designA = {
    input_csv: "cohort_a.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const designB = {
    input_csv: "cohort_b.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  // Fresh primary A lost its structured design (no stale dependents, no {{...}} live value tokens in claim text).
  const chkADesignLess = makeDataCheck("chk-a-nodesign", {
    role: "primary",
    verdict: "supports",
    design: undefined,
    result: { verdict: "supports", summary: "Cohort A positive without structured design.", metrics: { x: 12.4 } },
  });
  // Fresh sibling primary B has its structured design intact.
  const chkBIntact = makeDataCheck("chk-b-intact", {
    role: "primary",
    verdict: "supports",
    design: designB,
    result: { verdict: "supports", summary: "Cohort B positive with structured design.", metrics: { y: 15.8 } },
  });
  // Newly added replacement primary C carries a structured design.
  const chkCReplacement = makeDataCheck("chk-c-design", {
    role: "primary",
    verdict: "supports",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A replacement with structured design.", metrics: { x: 12.9 } },
  });

  const qualClaim: Claim = {
    id: "clm-qual-nodesign",
    text: "Drug treatment increases survival across cohorts A and B.",
    evidence: [
      { checkId: "chk-a-nodesign", role: "primary" },
      { checkId: "chk-b-intact", role: "primary" },
      { checkId: "chk-c-design", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  const newIds = new Set(["chk-c-design"]);
  let project = makeProject([qualClaim], [chkADesignLess, chkBIntact, chkCReplacement]);

  // Direct predicate checks (target-mode staging filter uses isRecoveryChangeForClaim):
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-qual-nodesign", targetCheckId: "chk-a-nodesign" },
      qualClaim,
      project,
      new Set(),
      new Set(["chk-a-nodesign", "chk-b-intact"]),
      { replacementCheckIds: newIds },
    ),
    true,
    "Removing fresh design-less primary A must be allowed when newly staged primary C restores structured design",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-qual-nodesign", targetCheckId: "chk-b-intact" },
      qualClaim,
      project,
      new Set(),
      new Set(["chk-a-nodesign", "chk-b-intact"]),
      { replacementCheckIds: newIds },
    ),
    false,
    "Healthy design-intact sibling B must remain strictly protected from removal",
  );

  // Full direct-run policy check: remove-evidence(A) stays pending, remove-evidence(B) is rejected!
  project = proposeChange(
    project,
    {
      id: "chg-qual-rem-a",
      kind: "remove-evidence",
      claimId: "clm-qual-nodesign",
      targetCheckId: "chk-a-nodesign",
      reason: "Remove design-less primary A replaced by structured primary C.",
    },
    "agent",
    now,
  );
  project = proposeChange(
    project,
    {
      id: "chg-qual-rem-b",
      kind: "remove-evidence",
      claimId: "clm-qual-nodesign",
      targetCheckId: "chk-b-intact",
      reason: "Attempt to remove unrelated healthy design-intact sibling B.",
    },
    "agent",
    now,
  );
  const applied = applyDirectRunPolicy(project, evaluateProject(project), {
    newlyAddedCheckIds: newIds,
    nowIso: "2026-12-30T11:56:00Z",
  });
  assert.deepEqual(
    applied.keptPendingForReviewIds,
    ["chg-qual-rem-a"],
    "remove-evidence(A) for design-less primary must stay pending for scientist review",
  );
  assert.deepEqual(
    applied.rejectedPolicyIds,
    ["chg-qual-rem-b"],
    "remove-evidence(B) for healthy design-intact sibling must be rejected",
  );
});

test("R11 SF #5: qualitative finding with TWO design-less primaries A & B rejects ambiguous removals unless explicitly linked via supersedesCheckId", () => {
  const now = "2026-12-30T12:15:00Z";
  const designA = {
    input_csv: "cohort_a.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const chkADesignLess = makeDataCheck("chk-a-nodesign", {
    role: "primary",
    verdict: "supports",
    design: undefined,
    result: { verdict: "supports", summary: "Cohort A positive without structured design.", metrics: { x: 12.4 } },
  });
  const chkBDesignLess = makeDataCheck("chk-b-nodesign", {
    role: "primary",
    verdict: "supports",
    design: undefined,
    result: { verdict: "supports", summary: "Cohort B positive without structured design.", metrics: { y: 15.8 } },
  });
  const chkCUnlinked = makeDataCheck("chk-c-unlinked", {
    role: "primary",
    verdict: "supports",
    design: designA,
    result: { verdict: "supports", summary: "Cohort A replacement without supersedesCheckId.", metrics: { x: 12.9 } },
  });

  // Case 1: BOTH A and B lack design, and C has NO explicit supersedesCheckId -> NEITHER A nor B may be blindly unlocked!
  const ambiguousClaim: Claim = {
    id: "clm-qual-two-nodesign",
    text: "Drug treatment increases survival across cohorts A and B.",
    evidence: [
      { checkId: "chk-a-nodesign", role: "primary" },
      { checkId: "chk-b-nodesign", role: "primary" },
      { checkId: "chk-c-unlinked", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  const unlinkedIds = new Set(["chk-c-unlinked"]);
  let projAmbiguous = makeProject([ambiguousClaim], [chkADesignLess, chkBDesignLess, chkCUnlinked]);

  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-qual-two-nodesign", targetCheckId: "chk-a-nodesign" },
      ambiguousClaim,
      projAmbiguous,
      new Set(),
      new Set(["chk-a-nodesign", "chk-b-nodesign"]),
      { replacementCheckIds: unlinkedIds },
    ),
    false,
    "Ambiguous remove-evidence(A) must be rejected when BOTH A and B lack design and C has no explicit replacement link",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-qual-two-nodesign", targetCheckId: "chk-b-nodesign" },
      ambiguousClaim,
      projAmbiguous,
      new Set(),
      new Set(["chk-a-nodesign", "chk-b-nodesign"]),
      { replacementCheckIds: unlinkedIds },
    ),
    false,
    "Ambiguous remove-evidence(B) must be rejected when BOTH A and B lack design and C has no explicit replacement link",
  );

  projAmbiguous = proposeChange(
    projAmbiguous,
    {
      id: "chg-ambig-rem-a",
      kind: "remove-evidence",
      claimId: "clm-qual-two-nodesign",
      targetCheckId: "chk-a-nodesign",
      reason: "Attempt to remove design-less primary A without explicit link.",
    },
    "agent",
    now,
  );
  projAmbiguous = proposeChange(
    projAmbiguous,
    {
      id: "chg-ambig-rem-b",
      kind: "remove-evidence",
      claimId: "clm-qual-two-nodesign",
      targetCheckId: "chk-b-nodesign",
      reason: "Attempt to remove design-less primary B without explicit link.",
    },
    "agent",
    now,
  );
  const appliedAmbiguous = applyDirectRunPolicy(projAmbiguous, evaluateProject(projAmbiguous), {
    newlyAddedCheckIds: unlinkedIds,
    nowIso: "2026-12-30T12:16:00Z",
  });
  assert.deepEqual(
    appliedAmbiguous.keptPendingForReviewIds,
    [],
    "Neither ambiguous removal may stay pending when two primaries lack design and C has no explicit replacement link",
  );
  assert.deepEqual(
    appliedAmbiguous.rejectedPolicyIds,
    ["chg-ambig-rem-a", "chg-ambig-rem-b"],
    "Both ambiguous design-less removals must be rejected",
  );

  // Case 2: C explicitly links replacement via supersedesCheckId: "chk-a-nodesign" -> ONLY A is unlocked; B stays protected!
  const chkCLinked = makeDataCheck("chk-c-linked", {
    role: "primary",
    verdict: "supports",
    design: designA,
    supersedesCheckId: "chk-a-nodesign",
    result: { verdict: "supports", summary: "Cohort A replacement explicitly superseding chk-a-nodesign.", metrics: { x: 12.9 } },
  });
  const linkedClaim: Claim = {
    ...ambiguousClaim,
    evidence: [
      { checkId: "chk-a-nodesign", role: "primary" },
      { checkId: "chk-b-nodesign", role: "primary" },
      { checkId: "chk-c-linked", role: "primary" },
    ],
  };
  const linkedIds = new Set(["chk-c-linked"]);
  let projLinked = makeProject([linkedClaim], [chkADesignLess, chkBDesignLess, chkCLinked]);

  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-qual-two-nodesign", targetCheckId: "chk-a-nodesign" },
      linkedClaim,
      projLinked,
      new Set(),
      new Set(["chk-a-nodesign", "chk-b-nodesign"]),
      { replacementCheckIds: linkedIds },
    ),
    true,
    "Explicit supersedesCheckId naming A must allow removing A even when B also lacks design",
  );
  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-qual-two-nodesign", targetCheckId: "chk-b-nodesign" },
      linkedClaim,
      projLinked,
      new Set(),
      new Set(["chk-a-nodesign", "chk-b-nodesign"]),
      { replacementCheckIds: linkedIds },
    ),
    false,
    "Unrelated design-less sibling B must remain strictly protected when C explicitly supersedes only A",
  );

  projLinked = proposeChange(
    projLinked,
    {
      id: "chg-linked-rem-a",
      kind: "remove-evidence",
      claimId: "clm-qual-two-nodesign",
      targetCheckId: "chk-a-nodesign",
      reason: "Remove design-less primary A explicitly superseded by C.",
    },
    "agent",
    now,
  );
  projLinked = proposeChange(
    projLinked,
    {
      id: "chg-linked-rem-b",
      kind: "remove-evidence",
      claimId: "clm-qual-two-nodesign",
      targetCheckId: "chk-b-nodesign",
      reason: "Attempt to remove unrelated design-less sibling B.",
    },
    "agent",
    now,
  );
  const appliedLinked = applyDirectRunPolicy(projLinked, evaluateProject(projLinked), {
    newlyAddedCheckIds: linkedIds,
    nowIso: "2026-12-30T12:17:00Z",
  });
  assert.deepEqual(
    appliedLinked.keptPendingForReviewIds,
    ["chg-linked-rem-a"],
    "Explicitly linked remove-evidence(A) must stay pending for scientist review",
  );
  assert.deepEqual(
    appliedLinked.rejectedPolicyIds,
    ["chg-linked-rem-b"],
    "Unrelated design-less sibling B must be rejected",
  );
});

test("R12 Nonblocking #3: designlessActiveCoreCount excludes superseded failed design-less attempts so new design-intact C can offer removing active design-less A", () => {
  const now = "2026-12-30T13:05:00Z";
  const designC = {
    input_csv: "cohort_a.csv",
    value_column: "value",
    comparison: { kind: "two-group" as const, condition_column: "condition", group_a: "drug", group_b: "placebo" },
  };
  const chkBFailed = makeDataCheck("chk-b-failed-nodesign", {
    role: "primary",
    verdict: "failed",
    design: undefined,
    result: { verdict: "failed", summary: "Initial attempt crashed.", metrics: {} },
  });
  const chkAFresh = makeDataCheck("chk-a-fresh-nodesign", {
    role: "primary",
    verdict: "supports",
    design: undefined,
    supersedesCheckId: "chk-b-failed-nodesign",
    result: { verdict: "supports", summary: "Fresh retry without design.", metrics: { x: 12.4 } },
  });
  const chkDDesign = makeDataCheck("chk-d-design-sibling", {
    role: "primary",
    verdict: "supports",
    design: designC,
    result: { verdict: "supports", summary: "Pre-existing design-intact sibling primary.", metrics: { y: 8.1 } },
  });
  const chkCDesign = makeDataCheck("chk-c-design", {
    role: "primary",
    verdict: "supports",
    design: designC,
    result: { verdict: "supports", summary: "Design-intact replacement primary.", metrics: { x: 12.9 } },
  });

  const claim: Claim = {
    id: "clm-superseded-nodesign",
    text: "Drug treatment increases survival in cohort A.",
    evidence: [
      { checkId: "chk-b-failed-nodesign", role: "primary" },
      { checkId: "chk-a-fresh-nodesign", role: "primary" },
      { checkId: "chk-d-design-sibling", role: "primary" },
      { checkId: "chk-c-design", role: "primary" },
    ],
    reviewState: "unreviewed",
    authoredBy: { actor: "agent" },
    createdAt: now,
    updatedAt: now,
  };
  const replacementIds = new Set(["chk-c-design"]);
  let project = makeProject([claim], [chkBFailed, chkAFresh, chkDDesign, chkCDesign]);

  assert.equal(
    isRecoveryChangeForClaim(
      { kind: "remove-evidence", claimId: "clm-superseded-nodesign", targetCheckId: "chk-a-fresh-nodesign" },
      claim,
      project,
      new Set(),
      new Set(["chk-a-fresh-nodesign"]),
      { replacementCheckIds: replacementIds },
    ),
    true,
    "Superseded failed design-less B must not inflate designlessActiveCoreCount and block removing active design-less A",
  );

  project = proposeChange(
    project,
    {
      id: "chg-rem-a-after-superseded-b",
      kind: "remove-evidence",
      claimId: "clm-superseded-nodesign",
      targetCheckId: "chk-a-fresh-nodesign",
      reason: "Remove design-less primary A after design-intact replacement C was added.",
    },
    "agent",
    now,
  );
  const applied = applyDirectRunPolicy(project, evaluateProject(project), {
    newlyAddedCheckIds: replacementIds,
    nowIso: "2026-12-30T13:06:00Z",
  });
  assert.deepEqual(
    applied.keptPendingForReviewIds,
    ["chg-rem-a-after-superseded-b"],
    "remove-evidence(A) must remain pending for scientist review when failed design-less B is already superseded by A",
  );
  assert.deepEqual(applied.rejectedPolicyIds, []);
});
