import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import { classifyDataRelation, extractCheckRelationMeta, isFetchedCheck } from "../../src/v2/independence.ts";
import { formatNumericValue, formatTextWithLiveValues, parseValueRefs, resolveClaimText } from "../../src/v2/live-values.ts";
import {
  createFullAutoSnapshot,
  discardUnfinalizedSnapshot,
  finalizeFullAutoSnapshot,
  getLatestUndoableSnapshot,
  inspectRunDiskDelta,
  SnapshotStaleError,
  undoFullAutoSnapshot,
} from "../../src/v2/snapshot.ts";
import {
  createProjectFolder,
  detectTabularDelimiter,
  extractCsvDataUnit,
  readProject,
  updateProjectMeta,
  validateCheck,
  validateClaim,
  validateProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import {
  acceptChange,
  acceptChangeForFullAuto,
  applyDirectRunPolicy,
  dismissClaim,
  pinClaim,
  proposeChange,
  TrackedChangeConflictError,
} from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, ClaimRetiredKind, DraftProject, FetchedSourceRecord } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

function makeDataCheck(id: string, overrides: Partial<Check> = {}): Check {
  return {
    id,
    kind: "data",
    title: `Check ${id}`,
    role: "primary",
    verdict: "supports",
    summary: `Summary for ${id}`,
    dataUnit: {
      unitKind: "global",
      unitColumn: "sample_id",
      unitIds: ["S1", "S2"],
      inputHashes: ["a".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["lab-1"],
      rowFingerprintCounts: { ["b".repeat(64)]: 2 },
    },
    declaredInputs: ["data.csv"],
    scriptPath: `checks/${id}/script.py`,
    paramsPath: `checks/${id}/params.json`,
    outDir: `checks/${id}/out`,
    result: {
      verdict: "supports",
      summary: `Result for ${id}`,
      metrics: { delta: 12.345, p_val: 0.002, label: "WT", passed: true },
      table: {
        keyColumn: "group",
        columns: ["group", "mean"],
        rows: [
          { group: "treated", mean: 4.567 },
          { group: "control", mean: 1.234 },
        ],
      },
    },
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: "c".repeat(64),
      paramsHash: "d".repeat(64),
      inputHashes: { "data.csv": "a".repeat(64) },
      resultHash: "e".repeat(64),
      exitCode: 0,
      durationMs: 15,
      ranAt: "2026-12-18T00:00:00Z",
    },
    authoredBy: { actor: "agent", agentProgram: "codex", model: "gpt-5" },
    createdAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

function makePassageCheck(id: string, overrides: Partial<Check> = {}): Check {
  return {
    id,
    kind: "passage",
    title: `Passage ${id}`,
    role: "context",
    verdict: "supports",
    summary: `Passage summary for ${id}`,
    dataUnit: {
      unitIds: [],
      inputHashes: ["f".repeat(64)],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    },
    declaredInputs: ["paper.pdf"],
    passage: {
      sourceFile: "paper.pdf",
      sourceHash: "f".repeat(64),
      page: 1,
      quote: "Quoted finding.",
    },
    authoredBy: { actor: "agent" },
    createdAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

function makeClaim(id: string, overrides: Partial<Claim> = {}): Claim {
  return {
    id,
    text: `Claim text for ${id}.`,
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

function makeFetchedRecord(overrides: Partial<FetchedSourceRecord> = {}): FetchedSourceRecord {
  return {
    relPath: "fetched/smith-2025.pdf",
    title: "Smith et al. 2025",
    requestedUrl: "https://example.org/paper.pdf",
    finalUrl: "https://cdn.example.org/paper.pdf",
    host: "cdn.example.org",
    retrievedAt: "2026-12-18T01:00:00Z",
    sha256: "9".repeat(64),
    sizeBytes: 4096,
    kind: "paper",
    doi: "10.1038/s41586-025-00001-1",
    forClaimId: "clm-1",
    reason: "External replication paper",
    extractedAccessions: ["GSE123456"],
    agentProgram: "codex",
    model: "gpt-5",
    ...overrides,
  };
}

test("v1.3.1 schema: blank project.question, optional fields round-trip, updateProjectMeta, and v1.3.0 backward compatibility", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Blank question allowed on create, read, write, evaluate.
  const fetched = makeFetchedRecord();
  const check = makeDataCheck("chk-1", { origin: "fetched", declaredInputs: ["fetched/table.tsv"] });
  const claim = makeClaim("clm-1", {
    relevanceRole: "direct",
    relevanceNote: "Directly quantifies primary endpoint.",
  });

  const created = await createProjectFolder(dir, {
    id: "blank-q-proj",
    title: "Dropped Papers",
    question: "   ",
    claims: [claim],
    checks: { [check.id]: check },
    overviewSummary: "Two papers examining TR-9 growth kinetics.",
    suggestedQuestions: ["Does KX-417 speed up TR-9 growth?", "Is the effect specific to wild-type?"],
    answerSummary: "Initial evidence points to a wild-type-specific effect.",
    fetchedSources: [fetched],
  });

  assert.equal(created.schemaVersion, V2_SCHEMA_VERSION);
  assert.equal(created.question, "");
  assert.equal(created.overviewSummary, "Two papers examining TR-9 growth kinetics.");
  assert.deepEqual(created.suggestedQuestions, [
    "Does KX-417 speed up TR-9 growth?",
    "Is the effect specific to wild-type?",
  ]);
  assert.equal(created.answerSummary, "Initial evidence points to a wild-type-specific effect.");
  assert.deepEqual(created.fetchedSources, [fetched]);

  const reloaded = await readProject(dir);
  assert.deepEqual(reloaded, created);
  assert.equal(reloaded.checks["chk-1"]?.origin, "fetched");
  assert.equal(reloaded.claims[0]?.relevanceRole, "direct");
  assert.equal(reloaded.claims[0]?.relevanceNote, "Directly quantifies primary endpoint.");

  const evaluated = evaluateProject(reloaded);
  assert.equal(evaluated.project.question, "");
  assert.equal(evaluated.claims[0]?.claim.relevanceRole, "direct");

  // 2. updateProjectMeta supports blanking/updating question and null-clearing optional summaries.
  const updated = updateProjectMeta(
    reloaded,
    {
      question: "  Does KX-417 affect wild-type growth?  ",
      overviewSummary: null,
      suggestedQuestions: null,
      answerSummary: "Yes, by 12.3%.",
      fetchedSources: [],
    },
    "2026-12-18T02:00:00Z",
  );
  assert.equal(updated.question, "Does KX-417 affect wild-type growth?");
  assert.equal(updated.overviewSummary, undefined);
  assert.equal(updated.suggestedQuestions, undefined);
  assert.equal(updated.answerSummary, "Yes, by 12.3%.");
  assert.deepEqual(updated.fetchedSources, []);

  const clearedQ = updateProjectMeta(updated, { question: "   " });
  assert.equal(clearedQ.question, "");
  await writeProject(dir, clearedQ);
  assert.equal((await readProject(dir)).question, "");

  // 3. Invalid optional fields fail validation loudly.
  assert.throws(() => validateCheck(makeDataCheck("chk-bad", { origin: "web" as Check["origin"] })), /origin/);
  assert.throws(
    () => validateClaim(makeClaim("clm-bad", { relevanceRole: "tangential" as Claim["relevanceRole"] })),
    /relevanceRole/,
  );
  assert.throws(
    () =>
      validateProject({
        ...reloaded,
        fetchedSources: [makeFetchedRecord({ relPath: "../escape.pdf" })],
      }),
    /Invalid project\.fetchedSources\[0\]\.relPath/,
  );
  assert.throws(
    () =>
      validateProject({
        ...reloaded,
        suggestedQuestions: ["Valid question?", "   "],
      }),
    /suggestedQuestions\[1\]/,
  );

  // 4. Legacy v1.3.0 project.json without any new optional fields still loads cleanly.
  const legacyDir = path.join(dir, "legacy");
  await mkdir(path.join(legacyDir, "sources"), { recursive: true });
  await mkdir(path.join(legacyDir, "checks"), { recursive: true });
  await writeFile(
    path.join(legacyDir, "project.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "legacy-proj",
      title: "Legacy",
      question: "Old question?",
      scopeNotes: "",
      requireBreakItForReplication: true,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    }),
  );
  await writeFile(
    path.join(legacyDir, "claims.json"),
    JSON.stringify({ schemaVersion: 1, claims: [], trackedChanges: [] }),
  );
  const legacyLoaded = await readProject(legacyDir);
  assert.equal(legacyLoaded.overviewSummary, undefined);
  assert.equal(legacyLoaded.suggestedQuestions, undefined);
  assert.equal(legacyLoaded.answerSummary, undefined);
  assert.equal(legacyLoaded.fetchedSources, undefined);
});

test("TSV support in store.ts: parses quoted TSV and matches CSV rowFingerprintCounts identically", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-tsv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(detectTabularDelimiter("measurements.tsv"), "\t");
  assert.equal(detectTabularDelimiter("fetched/DATA.TSV"), "\t");
  assert.equal(detectTabularDelimiter("measurements.csv"), ",");

  const csvPath = path.join(dir, "cohort.csv");
  const tsvPath = path.join(dir, "cohort.tsv");

  await writeFile(
    csvPath,
    [
      "sample_id,note,value",
      'S1,"alpha\tbeta",10.5',
      'S2,"gamma, ""quoted""",20.0',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    tsvPath,
    [
      "value\tsample_id\tnote",
      '20.0\tS2\t"gamma, ""quoted"""',
      '10.5\tS1\t"alpha\tbeta"',
      "",
    ].join("\r\n"),
    "utf8",
  );

  const csvUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
  const tsvUnit = await extractCsvDataUnit(tsvPath, { unitColumn: "sample_id", unitKind: "global" });

  assert.notEqual(csvUnit.inputHashes[0], tsvUnit.inputHashes[0]);
  assert.deepEqual(csvUnit.rowFingerprintCounts, tsvUnit.rowFingerprintCounts);
  assert.deepEqual([...csvUnit.unitIds].sort(), [...tsvUnit.unitIds].sort());

  // Independence detects identical row multisets across CSV and TSV!
  const rel = classifyDataRelation(csvUnit, tsvUnit);
  assert.equal(rel.relation, "identical");

  // Fable m12: TSV unquoted fields containing bare quotes (e.g. 5"UTR, gene "A", "A" isoform) parse as literals.
  const bareQuoteTsvPath = path.join(dir, "bare-quotes.tsv");
  await writeFile(
    bareQuoteTsvPath,
    [
      "sample_id\tregion\tvalue",
      'S1\t5"UTR\t10.5',
      'S2\tgene "A"\t20.0',
      'S3\t"A" isoform\t30.0',
      "",
    ].join("\n"),
    "utf8",
  );
  const bareQuoteUnit = await extractCsvDataUnit(bareQuoteTsvPath, { unitColumn: "sample_id", unitKind: "global" });
  assert.deepEqual(bareQuoteUnit.unitIds, ["S1", "S2", "S3"]);
  assert.equal(Object.keys(bareQuoteUnit.rowFingerprintCounts).length, 3);
});

test("pinClaim, dismissClaim, and proposedRelevanceRole/Note propagation", () => {
  const parentClaim = makeClaim("clm-parent", {
    evidence: [{ checkId: "chk-1", role: "primary" }],
    reviewState: "unreviewed",
  });
  const childClaim = makeClaim("clm-child", {
    refinedFrom: "clm-parent",
    reviewState: "unreviewed",
  });

  let project: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "pin-dismiss-proj",
    title: "Pin & Dismiss",
    question: "Does X cause Y?",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [parentClaim, childClaim],
    checks: { "chk-1": makeDataCheck("chk-1") },
    trackedChanges: [],
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
  };

  // Pin clears reviewState; unpin sets reviewState: "unreviewed".
  project = pinClaim(project, "clm-parent", true, "scientist", "2026-12-18T01:00:00Z");
  assert.equal(project.claims.find((c) => c.id === "clm-parent")?.reviewState, undefined);
  project = pinClaim(project, "clm-parent", false, "scientist", "2026-12-18T01:05:00Z");
  assert.equal(project.claims.find((c) => c.id === "clm-parent")?.reviewState, "unreviewed");
  assert.throws(() => pinClaim(project, "clm-parent", true, "agent"), /Permission denied/);

  // Propose add-claim and reword-claim with relevanceRole & relevanceNote.
  project = proposeChange(
    project,
    {
      id: "chg-add-rel",
      kind: "add-claim",
      claimId: "clm-new",
      proposedText: "Batch effect may explain variance.",
      proposedRelevanceRole: "alternative",
      proposedRelevanceNote: "Alternative explanation for primary pattern.",
      reason: "Add rival explanation",
    },
    "agent",
    "2026-12-18T01:10:00Z",
  );
  project = acceptChange(project, "chg-add-rel", "scientist", "2026-12-18T01:11:00Z");
  const added = project.claims.find((c) => c.id === "clm-new");
  assert.equal(added?.relevanceRole, "alternative");
  assert.equal(added?.relevanceNote, "Alternative explanation for primary pattern.");

  project = proposeChange(
    project,
    {
      id: "chg-reword-rel",
      kind: "reword-claim",
      claimId: "clm-new",
      proposedText: "Plate batch effect is a minor limitation.",
      proposedRelevanceRole: "limitation",
      proposedRelevanceNote: "Bounds the effect scope.",
      reason: "Reclassify as limitation",
    },
    "agent",
    "2026-12-18T01:12:00Z",
  );
  project = acceptChange(project, "chg-reword-rel", "scientist", "2026-12-18T01:13:00Z");
  const reworded = project.claims.find((c) => c.id === "clm-new");
  assert.equal(reworded?.relevanceRole, "limitation");
  assert.equal(reworded?.relevanceNote, "Bounds the effect scope.");

  // Add a pending change on clm-parent, then dismiss clm-parent with a reason.
  project = proposeChange(
    project,
    {
      id: "chg-pending-on-parent",
      kind: "reword-claim",
      claimId: "clm-parent",
      proposedText: "Reworded parent.",
      reason: "Will be rejected on dismiss",
    },
    "agent",
  );

  project = dismissClaim(project, "clm-parent", "  Focus only on adult samples  ", "scientist", "2026-12-18T01:20:00Z");
  const dismissedParent = project.claims.find((c) => c.id === "clm-parent");
  assert.equal(dismissedParent?.retiredAt, "2026-12-18T01:20:00Z");
  assert.equal(dismissedParent?.retiredReason, "Focus only on adult samples");
  // Child preserves anti-HARKing ancestor check IDs.
  assert.deepEqual(project.claims.find((c) => c.id === "clm-child")?.refinedFromCheckIds, ["chk-1"]);
  // Pending change targeting dismissed claim is rejected.
  assert.equal(project.trackedChanges.find((c) => c.id === "chg-pending-on-parent")?.status, "rejected");
  // Focus chip appended.
  assert.equal(project.guidance?.length, 1);
  assert.equal(project.guidance?.[0]?.text, "Focus only on adult samples");
  assert.equal(project.guidance?.[0]?.claimId, "clm-parent");
  validateProject(project);

  // Dismissing without a reason does NOT append an empty guidance chip.
  project = dismissClaim(project, "clm-child", "   ", "scientist", "2026-12-18T01:25:00Z");
  assert.equal(project.claims.find((c) => c.id === "clm-child")?.retiredReason, "Dismissed by scientist");
  assert.equal(project.guidance?.length, 1);
});

test("applyDirectRunPolicy: enforces Full-Auto trust boundary, blocks broken {{...}} refs, scopes retire-claim, and supports clearing needsData", () => {
  const chk1 = makeDataCheck("chk-1");
  const chkContra = makeDataCheck("chk-contra", {
    verdict: "contradicts",
    result: { verdict: "contradicts", summary: "Contradicts", metrics: { delta: -5 } },
  });
  const pinnedClaim = makeClaim("clm-pinned", {
    text: "Pinned claim.",
    evidence: [{ checkId: "chk-1", role: "primary" }],
    // reviewState undefined -> pinned / scientist-protected
  });
  const unpinnedClaim = makeClaim("clm-unpinned", {
    text: "Unpinned delta {{chk-1:delta:.2f}}.",
    evidence: [{ checkId: "chk-1", role: "primary" }],
    needsData: "Needs follow-up assay",
    reviewState: "unreviewed",
  });
  const unpinnedContraClaim = makeClaim("clm-unpinned-contra", {
    text: "Contradicted unpinned claim.",
    evidence: [{ checkId: "chk-contra", role: "primary" }],
    reviewState: "unreviewed",
  });

  let project: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "direct-policy-proj",
    title: "Direct Policy",
    question: "Does X work?",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [pinnedClaim, unpinnedClaim, unpinnedContraClaim],
    checks: { "chk-1": chk1, "chk-contra": chkContra },
    trackedChanges: [],
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
  };

  // Pre-existing pending changes (not in onlyChangeIds).
  project = proposeChange(
    project,
    {
      id: "chg-preexisting",
      kind: "add-claim",
      claimId: "clm-preexisting",
      proposedText: "Preexisting claim.",
      reason: "Earlier run",
    },
    "agent",
  );
  project = proposeChange(
    project,
    {
      id: "chg-preexisting-on-contra",
      kind: "reword-claim",
      claimId: "clm-unpinned-contra",
      proposedText: "Earlier run reword.",
      reason: "Earlier run",
    },
    "agent",
  );
  // Valid new claim with live value ref linked in proposedEvidence.
  project = proposeChange(
    project,
    {
      id: "chg-add-ok",
      kind: "add-claim",
      claimId: "clm-ok",
      proposedText: "Delta is {{chk-1:delta:.1f}}.",
      proposedEvidence: [{ checkId: "chk-1", role: "primary" }],
      proposedRelevanceRole: "direct",
      reason: "Valid live value",
    },
    "agent",
  );
  // Broken new claim with missing metric key.
  project = proposeChange(
    project,
    {
      id: "chg-add-broken-metric",
      kind: "add-claim",
      claimId: "clm-broken",
      proposedText: "Missing value {{chk-1:nonexistent_key:.1f}}.",
      proposedEvidence: [{ checkId: "chk-1", role: "primary" }],
      reason: "Broken metric ref",
    },
    "agent",
  );
  // Broken new claim where check is not linked in proposedEvidence.
  project = proposeChange(
    project,
    {
      id: "chg-add-unlinked",
      kind: "add-claim",
      claimId: "clm-unlinked",
      proposedText: "Unlinked value {{chk-1:delta:.1f}}.",
      reason: "Forgot evidence link",
    },
    "agent",
  );
  // Reword on pinned claim -> must stay pending!
  project = proposeChange(
    project,
    {
      id: "chg-reword-pinned",
      kind: "reword-claim",
      claimId: "clm-pinned",
      proposedText: "Attempt to overwrite pinned.",
      reason: "Tighten wording",
    },
    "agent",
  );
  // Reword on unpinned claim with broken ref -> auto-rejected!
  project = proposeChange(
    project,
    {
      id: "chg-reword-unpinned-broken",
      kind: "reword-claim",
      claimId: "clm-unpinned",
      proposedText: "Bad ref {{chk-missing:x:.1f}}.",
      reason: "Broken reword",
    },
    "agent",
  );
  // Valid non-substantive update on unpinned claim that explicitly clears needsData via proposedNeedsData: "" (Astra M17)!
  project = proposeChange(
    project,
    {
      id: "chg-reword-unpinned-ok",
      kind: "reword-claim",
      claimId: "clm-unpinned",
      proposedText: "Unpinned delta {{chk-1:delta:.2f}}.",
      proposedNeedsData: "",
      reason: "Valid non-substantive update clearing needsData",
    },
    "agent",
  );
  // Disallowed on unpinned claim (Astra M10): reclassify-evidence, remove-evidence, and retiring non-contradicted claim!
  project = proposeChange(
    project,
    {
      id: "chg-reclass-unpinned",
      kind: "reclassify-evidence",
      claimId: "clm-unpinned",
      targetCheckId: "chk-1",
      proposedRole: "replication",
      reason: "Reclassify on unpinned",
    },
    "agent",
  );
  project = proposeChange(
    project,
    {
      id: "chg-remove-unpinned",
      kind: "remove-evidence",
      claimId: "clm-unpinned",
      targetCheckId: "chk-1",
      reason: "Remove evidence on unpinned",
    },
    "agent",
  );
  project = proposeChange(
    project,
    {
      id: "chg-retire-observed-unpinned",
      kind: "retire-claim",
      claimId: "clm-unpinned",
      reason: "Attempt to retire observed unpinned claim",
    },
    "agent",
  );
  // Allowed on unpinned contradicted (D=true) claim: retire-claim!
  project = proposeChange(
    project,
    {
      id: "chg-retire-contra-unpinned",
      kind: "retire-claim",
      claimId: "clm-unpinned-contra",
      reason: "Contradicted by check",
    },
    "agent",
  );

  // Validate project schema accepts proposedNeedsData: "" on reword-claim (but rejects it on add-claim).
  validateProject(project);
  assert.throws(
    () =>
      proposeChange(
        project,
        {
          id: "chg-add-empty-needs",
          kind: "add-claim",
          claimId: "clm-empty-needs",
          proposedText: "Empty needsData on add.",
          proposedNeedsData: "",
          reason: "Invalid",
        },
        "agent",
      ),
    /proposedNeedsData must be a non-empty string/,
  );

  const onlyThisRun = new Set([
    "chg-add-ok",
    "chg-add-broken-metric",
    "chg-add-unlinked",
    "chg-reword-pinned",
    "chg-reword-unpinned-broken",
    "chg-reword-unpinned-ok",
    "chg-reclass-unpinned",
    "chg-remove-unpinned",
    "chg-retire-observed-unpinned",
    "chg-retire-contra-unpinned",
  ]);
  const evaluated = evaluateProject(project);
  const res = applyDirectRunPolicy(project, evaluated, {
    onlyChangeIds: onlyThisRun,
    nowIso: "2026-12-18T03:00:00Z",
  });

  assert.deepEqual(res.acceptedChangeIds, ["chg-add-ok", "chg-reword-unpinned-ok", "chg-retire-contra-unpinned"]);
  assert.deepEqual(res.rejectedUnresolvedIds, [
    "chg-add-broken-metric",
    "chg-add-unlinked",
    "chg-reword-unpinned-broken",
  ]);
  assert.deepEqual(res.rejectedPolicyIds, [
    "chg-reclass-unpinned",
    "chg-remove-unpinned",
    "chg-retire-observed-unpinned",
  ]);
  assert.deepEqual(res.keptPendingForPinnedIds, ["chg-reword-pinned"]);

  // Pre-existing pending changes outside onlyChangeIds (including on the retired claim!) were NOT touched!
  assert.equal(res.project.trackedChanges.find((c) => c.id === "chg-preexisting")?.status, "pending");
  assert.equal(res.project.trackedChanges.find((c) => c.id === "chg-preexisting-on-contra")?.status, "pending");
  assert.equal(res.project.claims.some((c) => c.id === "clm-preexisting"), false);

  // Policy-disallowed changes were rejected with clear note.
  for (const blockedId of ["chg-reclass-unpinned", "chg-remove-unpinned", "chg-retire-observed-unpinned"]) {
    const chg = res.project.trackedChanges.find((c) => c.id === blockedId);
    assert.equal(chg?.status, "rejected");
    assert.equal(chg?.resolutionNote, "Requires explicit scientist decision");
  }

  // Accepted new claim is unpinned ("unreviewed") and has relevanceRole propagated.
  const okClaim = res.project.claims.find((c) => c.id === "clm-ok");
  assert.equal(okClaim?.reviewState, "unreviewed");
  assert.equal(okClaim?.relevanceRole, "direct");

  // Broken claims never landed on project.claims and carry Unresolved value reference note.
  assert.equal(res.project.claims.some((c) => c.id === "clm-broken"), false);
  assert.equal(res.project.claims.some((c) => c.id === "clm-unlinked"), false);
  const rejChange = res.project.trackedChanges.find((c) => c.id === "chg-add-broken-metric");
  assert.equal(rejChange?.status, "rejected");
  assert.equal(rejChange?.resolutionNote, "Unresolved value reference");
  assert.equal(rejChange?.resolvedBy, "full-auto");

  // Pinned claim unchanged & change still pending.
  assert.equal(res.project.claims.find((c) => c.id === "clm-pinned")?.text, "Pinned claim.");
  assert.equal(res.project.trackedChanges.find((c) => c.id === "chg-reword-pinned")?.status, "pending");

  // Unpinned claim updated in place, still unreviewed, evidence role unchanged, needsData cleared, not retired!
  const updatedUnpinned = res.project.claims.find((c) => c.id === "clm-unpinned");
  assert.equal(updatedUnpinned?.text, "Unpinned delta {{chk-1:delta:.2f}}.");
  assert.equal(updatedUnpinned?.reviewState, "unreviewed");
  assert.equal(updatedUnpinned?.needsData, undefined);
  assert.equal(updatedUnpinned?.retiredAt, undefined);
  assert.equal(updatedUnpinned?.evidence.length, 1);
  assert.equal(updatedUnpinned?.evidence[0]?.role, "primary");

  // Contradicted unpinned claim WAS retired.
  assert.equal(res.project.claims.find((c) => c.id === "clm-unpinned-contra")?.retiredAt, "2026-12-18T03:00:00Z");

  // Fable M1: Manual scientist acceptChange strictly blocks remove-evidence when prose still references targetCheckId,
  // and blocks add-claim / reword-claim with broken {{...}} references.
  let manualProj = proposeChange(
    res.project,
    {
      id: "chg-manual-rem-ref",
      kind: "remove-evidence",
      claimId: "clm-unpinned",
      targetCheckId: "chk-1",
      reason: "Would orphan live value ref",
    },
    "agent",
  );
  assert.throws(
    () => acceptChange(manualProj, "chg-manual-rem-ref", "scientist"),
    /still references check "chk-1"/,
  );
  manualProj = proposeChange(
    manualProj,
    {
      id: "chg-manual-bad-reword",
      kind: "reword-claim",
      claimId: "clm-pinned",
      proposedText: "Broken ref {{chk-1:missing_metric}}.",
      reason: "Broken manual reword",
    },
    "agent",
  );
  assert.throws(
    () => acceptChange(manualProj, "chg-manual-bad-reword", "scientist"),
    /unresolved live value reference/i,
  );
  manualProj = proposeChange(
    manualProj,
    {
      id: "chg-manual-bad-add",
      kind: "add-claim",
      claimId: "clm-manual-bad",
      proposedText: "Broken ref {{chk-nope:delta}}.",
      reason: "Broken manual add",
    },
    "agent",
  );
  assert.throws(
    () => acceptChange(manualProj, "chg-manual-bad-add", "scientist"),
    /unresolved live value reference/i,
  );
});

test("formatTextWithLiveValues resolves live placeholders cleanly and never leaks raw {{...}}", () => {
  const chkOk = makeDataCheck("chk-1");
  const chkStale = makeDataCheck("chk-stale", { verdict: "stale" });
  const chkFailed = makeDataCheck("chk-fail", { verdict: "failed" });
  const checks = { "chk-1": chkOk, "chk-stale": chkStale, "chk-fail": chkFailed };

  const clean = formatTextWithLiveValues(
    "Effect={{chk-1:delta:.2f}} (group={{chk-1:label}}, treated={{chk-1:table[treated].mean:.1f}})",
    checks,
  );
  assert.equal(clean.hasBrokenRefs, false);
  assert.deepEqual(clean.brokenRefs, []);
  assert.equal(clean.bindings.length, 3);
  assert.equal(clean.renderedText, "Effect=12.35 (group=WT, treated=4.6)");

  const mixed = formatTextWithLiveValues(
    "Ok={{chk-1:delta:.1f}}, missing={{chk-none:x}}, stale={{chk-stale:delta}}, fail={{chk-fail:delta}}, bad={{oops}}, unclosed={{chk-1:delta",
    checks,
  );
  assert.equal(mixed.hasBrokenRefs, true);
  assert.equal(mixed.brokenRefs.length, 5);
  assert.equal(mixed.renderedText.includes("{{"), false);
  assert.equal(mixed.renderedText.includes("}}"), false);
  assert.equal(
    mixed.renderedText,
    "Ok=12.3, missing=[value unavailable], stale=[value unavailable], fail=[value unavailable], bad=[value unavailable], unclosed=[value unavailable]",
  );

  const custom = formatTextWithLiveValues("Val={{chk-none:x}}", checks, { unresolvedPlaceholder: "N/A" });
  assert.equal(custom.renderedText, "Val=N/A");
});

test("independence.ts: fetched sources require tabular provenance or distinct public accessions to be disjoint", () => {
  const localPaper = makePassageCheck("chk-local-paper", {
    role: "primary",
    dataUnit: {
      unitIds: [],
      inputHashes: ["1".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["paper-alpha"],
      rowFingerprintCounts: {},
    },
    declaredInputs: ["local-paper.pdf"],
    passage: {
      sourceFile: "local-paper.pdf",
      sourceHash: "1".repeat(64),
      page: 1,
      quote: "Local finding.",
    },
  });
  const fetchedPaperNoAcc = makePassageCheck("chk-fetched-paper", {
    role: "replication",
    origin: "fetched",
    dataUnit: {
      unitIds: [],
      inputHashes: ["2".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["paper-beta"],
      rowFingerprintCounts: {},
    },
    declaredInputs: ["fetched/remote-paper.pdf"],
    passage: {
      sourceFile: "fetched/remote-paper.pdf",
      sourceHash: "2".repeat(64),
      page: 2,
      quote: "Fetched finding.",
    },
  });

  assert.equal(isFetchedCheck(localPaper), false);
  assert.equal(isFetchedCheck(fetchedPaperNoAcc), true);
  assert.equal(isFetchedCheck({ declaredInputs: ["fetched/auto-detected.csv"] }), true);

  // 1. Arbitrary cohortIds on fetched paper -> MUST be unknown ("Independence not established for fetched literature").
  const relArbitrary = classifyDataRelation(
    localPaper.dataUnit,
    fetchedPaperNoAcc.dataUnit,
    extractCheckRelationMeta(localPaper),
    extractCheckRelationMeta(fetchedPaperNoAcc),
  );
  assert.equal(relArbitrary.relation, "unknown");
  assert.equal(relArbitrary.reason, "Independence not established for fetched literature");

  // 2. Same check detected solely via declaredInputs "fetched/..." without explicit origin -> still unknown.
  const fetchedViaPathOnly = { ...fetchedPaperNoAcc, origin: undefined };
  const relPathOnly = classifyDataRelation(
    localPaper.dataUnit,
    fetchedViaPathOnly.dataUnit,
    extractCheckRelationMeta(localPaper),
    extractCheckRelationMeta(fetchedViaPathOnly),
  );
  assert.equal(relPathOnly.relation, "unknown");
  assert.equal(relPathOnly.reason, "Independence not established for fetched literature");

  // 3a. Publication DOIs NEVER establish independence on fetched checks -> unknown!
  const localAcc = makePassageCheck("chk-acc-1", {
    dataUnit: { ...localPaper.dataUnit, cohortIds: ["GSE111111"] },
    passage: { ...localPaper.passage! },
  });
  const fetchedDoiOnly = makePassageCheck("chk-doi-only", {
    origin: "fetched",
    declaredInputs: ["fetched/study.pdf"],
    dataUnit: { ...fetchedPaperNoAcc.dataUnit, cohortIds: ["10.1038/s41586-025-12345-6"] },
    passage: { ...fetchedPaperNoAcc.passage! },
  });
  const relDoi = classifyDataRelation(
    localAcc.dataUnit,
    fetchedDoiOnly.dataUnit,
    extractCheckRelationMeta(localAcc),
    extractCheckRelationMeta(fetchedDoiOnly),
  );
  assert.equal(relDoi.relation, "unknown");
  assert.equal(relDoi.reason, "Independence not established for fetched literature");

  // 3b. Astra M12: Regex-scraped dataset accessions on fetched literature/passage checks NEVER establish "disjoint"!
  const fetchedDatasetAcc = makePassageCheck("chk-acc-2", {
    origin: "fetched",
    declaredInputs: ["fetched/study.pdf"],
    dataUnit: { ...fetchedPaperNoAcc.dataUnit, cohortIds: ["PRJNA999888"] },
    passage: { ...fetchedPaperNoAcc.passage! },
  });
  const relFetchedAcc = classifyDataRelation(
    localAcc.dataUnit,
    fetchedDatasetAcc.dataUnit,
    extractCheckRelationMeta(localAcc),
    extractCheckRelationMeta(fetchedDatasetAcc),
  );
  assert.equal(relFetchedAcc.relation, "unknown");
  assert.equal(relFetchedAcc.reason, "Independence not established for fetched literature");

  // 3c. Fetched data check with accessions ONLY (no unitIds or rowFingerprintCounts) -> still unknown!
  const localDataNoRows = makeDataCheck("chk-local-norows", {
    dataUnit: {
      unitIds: [],
      inputHashes: ["7".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["GSE111111"],
      rowFingerprintCounts: {},
    },
  });
  const fetchedDataNoRows = makeDataCheck("chk-fetched-norows", {
    origin: "fetched",
    declaredInputs: ["fetched/summary.csv"],
    dataUnit: {
      unitIds: [],
      inputHashes: ["8".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["PRJNA999888"],
      rowFingerprintCounts: {},
    },
  });
  assert.equal(
    classifyDataRelation(
      localDataNoRows.dataUnit,
      fetchedDataNoRows.dataUnit,
      extractCheckRelationMeta(localDataNoRows),
      extractCheckRelationMeta(fetchedDataNoRows),
    ).relation,
    "unknown",
  );

  // 4. Case-insensitive matching public accession -> overlapping (never disjoint!).
  const fetchedSameAccLower = makePassageCheck("chk-acc-dup", {
    origin: "fetched",
    declaredInputs: ["fetched/dup.pdf"],
    dataUnit: { ...fetchedPaperNoAcc.dataUnit, cohortIds: ["gse111111"] },
    passage: { ...fetchedPaperNoAcc.passage! },
  });
  assert.equal(
    classifyDataRelation(
      localAcc.dataUnit,
      fetchedSameAccLower.dataUnit,
      extractCheckRelationMeta(localAcc),
      extractCheckRelationMeta(fetchedSameAccLower),
    ).relation,
    "overlapping",
  );

  // 5. Bare cohortIds without scientist-confirmed SourceSamplingRecords or unitIds stay "unknown".
  const localTable = makeDataCheck("chk-local-csv", {
    declaredInputs: ["clinic-a.csv"],
    dataUnit: {
      unitIds: ["A1", "A2"],
      unitKind: "global",
      unitColumn: "patient_id",
      unitColumnByInput: { "clinic-a.csv": "patient_id" },
      inputHashes: ["3".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["clinic-a"],
      rowFingerprintCounts: { ["r".repeat(64)]: 5 },
    },
    lastRun: {
      ...makeDataCheck("chk-local-csv").lastRun!,
      inputHashes: { "clinic-a.csv": "3".repeat(64) },
    },
  });
  const fetchedTable = makeDataCheck("chk-fetched-tsv", {
    origin: "fetched",
    declaredInputs: ["fetched/clinic-b.tsv"],
    dataUnit: {
      unitIds: ["B1", "B2"],
      unitKind: "global",
      unitColumn: "patient_id",
      unitColumnByInput: { "fetched/clinic-b.tsv": "patient_id" },
      inputHashes: ["4".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["clinic-b"],
      rowFingerprintCounts: { ["q".repeat(64)]: 4 },
    },
    lastRun: {
      ...makeDataCheck("chk-fetched-tsv").lastRun!,
      inputHashes: { "fetched/clinic-b.tsv": "4".repeat(64) },
    },
  });
  assert.equal(
    classifyDataRelation(
      localTable.dataUnit,
      fetchedTable.dataUnit,
      extractCheckRelationMeta(localTable),
      extractCheckRelationMeta(fetchedTable),
    ).relation,
    "unknown",
  );
  // With scientist-confirmed SourceSamplingRecords matching exact hashes + comparable non-overlapping unitIds -> disjoint.
  assert.equal(
    classifyDataRelation(
      localTable.dataUnit,
      fetchedTable.dataUnit,
      extractCheckRelationMeta(localTable),
      extractCheckRelationMeta(fetchedTable),
      {
        sourceSamplingRecords: {
          "clinic-a.csv": {
            sourceFile: "clinic-a.csv",
            sourceHash: "3".repeat(64),
            sampledPopulation: "Clinic A patients",
            sampleIdSystem: "patient_id",
            sampleIdColumn: "patient_id",
            cohortId: "clinic-a",
            confirmedBy: "scientist",
            confirmedAt: "2026-12-18T00:00:00Z",
          },
          "fetched/clinic-b.tsv": {
            sourceFile: "fetched/clinic-b.tsv",
            sourceHash: "4".repeat(64),
            sampledPopulation: "Clinic B patients",
            sampleIdSystem: "patient_id",
            sampleIdColumn: "patient_id",
            cohortId: "clinic-b",
            confirmedBy: "scientist",
            confirmedAt: "2026-12-18T00:00:00Z",
          },
        },
      },
    ).relation,
    "disjoint",
  );

  // 6. Overlapping row fingerprints on fetched table -> still overlapping!
  const fetchedTableOverlap = makeDataCheck("chk-fetched-overlap", {
    origin: "fetched",
    declaredInputs: ["fetched/overlap.tsv"],
    dataUnit: {
      unitIds: [],
      inputHashes: ["5".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["clinic-c"],
      rowFingerprintCounts: { ["r".repeat(64)]: 1, ["z".repeat(64)]: 3 },
    },
  });
  assert.equal(
    classifyDataRelation(
      localTable.dataUnit,
      fetchedTableOverlap.dataUnit,
      extractCheckRelationMeta(localTable),
      extractCheckRelationMeta(fetchedTableOverlap),
    ).relation,
    "overlapping",
  );

  // 7. Evaluator honors fetched-source tightening in K and refinedFrom anti-HARKing.
  const proj: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "fetched-eval",
    title: "Fetched Eval",
    question: "",
    scopeNotes: "",
    requireBreakItForReplication: false,
    claims: [
      makeClaim("clm-1", {
        evidence: [
          { checkId: "chk-local-paper", role: "primary" },
          { checkId: "chk-fetched-paper", role: "replication" },
        ],
      }),
    ],
    checks: {
      "chk-local-paper": localPaper,
      "chk-fetched-paper": fetchedPaperNoAcc,
    },
    trackedChanges: [],
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
  };
  const evalProj = evaluateProject(proj);
  assert.equal(evalProj.claims[0]?.predicates.K, 1);
  assert.equal(evalProj.claims[0]?.hasUnknownIndependence, true);
  assert.equal(evalProj.claims[0]?.primaryStatus, "observed");
});

test("evaluator.ts: passage disagreement requires >=2 distinct source files and never fires on two excerpts from the same paper", () => {
  const supPassageA = makePassageCheck("chk-p-sup-a", {
    role: "context",
    verdict: "supports",
    declaredInputs: ["paper-a.pdf"],
    dataUnit: { unitIds: [], inputHashes: ["a".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    passage: { sourceFile: "paper-a.pdf", sourceHash: "a".repeat(64), page: 2, quote: "Supports on page 2." },
  });
  const conPassageSamePaper = makePassageCheck("chk-p-con-a", {
    role: "context",
    verdict: "contradicts",
    declaredInputs: ["paper-a.pdf"],
    dataUnit: { unitIds: [], inputHashes: ["a".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    passage: { sourceFile: "paper-a.pdf", sourceHash: "a".repeat(64), page: 7, quote: "Nuance on page 7." },
  });
  const conPassageDupHash = makePassageCheck("chk-p-con-dup", {
    role: "context",
    verdict: "contradicts",
    declaredInputs: ["fetched/paper-a-copy.pdf"],
    dataUnit: { unitIds: [], inputHashes: ["a".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    passage: { sourceFile: "fetched/paper-a-copy.pdf", sourceHash: "a".repeat(64), page: 7, quote: "Same PDF bytes." },
  });
  const conPassageB = makePassageCheck("chk-p-con-b", {
    role: "context",
    verdict: "contradicts",
    declaredInputs: ["paper-b.pdf"],
    dataUnit: { unitIds: [], inputHashes: ["b".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
    passage: { sourceFile: "paper-b.pdf", sourceHash: "b".repeat(64), page: 4, quote: "Opposite finding in paper B." },
  });

  const project: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "passage-disagree",
    title: "Papers Only",
    question: "",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [
      makeClaim("clm-reported", {
        evidence: [{ checkId: "chk-p-sup-a", role: "primary" }],
      }),
      makeClaim("clm-same-paper", {
        evidence: [
          { checkId: "chk-p-sup-a", role: "primary" },
          { checkId: "chk-p-con-a", role: "primary" },
        ],
      }),
      makeClaim("clm-same-hash-copy", {
        evidence: [
          { checkId: "chk-p-sup-a", role: "primary" },
          { checkId: "chk-p-con-dup", role: "primary" },
        ],
      }),
      makeClaim("clm-disagree", {
        evidence: [
          { checkId: "chk-p-sup-a", role: "primary" },
          { checkId: "chk-p-con-b", role: "primary" },
        ],
      }),
    ],
    checks: {
      "chk-p-sup-a": supPassageA,
      "chk-p-con-a": conPassageSamePaper,
      "chk-p-con-dup": conPassageDupHash,
      "chk-p-con-b": conPassageB,
    },
    trackedChanges: [],
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
  };

  const evaluated = evaluateProject(project);
  const reported = evaluated.claims.find((c) => c.claim.id === "clm-reported")!;
  const samePaper = evaluated.claims.find((c) => c.claim.id === "clm-same-paper")!;
  const sameHashCopy = evaluated.claims.find((c) => c.claim.id === "clm-same-hash-copy")!;
  const disagree = evaluated.claims.find((c) => c.claim.id === "clm-disagree")!;

  assert.equal(reported.primaryStatus, "observed");
  assert.equal(reported.supportMode, "reported");
  assert.equal(reported.hasPassageDisagreement, false);
  assert.deepEqual(reported.supportingPassageCheckIds, ["chk-p-sup-a"]);
  assert.equal(reported.contradictingPassageCheckIds, undefined);

  // Astra M15: two excerpts from the same single paper (or same PDF hash) NEVER trigger hasPassageDisagreement!
  assert.equal(samePaper.hasPassageDisagreement, false);
  assert.equal(sameHashCopy.hasPassageDisagreement, false);

  // Two distinct papers DO trigger hasPassageDisagreement while preserving Papers disagree precedence.
  assert.equal(disagree.primaryStatus, "untested");
  assert.equal(disagree.hasPassageDisagreement, true);
  assert.equal(disagree.hasPapersDisagree, true);
  assert.deepEqual(disagree.supportingPassageCheckIds, ["chk-p-sup-a"]);
  assert.deepEqual(disagree.contradictingPassageCheckIds, ["chk-p-con-b"]);
});

test("snapshot.ts: per-run Undo restores project/claims/fetchedSources, removes sessionFetchedFiles safely, and ignores search-state", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v131-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createProjectFolder(dir, {
    id: "snap-v131",
    title: "Snap Test",
    question: "",
    overviewSummary: "Initial overview.",
  });

  // Pre-existing local file, pre-existing fetched file, and work/v2-search-state.json.
  const localFile = path.join(dir, "sources", "user-data.csv");
  const priorFetchedFile = path.join(dir, "sources", "fetched", "prior-paper.pdf");
  const searchStatePath = path.join(dir, "work", "v2-search-state.json");
  await mkdir(path.join(dir, "sources", "fetched"), { recursive: true });
  await mkdir(path.join(dir, "work"), { recursive: true });
  await writeFile(localFile, "id,val\n1,10\n", "utf8");
  await writeFile(priorFetchedFile, "%PDF-1.4 prior\n", "utf8");
  await writeFile(searchStatePath, JSON.stringify({ allowWebSearch: true, blockedUrls: ["https://bad.test"] }), "utf8");

  // 1. Start snapshot for a non-full-auto runKind ("search").
  const snap = await createFullAutoSnapshot(dir, "run-search-1", { runKind: "search" });

  // Simulate run adding a fetched file, a check, and updating project metadata.
  const newFetchedFile = path.join(dir, "sources", "fetched", "new-paper.pdf");
  await writeFile(newFetchedFile, "%PDF-1.4 new\n", "utf8");
  const newCheck = makeDataCheck("chk-search-1", {
    origin: "fetched",
    declaredInputs: ["fetched/new-paper.pdf"],
  });
  await writeCheckFiles(dir, newCheck, { script: "print(1)\n", params: {} });

  const afterRunProject = updateProjectMeta(
    {
      ...(await readProject(dir)),
      checks: { [newCheck.id]: newCheck },
    },
    {
      answerSummary: "Updated after search run.",
      fetchedSources: [makeFetchedRecord({ relPath: "fetched/new-paper.pdf" })],
    },
  );
  await writeProject(dir, afterRunProject);

  await finalizeFullAutoSnapshot(dir, snap.snapshotId, {
    sessionFetchedFiles: ["fetched/new-paper.pdf"],
  });

  // Updating work/v2-search-state.json MUST NOT invalidate Undo!
  await writeFile(
    searchStatePath,
    JSON.stringify({ allowWebSearch: false, blockedUrls: ["https://bad.test", "https://another.test"] }),
    "utf8",
  );

  const latest = await getLatestUndoableSnapshot(dir);
  assert.equal(latest?.snapshotId, snap.snapshotId);
  assert.equal(latest?.runKind, "search");

  // Undo restores project.json, removes new check & new fetched file, keeps local & prior fetched & search-state.
  const undone = await undoFullAutoSnapshot(dir, snap.snapshotId);
  assert.deepEqual(undone.restoredChecksRemoved, ["chk-search-1"]);
  assert.deepEqual(undone.restoredFetchedFilesRemoved, ["fetched/new-paper.pdf"]);

  const restored = await readProject(dir);
  assert.equal(restored.overviewSummary, "Initial overview.");
  assert.equal(restored.answerSummary, undefined);
  assert.equal(restored.fetchedSources, undefined);
  assert.deepEqual(Object.keys(restored.checks), []);

  // Verify filesystem side effects.
  await assert.rejects(() => access(newFetchedFile));
  await access(localFile);
  await access(priorFetchedFile);
  const searchStateAfterUndo = JSON.parse(await readFile(searchStatePath, "utf8"));
  assert.equal(searchStateAfterUndo.allowWebSearch, false);
  assert.equal(searchStateAfterUndo.blockedUrls.length, 2);

  // 2. Subsequent user edit blocks Undo with SnapshotStaleError.
  const snap2 = await createFullAutoSnapshot(dir, "run-intake-2", { runKind: "intake" });
  await finalizeFullAutoSnapshot(dir, snap2.snapshotId);
  const edited = updateProjectMeta(await readProject(dir), { question: "User edited question?" });
  await writeProject(dir, edited);
  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snap2.snapshotId), SnapshotStaleError);

  // 3. Safety guard: rejects traversal / non-fetched paths in finalize and refuses symlinks in undo.
  const snap3 = await createFullAutoSnapshot(dir, "run-sec-3", { runKind: "search" });
  await assert.rejects(
    () => finalizeFullAutoSnapshot(dir, snap3.snapshotId, { sessionFetchedFiles: ["user-data.csv"] }),
    /must be a relative path inside "fetched\/"/,
  );
  await assert.rejects(
    () => finalizeFullAutoSnapshot(dir, snap3.snapshotId, { sessionFetchedFiles: ["fetched/../user-data.csv"] }),
    /unsafe path segment/,
  );

  // Symlink inside sources/fetched/ pointing to user's local file MUST fail finalization (Astra M9)
  // rather than silently finalizing an unverified deletion target, and NEVER touch user's local file.
  const symlinkPath = path.join(dir, "sources", "fetched", "evil-link.csv");
  await symlink(localFile, symlinkPath);
  await assert.rejects(
    () => finalizeFullAutoSnapshot(dir, snap3.snapshotId, { sessionFetchedFiles: ["fetched/evil-link.csv"] }),
    /symlinks are not allowed/,
  );
  await access(localFile);
  assert.equal(await readFile(localFile, "utf8"), "id,val\n1,10\n");
  await rm(symlinkPath, { force: true });
  await discardUnfinalizedSnapshot(dir, snap3.snapshotId);

  // 4. Astra M1: createFullAutoSnapshot MUST NOT consume older valid snapshot; discardUnfinalizedSnapshot deletes ONLY itself!
  const snapValid = await createFullAutoSnapshot(dir, "run-valid-4", { runKind: "intake" });
  const editedForValid = updateProjectMeta(await readProject(dir), { overviewSummary: "Valid run overview." });
  await writeProject(dir, editedForValid);
  await finalizeFullAutoSnapshot(dir, snapValid.snapshotId);
  assert.equal((await getLatestUndoableSnapshot(dir))?.snapshotId, snapValid.snapshotId);

  const snapFailedLaunch = await createFullAutoSnapshot(dir, "run-failed-5", { runKind: "search" });
  // While unfinalized, discardUnfinalizedSnapshot removes ONLY snapFailedLaunch and preserves snapValid!
  assert.equal(await discardUnfinalizedSnapshot(dir, snapValid.snapshotId), false);
  assert.equal(await discardUnfinalizedSnapshot(dir, snapFailedLaunch.snapshotId), true);
  assert.equal((await getLatestUndoableSnapshot(dir))?.snapshotId, snapValid.snapshotId);

  // 5. Astra M9: modifying a sessionFetchedFile after finalization blocks Undo with SnapshotStaleError without deleting it!
  const snapHash = await createFullAutoSnapshot(dir, "run-hash-6", { runKind: "search" });
  const fetchedToModify = path.join(dir, "sources", "fetched", "user-edited.tsv");
  await writeFile(fetchedToModify, "k\tv\n1\t10\n", "utf8");
  const projAfterFetch = updateProjectMeta(await readProject(dir), { answerSummary: "Fetched table summary." });
  await writeProject(dir, projAfterFetch);
  await finalizeFullAutoSnapshot(dir, snapHash.snapshotId, { sessionFetchedFiles: ["fetched/user-edited.tsv"] });
  // User edits the fetched file after run finished.
  await writeFile(fetchedToModify, "k\tv\n1\t999\n", "utf8");
  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snapHash.snapshotId), SnapshotStaleError);
  assert.equal(await readFile(fetchedToModify, "utf8"), "k\tv\n1\t999\n");
  assert.equal((await readProject(dir)).answerSummary, "Fetched table summary.");

  // 6. Astra M9: symlinked checks/<checkId> aborts undo BEFORE writing project.json or deleting symlink target!
  const snapCheckSym = await createFullAutoSnapshot(dir, "run-check-sym-7", { runKind: "search" });
  const innocentDir = path.join(dir, "sources", "innocent-dir");
  await mkdir(innocentDir, { recursive: true });
  await writeFile(path.join(innocentDir, "keep.txt"), "precious", "utf8");
  const realCheckDir = path.join(dir, "checks", "chk-sym-target");
  await mkdir(realCheckDir, { recursive: true });
  await writeFile(path.join(realCheckDir, "check.json"), JSON.stringify(makeDataCheck("chk-sym-target")), "utf8");
  const projBeforeSymUndo = updateProjectMeta(await readProject(dir), { answerSummary: "Before symlink swap." });
  await writeProject(dir, projBeforeSymUndo);
  await finalizeFullAutoSnapshot(dir, snapCheckSym.snapshotId);
  // Swap checks/chk-sym-target with a symlink pointing to sources/innocent-dir.
  await rm(realCheckDir, { recursive: true, force: true });
  await symlink(innocentDir, realCheckDir);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snapCheckSym.snapshotId), /symlinks are not allowed/);
  // Neither project.json nor innocent-dir was touched!
  assert.equal(await readFile(path.join(innocentDir, "keep.txt"), "utf8"), "precious");
  assert.equal((await readProject(dir)).answerSummary, "Before symlink swap.");
});

test("R2-A live-values.ts (Fable M1): Python-style format specifiers (+, ',', .0-.6, f, %, d, g, s)", () => {
  const chk = makeDataCheck("chk-fmt", {
    result: {
      verdict: "supports",
      summary: "Formatting metrics",
      metrics: {
        pos: 12345.678,
        neg: -12345.678,
        zero: 0,
        smallNeg: -0.001,
        frac: 0.145,
        pctNeg: -0.0525,
        count: 42.6,
        tiny: 0.00001234,
        huge: 1234567,
        label: "WT-ctrl",
        flag: true,
      },
      table: {
        keyColumn: "row",
        columns: ["row", "delta", "rate", "name"],
        rows: [{ row: "r1", delta: 1234.56, rate: 0.255, name: "cohort-A" }],
      },
    },
  });
  const checks = { [chk.id]: chk };

  const rendered = formatTextWithLiveValues(
    [
      "f0={{chk-fmt:pos:.0f}}",
      "plusF2={{chk-fmt:pos:+.2f}}",
      "negPlusF2={{chk-fmt:neg:+.2f}}",
      "zeroPlus={{chk-fmt:zero:+.2f}}",
      "smallNegPlus={{chk-fmt:smallNeg:+.1f}}",
      "commaF0={{chk-fmt:pos:,.0f}}",
      "plusCommaF2={{chk-fmt:pos:+,.2f}}",
      "pct0={{chk-fmt:frac:.0%}}",
      "pct1={{chk-fmt:frac:.1%}}",
      "plusPct1={{chk-fmt:frac:+.1%}}",
      "negPct1={{chk-fmt:pctNeg:+.1%}}",
      "intD={{chk-fmt:count:d}}",
      "commaIntD={{chk-fmt:pos:+,.0f}}|{{chk-fmt:pos:+,d}}",
      "gen={{chk-fmt:tiny:g}}|{{chk-fmt:huge:g}}|{{chk-fmt:pos:+.3g}}",
      "str={{chk-fmt:label:s}}|{{chk-fmt:flag:s}}|{{chk-fmt:count:s}}",
      "tbl={{chk-fmt:table[r1].delta:+,.1f}}|{{chk-fmt:table[r1].rate:+.1%}}|{{chk-fmt:table[r1].name:s}}",
    ].join(" "),
    checks,
  );
  assert.equal(rendered.hasBrokenRefs, false, `Unexpected broken refs: ${rendered.brokenRefs.join(", ")}`);
  assert.equal(
    rendered.renderedText,
    [
      "f0=12346",
      "plusF2=+12345.68",
      "negPlusF2=-12345.68",
      "zeroPlus=+0.00",
      "smallNegPlus=0.0",
      "commaF0=12,346",
      "plusCommaF2=+12,345.68",
      "pct0=15%",
      "pct1=14.5%",
      "plusPct1=+14.5%",
      "negPct1=-5.3%",
      "intD=43",
      "commaIntD=+12,346|+12,346",
      "gen=1.234e-5|1.23457e+6|+1.23e+4",
      "str=WT-ctrl|true|42.6",
      "tbl=+1,234.6|+25.5%|cohort-A",
    ].join(" "),
  );

  // Direct formatNumericValue helper and malformed/non-numeric checks.
  assert.equal(formatNumericValue(0.145, { type: "%", precision: 0 }), "15%");
  const badParsed = parseValueRefs("{{chk-fmt:pos:.7%}} {{chk-fmt:pos:.0g}} {{chk-fmt:pos:.7g}} {{chk-fmt:pos:xyz}}");
  assert.equal(badParsed.refs.length, 0);
  assert.equal(badParsed.malformedRefs.length, 4);
  assert.match(badParsed.malformedRefs[0]!.reason, /outside allowed range/);

  // Numeric format on a string metric must fail cleanly (not render as string).
  const badType = resolveClaimText(
    makeClaim("clm-bad-type", {
      text: "Bad={{chk-fmt:label:+.2f}}",
      evidence: [{ checkId: "chk-fmt", role: "primary" }],
    }),
    checks,
    new Set(),
  );
  assert.deepEqual(badType.brokenRefs, ["{{chk-fmt:label:+.2f}}"]);
});

test("R2-A tracked-changes.ts (Astra M10/M15/M17 + Fable M1): causal ordering, stale check conflict, retiredKind, and needsDataClearedCheckIds", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-r2a-tc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const chk1 = makeDataCheck("chk-1", {
    result: {
      verdict: "supports",
      summary: "Needs follow-up",
      metrics: { delta: 12.345 },
      needsData: "Need longitudinal assay from chk-1",
    },
  });
  const chk2 = makeDataCheck("chk-2", {
    result: {
      verdict: "supports",
      summary: "No gap on chk-2",
      metrics: { beta: 3.14 },
    },
  });
  const chkContra = makeDataCheck("chk-contra", {
    verdict: "contradicts",
    result: { verdict: "contradicts", summary: "Refuted", metrics: { delta: -4 } },
  });

  let proj = await createProjectFolder(dir, {
    id: "r2a-tc",
    title: "R2-A Tracked Changes",
    question: "What causes the effect?",
    checks: { "chk-1": chk1, "chk-2": chk2, "chk-contra": chkContra },
    claims: [
      makeClaim("clm-gap", {
        text: "Initial gap claim.",
        evidence: [
          { checkId: "chk-1", role: "primary" },
          { checkId: "chk-2", role: "replication" },
        ],
        needsData: "Need longitudinal assay",
        reviewState: "unreviewed",
      }),
      makeClaim("clm-contra", {
        text: "Contradicted claim.",
        evidence: [{ checkId: "chk-contra", role: "primary" }],
        reviewState: "unreviewed",
      }),
      makeClaim("clm-dismiss-me", {
        text: "Dismissable claim.",
        evidence: [{ checkId: "chk-1", role: "primary" }],
      }),
    ],
  });

  // 1. Causal explanation proposed BEFORE its standalone parent finding:
  //    (a) Valid parent finding -> parent accepted first, then causal explanation accepted!
  //    (b) Rejected parent finding (broken ref) -> dependent causal explanation cleanly auto-rejected!
  proj = proposeChange(
    proj,
    {
      id: "chg-exp-ok",
      kind: "add-claim",
      claimId: "clm-exp-ok",
      proposedText: "Mechanism M explains the valid finding.",
      proposedExplainsClaimId: "clm-finding-ok",
      reason: "Causal explanation proposed before parent in array",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-finding-ok",
      kind: "add-claim",
      claimId: "clm-finding-ok",
      proposedText: "Effect is {{chk-1:delta:+.1f}}.",
      proposedEvidence: [{ checkId: "chk-1", role: "primary" }],
      reason: "Standalone finding",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-exp-orphan",
      kind: "add-claim",
      claimId: "clm-exp-orphan",
      proposedText: "Mechanism X explains the broken finding.",
      proposedExplainsClaimId: "clm-finding-broken",
      reason: "Dependent on broken parent",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-finding-broken",
      kind: "add-claim",
      claimId: "clm-finding-broken",
      proposedText: "Broken {{chk-1:missing_metric:.1f}}.",
      proposedEvidence: [{ checkId: "chk-1", role: "primary" }],
      reason: "Broken parent finding",
    },
    "agent",
  );
  // Clear needsData on clm-gap without substantive text rewrite (should record chk-1 in needsDataClearedCheckIds, not chk-2).
  proj = proposeChange(
    proj,
    {
      id: "chg-clear-needs",
      kind: "reword-claim",
      claimId: "clm-gap",
      proposedText: "Initial gap claim.",
      proposedNeedsData: "",
      reason: "Gap resolved",
    },
    "agent",
  );
  // Retire contradicted claim -> retiredKind = "contradicted".
  proj = proposeChange(
    proj,
    {
      id: "chg-retire-contra",
      kind: "retire-claim",
      claimId: "clm-contra",
      reason: "Refuted by primary check",
    },
    "agent",
  );

  const policyRes = applyDirectRunPolicy(proj, evaluateProject(proj), { nowIso: "2026-12-19T01:00:00Z" });
  assert.deepEqual(policyRes.acceptedChangeIds, [
    "chg-finding-ok",
    "chg-exp-ok",
    "chg-clear-needs",
    "chg-retire-contra",
  ]);
  assert.deepEqual(policyRes.rejectedUnresolvedIds, ["chg-finding-broken"]);
  assert.deepEqual(policyRes.rejectedPolicyIds, ["chg-exp-orphan"]);

  const orphanChg = policyRes.project.trackedChanges.find((c) => c.id === "chg-exp-orphan");
  assert.equal(orphanChg?.status, "rejected");
  assert.equal(orphanChg?.resolutionNote, "Explained finding was not accepted");
  assert.equal(orphanChg?.resolvedBy, "full-auto");

  // Astra M17: needsData cleared and linked check with result.needsData recorded in needsDataClearedCheckIds!
  const clearedGap = policyRes.project.claims.find((c) => c.id === "clm-gap");
  assert.equal(clearedGap?.needsData, undefined);
  assert.deepEqual(clearedGap?.needsDataClearedCheckIds, ["chk-1"]);

  // Later setting non-empty proposedNeedsData keeps claim.needsData set.
  let nextProj = proposeChange(
    policyRes.project,
    {
      id: "chg-reset-needs",
      kind: "reword-claim",
      claimId: "clm-gap",
      proposedText: "Re-opened gap claim.",
      proposedNeedsData: "Need new time-series measurement",
      reason: "New gap discovered",
    },
    "agent",
  );
  nextProj = acceptChange(nextProj, "chg-reset-needs", "scientist");
  assert.equal(nextProj.claims.find((c) => c.id === "clm-gap")?.needsData, "Need new time-series measurement");

  // Astra M15: retire-claim -> retiredKind="contradicted", dismissClaim -> retiredKind="dismissed".
  assert.equal(nextProj.claims.find((c) => c.id === "clm-contra")?.retiredKind, "contradicted");
  nextProj = dismissClaim(nextProj, "clm-dismiss-me", "Out of scope", "scientist", "2026-12-19T01:10:00Z");
  assert.equal(nextProj.claims.find((c) => c.id === "clm-dismiss-me")?.retiredKind, "dismissed");

  // Round-trip persistence through writeProject/readProject with retiredKind & needsDataClearedCheckIds!
  await writeProject(dir, nextProj);
  const reloaded = await readProject(dir);
  assert.equal(reloaded.claims.find((c) => c.id === "clm-contra")?.retiredKind, "contradicted");
  assert.equal(reloaded.claims.find((c) => c.id === "clm-dismiss-me")?.retiredKind, "dismissed");
  assert.deepEqual(reloaded.claims.find((c) => c.id === "clm-gap")?.needsDataClearedCheckIds, ["chk-1"]);

  // Validation rejects invalid retiredKind, retiredKind without retiredAt, and invalid needsDataClearedCheckIds.
  assert.throws(
    () =>
      validateClaim(
        makeClaim("clm-bad-rk", {
          retiredAt: "2026-12-19T00:00:00Z",
          retiredReason: "bad",
          retiredKind: "bogus" as ClaimRetiredKind,
        }),
      ),
    /retiredKind/,
  );
  assert.throws(
    () => validateClaim(makeClaim("clm-rk-no-ret", { retiredKind: "source-removed" })),
    /requires retiredAt/,
  );
  assert.throws(
    () => validateClaim(makeClaim("clm-bad-ndc", { needsDataClearedCheckIds: ["BAD ID"] })),
    /needsDataClearedCheckIds/,
  );

  // 2. Manual acceptChange rejects missing explainsClaimId with TrackedChangeConflictError.
  let conflictProj = proposeChange(
    reloaded,
    {
      id: "chg-manual-orphan-exp",
      kind: "add-claim",
      claimId: "clm-manual-orphan",
      proposedText: "Hypothesis explaining unaccepted finding.",
      proposedExplainsClaimId: "clm-not-yet-accepted",
      reason: "Test conflict",
    },
    "agent",
  );
  assert.throws(
    () => acceptChange(conflictProj, "chg-manual-orphan-exp", "scientist"),
    (err: unknown) =>
      err instanceof TrackedChangeConflictError &&
      err.message === "The finding this hypothesis explains has not been accepted yet.",
  );

  // 3. acceptChange & acceptChangeForFullAuto honor options.staleCheckIds with TrackedChangeConflictError!
  conflictProj = proposeChange(
    conflictProj,
    {
      id: "chg-stale-ref",
      kind: "add-claim",
      claimId: "clm-stale-ref",
      proposedText: "Effect {{chk-1:delta:.1f}}.",
      proposedEvidence: [{ checkId: "chk-1", role: "primary" }],
      reason: "Ref to externally stale check",
    },
    "agent",
  );
  assert.throws(
    () =>
      acceptChange(conflictProj, "chg-stale-ref", "scientist", undefined, {
        staleCheckIds: new Set(["chk-1"]),
      }),
    (err: unknown) => err instanceof TrackedChangeConflictError && /stale/i.test(err.message),
  );
  assert.throws(
    () =>
      acceptChangeForFullAuto(conflictProj, "chg-stale-ref", evaluateProject(conflictProj), undefined, {
        staleCheckIds: new Set(["chk-1"]),
      }),
    (err: unknown) => err instanceof TrackedChangeConflictError && /stale/i.test(err.message),
  );
});

test("R2-A snapshot.ts (Astra M1/M9 + Fable M2): inspectRunDiskDelta and strict pre-undo hash enforcement", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-r2a-snap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createProjectFolder(dir, {
    id: "r2a-snap",
    title: "R2-A Snapshot",
    question: "Does it undo strictly?",
  });

  // 1. inspectRunDiskDelta detects no-op vs disk mutations across snapshotId, CreatedFullAutoSnapshot, and record.
  const snap = await createFullAutoSnapshot(dir, "run-delta-1", { runKind: "search" });
  const initialDelta = await inspectRunDiskDelta(dir, snap);
  assert.deepEqual(initialDelta, {
    hasDiskDelta: false,
    consumed: false,
    createdCheckIds: [],
    addedFetchedFiles: [],
  });

  // Add a check and a fetched file.
  const chk = makeDataCheck("chk-delta-1");
  await writeCheckFiles(dir, chk, { script: "print(1)\n", params: {} });
  await mkdir(path.join(dir, "sources", "fetched"), { recursive: true });
  const fetchedPath = path.join(dir, "sources", "fetched", "delta-paper.pdf");
  await writeFile(fetchedPath, "%PDF-1.4 delta\n", "utf8");

  const mutatedDelta = await inspectRunDiskDelta(dir, snap.snapshotId);
  assert.equal(mutatedDelta.hasDiskDelta, true);
  assert.equal(mutatedDelta.consumed, false);
  assert.deepEqual(mutatedDelta.createdCheckIds, ["chk-delta-1"]);
  assert.deepEqual(mutatedDelta.addedFetchedFiles, ["fetched/delta-paper.pdf"]);

  const snapRecord = JSON.parse(await readFile(snap.snapshotPath, "utf8"));
  const deltaFromRecord = await inspectRunDiskDelta(dir, snapRecord);
  assert.deepEqual(deltaFromRecord, mutatedDelta);

  await finalizeFullAutoSnapshot(dir, snap.snapshotId, { sessionFetchedFiles: ["fetched/delta-paper.pdf"] });

  // 2. Astra M9: missing hash in finalized snapshot JSON MUST block getLatestUndoableSnapshot AND undoFullAutoSnapshot!
  const finalizedJson = JSON.parse(await readFile(snap.snapshotPath, "utf8"));
  const withoutCheckHash = { ...finalizedJson };
  delete withoutCheckHash.sessionCreatedCheckHashes;
  await writeFile(snap.snapshotPath, JSON.stringify(withoutCheckHash, null, 2), "utf8");

  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snap.snapshotId), SnapshotStaleError);
  // Check directory and fetched file were NOT deleted!
  await access(path.join(dir, "checks", "chk-delta-1", "check.json"));
  await access(fetchedPath);

  // Restore check hash but remove fetched file hash -> MUST ALSO throw SnapshotStaleError!
  const withoutFetchedHash = { ...finalizedJson };
  delete withoutFetchedHash.sessionFetchedFileHashes;
  await writeFile(snap.snapshotPath, JSON.stringify(withoutFetchedHash, null, 2), "utf8");

  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snap.snapshotId), SnapshotStaleError);
  await access(fetchedPath);

  // Restore full hashes -> Undo succeeds cleanly and removes both.
  await writeFile(snap.snapshotPath, JSON.stringify(finalizedJson, null, 2), "utf8");
  const undone = await undoFullAutoSnapshot(dir, snap.snapshotId);
  assert.deepEqual(undone.restoredChecksRemoved, ["chk-delta-1"]);
  assert.deepEqual(undone.restoredFetchedFilesRemoved, ["fetched/delta-paper.pdf"]);

  // After consumption, inspectRunDiskDelta reports consumed: true, hasDiskDelta: false.
  const consumedDelta = await inspectRunDiskDelta(dir, snap.snapshotId);
  assert.equal(consumedDelta.consumed, true);
  assert.equal(consumedDelta.hasDiskDelta, false);

  // 3. Astra M9: symlinked check.json fails finalizeFullAutoSnapshot loudly (never swallowed!).
  const snapBadCheck = await createFullAutoSnapshot(dir, "run-bad-check", { runKind: "search" });
  const badCheckDir = path.join(dir, "checks", "chk-bad-sym");
  await mkdir(badCheckDir, { recursive: true });
  await symlink(path.join(dir, "project.json"), path.join(badCheckDir, "check.json"));
  await assert.rejects(() => finalizeFullAutoSnapshot(dir, snapBadCheck.snapshotId), /must not be a symlink/);
});

test("R3-A Astra M9: editing script.py or params.json inside a check with check.json triggers SnapshotStaleError and preserves edited files", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-r3a-m9-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createProjectFolder(dir, {
    id: "r3a-m9",
    title: "R3-A M9 Full Check Dir Fingerprint",
    question: "Does Undo protect edited script.py and params.json?",
  });

  const snap = await createFullAutoSnapshot(dir, "run-r3a-m9", { runKind: "full-auto" });
  const chk = makeDataCheck("chk-r3a-m9");
  await writeCheckFiles(dir, chk, { script: "print('original')\n", params: { threshold: 0.05 } });
  const outDir = path.join(dir, "checks", "chk-r3a-m9", "out");
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "result.json"), JSON.stringify({ verdict: "supports", metrics: { delta: 1.5 } }), "utf8");

  await finalizeFullAutoSnapshot(dir, snap.snapshotId);

  // Confirm check.json exists alongside script.py, params.json, and out/result.json.
  const scriptPath = path.join(dir, "checks", "chk-r3a-m9", "script.py");
  const paramsPath = path.join(dir, "checks", "chk-r3a-m9", "params.json");
  await access(path.join(dir, "checks", "chk-r3a-m9", "check.json"));

  // 1. Edit script.py while leaving check.json completely untouched -> MUST throw SnapshotStaleError and preserve script.py!
  const editedScript = "print('scientist-edited-script')\n";
  await writeFile(scriptPath, editedScript, "utf8");
  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snap.snapshotId), SnapshotStaleError);
  assert.equal(await readFile(scriptPath, "utf8"), editedScript);

  // 2. Restore script.py, then edit params.json while leaving check.json untouched -> MUST throw SnapshotStaleError and preserve params.json!
  await writeFile(scriptPath, "print('original')\n", "utf8");
  const editedParams = JSON.stringify({ threshold: 0.01 }, null, 2) + "\n";
  await writeFile(paramsPath, editedParams, "utf8");
  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snap.snapshotId), SnapshotStaleError);
  assert.equal(await readFile(paramsPath, "utf8"), editedParams);

  // 3. Restore params.json, then place a symlink inside out/ -> MUST refuse undo and leave check directory untouched!
  await writeFile(paramsPath, JSON.stringify({ threshold: 0.05 }, null, 2) + "\n", "utf8");
  const outLink = path.join(outDir, "evil-link");
  await symlink(path.join(dir, "project.json"), outLink);
  assert.equal(await getLatestUndoableSnapshot(dir), undefined);
  await assert.rejects(() => undoFullAutoSnapshot(dir, snap.snapshotId), /must not be a symlink/);
  await access(scriptPath);

  // 4. Remove symlink -> exact match restored, undo succeeds cleanly!
  await rm(outLink, { force: true });
  assert.equal((await getLatestUndoableSnapshot(dir))?.snapshotId, snap.snapshotId);
  const undone = await undoFullAutoSnapshot(dir, snap.snapshotId);
  assert.deepEqual(undone.restoredChecksRemoved, ["chk-r3a-m9"]);
});
