import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evaluateCheckFreshness, evaluateProject } from "../../src/v2/evaluator.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  normalizeCheckResultPayload,
  readOnDiskCheckHashes,
  readProject,
  sha256Text,
  validateCheck,
  validateProject,
  writeCheckFiles,
  writeProject,
} from "../../src/v2/store.ts";
import {
  acceptChange,
  acceptChangeForFullAuto,
  appendAgentCheck,
  computeBriefingDiff,
  confirmClaim,
  detachEvidence,
  isFullAutoAcceptable,
  proposeChange,
  rejectChange,
} from "../../src/v2/tracked-changes.ts";
import type { Check, Claim, DataUnit, DraftProject, TrackedChange } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

function makeDataUnit(overrides: Partial<DataUnit> = {}): DataUnit {
  return {
    unitIds: [],
    inputHashes: [],
    derivedFromHashes: [],
    cohortIds: [],
    rowFingerprintCounts: {},
    ...overrides,
  };
}

function makeDataCheck(id: string, overrides: Partial<Check> = {}): Check {
  const verdict = overrides.verdict ?? "supports";
  const resultVerdict = verdict === "stale" ? "supports" : verdict;
  const inputHash = sha256Text(`input-${id}`);
  const effectiveDataUnit =
    overrides.dataUnit ??
    makeDataUnit({
      inputHashes: [inputHash],
      rowFingerprintCounts: { [sha256Text(`row-${id}`)]: 1 },
    });
  const defaultInputHashes: Record<string, string> = {};
  effectiveDataUnit.inputHashes.forEach((h, idx) => {
    defaultInputHashes[idx === 0 ? `${id}.csv` : `${id}-${idx}.csv`] = h;
  });
  return {
    id,
    kind: "data",
    title: `Check ${id}`,
    role: "primary",
    verdict,
    summary: `Summary for ${id}`,
    dataUnit: effectiveDataUnit,
    declaredInputs: Object.keys(defaultInputHashes),
    result:
      verdict === "failed"
        ? undefined
        : {
            verdict: resultVerdict,
            summary: `Result summary for ${id}`,
            metrics: { effect: 1.5 },
          },
    lastRun: {
      command: "python3",
      args: ["script.py", "--params", "params.json", "--out", "out"],
      pythonVersion: "3.12.0",
      scriptHash: sha256Text(`script-${id}`),
      paramsHash: sha256Text(`params-${id}`),
      inputHashes: defaultInputHashes,
      resultHash: verdict === "failed" ? "" : sha256Text(`result-${id}`),
      exitCode: verdict === "failed" ? 1 : 0,
      durationMs: 10,
      ranAt: "2026-12-18T00:00:00Z",
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

function makeClaim(id: string, overrides: Partial<Claim> = {}): Claim {
  return {
    id,
    text: `Claim ${id}`,
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

function makeProject(claims: Claim[], checks: Check[], overrides: Partial<DraftProject> = {}): DraftProject {
  const checkMap: Record<string, Check> = {};
  for (const c of checks) checkMap[c.id] = c;
  return {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "r2-proj",
    title: "Round 2 Core",
    question: "What explains the effect?",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims,
    checks: checkMap,
    trackedChanges: [],
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
    ...overrides,
  };
}

test("T1 backward compatibility: pre-T1 saved project folder loads unchanged", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-pre-t1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(path.join(dir, "sources"), { recursive: true });
  await mkdir(path.join(dir, "checks/chk-1"), { recursive: true });

  await writeFile(
    path.join(dir, "project.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "legacy-proj",
      title: "Legacy v2 Project",
      question: "Does legacy load?",
      scopeNotes: "Pre-T1 schema",
      requireBreakItForReplication: true,
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
    }),
  );

  await writeFile(
    path.join(dir, "claims.json"),
    JSON.stringify({
      schemaVersion: 1,
      claims: [
        {
          id: "clm-1",
          text: "Legacy claim.",
          evidence: [{ checkId: "chk-1", role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-10T00:00:00Z",
        },
      ],
      trackedChanges: [
        {
          id: "chg-1",
          kind: "reword-claim",
          claimId: "clm-1",
          proposedText: "Updated legacy claim.",
          reason: "Clarify wording",
          status: "pending",
          authoredBy: { actor: "agent", agentProgram: "codex" },
          createdAt: "2026-12-10T01:00:00Z",
        },
      ],
    }),
  );

  await writeFile(path.join(dir, "checks/chk-1/check.json"), JSON.stringify(makeDataCheck("chk-1")));

  const loaded = await readProject(dir);
  assert.equal(loaded.schemaVersion, 1);
  assert.equal(loaded.guidance, undefined);
  assert.equal(loaded.claims[0]?.reviewState, undefined);
  assert.equal(loaded.claims[0]?.retiredAt, undefined);
  assert.equal(loaded.checks["chk-1"]?.design, undefined);

  const evaluated = evaluateProject(loaded);
  assert.equal(evaluated.claims[0]?.primaryStatus, "observed");
  assert.equal(evaluated.pendingChanges.length, 1);
});

test("T1 schema persistence and validation: design, causal fields, guidance, envLockHash, and invalid payloads", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-t1-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const chkTwoGroup = makeDataCheck("chk-tg", {
    declaredInputs: ["growth.csv"],
    design: {
      input_csv: "growth.csv",
      value_column: "growth_rate",
      comparison: {
        kind: "two-group",
        condition_column: "treatment",
        group_a: "kx417",
        group_b: "vehicle",
        control_label: "vehicle",
      },
      unit_column: "plate_id",
      group_columns: ["site", "batch", "operator"],
    },
    result: {
      verdict: "inconclusive",
      summary: "Missing batch temperature log.",
      metrics: { delta: 0.1 },
      needsData: "Per-plate incubator temperature logs",
    },
    verdict: "inconclusive",
    lastRun: {
      ...makeDataCheck("chk-tg").lastRun!,
      envLockHash: sha256Text("requirements.lock"),
    },
  });

  const chkThreshold = makeDataCheck("chk-th", {
    declaredInputs: ["sub/reef.csv"],
    design: {
      input_csv: "sub/reef.csv",
      value_column: "bleach_pct",
      comparison: {
        kind: "threshold",
        threshold_column: "dhw",
        cutoff: 4.5,
      },
    },
  });

  const baseClaim = makeClaim("clm-obs", {
    text: "Growth increases under KX-417.",
    evidence: [{ checkId: "chk-th", role: "primary" }],
  });
  const causalClaim = makeClaim("clm-mech", {
    text: "Incubator drift explains the KX-417 growth difference.",
    explainsClaimId: "clm-obs",
    mechanismColumn: "incubator_temp",
    reviewState: "unreviewed",
  });
  const needsDataClaim = makeClaim("clm-needs", {
    text: "Shelf light gradient explains the KX-417 growth difference.",
    explainsClaimId: "clm-obs",
    needsData: "Calibrated thermometer trace per shelf",
    reviewState: "unreviewed",
  });
  const retiredClaim = makeClaim("clm-old", {
    text: "Old artifact hypothesis.",
    retiredAt: "2026-12-18T02:00:00Z",
    retiredReason: "Contradicted by second lab",
  });

  const project = await createProjectFolder(dir, {
    id: "t1-roundtrip",
    title: "T1 Roundtrip",
    question: "Does schema round-trip?",
    claims: [baseClaim, causalClaim, needsDataClaim, retiredClaim],
    checks: { "chk-tg": chkTwoGroup, "chk-th": chkThreshold },
    trackedChanges: [
      {
        id: "chg-1",
        kind: "add-claim",
        claimId: "clm-next",
        proposedText: "Nutrient depletion explains late-phase slowdown.",
        proposedExplainsClaimId: "clm-obs",
        proposedMechanismColumn: "media_lot",
        reason: "Proposed mechanistic rival",
        status: "rejected",
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-18T01:00:00Z",
        resolvedAt: "2026-12-18T01:05:00Z",
        resolutionNote: "Media lot was identical across all plates",
        resolvedBy: "scientist",
      },
    ],
    guidance: [
      {
        id: "g-1",
        text: "Focus on within-plate pairing before comparing labs.",
        claimId: "clm-obs",
        createdAt: "2026-12-18T00:30:00Z",
      },
    ],
  });

  await writeProject(dir, project);
  const reloaded = await readProject(dir);
  assert.deepEqual(reloaded, project);

  // T1 v1.4 schema persistence, validation, exit-0 failed rejection on writes (legacy read allowed), and tabular header/semicolon sniffing.
  const dirV14 = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-v14-schema-"));
  t.after(() => rm(dirV14, { recursive: true, force: true }));

  const chkV14 = makeDataCheck("chk-v14", {
    declaredInputs: ["study.csv"],
    evidenceSourceKind: "measured",
    targetCheckId: "chk-tg",
    targetCheckRunHash: "s:p:r",
    supersedesCheckId: "chk-old",
    supersedesMeta: { claimId: "clm-v14", role: "primary", kind: "data" },
    sourceRemovedFiles: ["removed.csv"],
    design: {
      input_csv: "study.csv",
      value_column: "y",
      comparison: { kind: "threshold", threshold_column: "x", cutoff: 5, cutoff_param: "depth_cutoff" },
      estimand: "mean-difference",
      claimAssertion: "effect",
      visit_column: "visit_id",
      block_column: "block_id",
      low_operator: "le",
    },
    lastRun: {
      ...makeDataCheck("chk-v14").lastRun!,
      inputHashes: { "study.csv": sha256Text("study-bytes") },
      inputFileKinds: { "study.csv": "tabular" },
    },
    dataUnit: makeDataUnit({
      inputHashes: [sha256Text("study-bytes")],
      rowFingerprintCounts: { [sha256Text("study-row-1")]: 1 },
    }),
  });

  const v14Project = await createProjectFolder(dirV14, {
    id: "v14-roundtrip",
    title: "v1.4 Roundtrip",
    question: "Does v1.4 schema persist cleanly?",
    questions: [
      {
        id: "q-1",
        text: "Does v1.4 schema persist cleanly?",
        answerSummary: "Initial answer.",
        answerStaleReason: "dismissed",
        createdAt: "2026-12-28T00:00:00Z",
        updatedAt: "2026-12-28T00:00:00Z",
      },
    ],
    sourceSamplingRecords: {
      "study.csv": {
        sourceFile: "study.csv",
        sourceHash: sha256Text("study-bytes"),
        sampledPopulation: "Clinic A participants",
        sampleIdSystem: "participant_id",
        cohortId: "clinic-a",
        confirmedBy: "scientist",
        confirmedAt: "2026-12-28T00:00:00Z",
      },
    },
    claims: [
      makeClaim("clm-v14", {
        text: "Edited finding.",
        evidence: [{ checkId: "chk-v14", role: "primary" }],
        textEditedAfterEvidenceAt: "2026-12-28T01:00:00Z",
        wordingConfirmedBasis: "w1:abcdef123456",
      }),
    ],
    checks: { "chk-v14": chkV14 },
  });
  const reloadedV14 = await readProject(dirV14);
  assert.deepEqual(reloadedV14, v14Project);

  // Reject exit-0 verdict:"failed" on new writes while still loading legacy check.json cleanly!
  const exitZeroFailedCheck = makeDataCheck("chk-exit0-fail", {
    verdict: "failed",
    result: { verdict: "failed", summary: "Exited 0 with failed", metrics: {} },
    lastRun: { ...makeDataCheck("chk-exit0-fail").lastRun!, exitCode: 0 },
  });
  assert.throws(() => validateCheck(exitZeroFailedCheck), /exitCode 0 cannot record verdict "failed"/);
  await assert.rejects(() => writeCheckFiles(dirV14, exitZeroFailedCheck), /exitCode 0 cannot record verdict "failed"/);

  // Write a legacy on-disk exit-0 failed check directly and verify readProject loads it without corrupting it,
  // and unrelated project saves still succeed.
  await mkdir(path.join(dirV14, "checks/chk-exit0-fail"), { recursive: true });
  await writeFile(
    path.join(dirV14, "checks/chk-exit0-fail/check.json"),
    `${JSON.stringify(exitZeroFailedCheck, null, 2)}\n`,
    "utf8",
  );
  const loadedWithLegacy = await readProject(dirV14);
  assert.equal(loadedWithLegacy.checks["chk-exit0-fail"]?.verdict, "failed");
  assert.equal(loadedWithLegacy.checks["chk-exit0-fail"]?.lastRun?.exitCode, 0);
  await writeProject(dirV14, { ...loadedWithLegacy, title: "v1.4 Roundtrip Updated" });

  // extractCsvDataUnit sniffs semicolon delimiter and normalizes leading blank & duplicate headers.
  const semiCsvPath = path.join(dirV14, "sources", "euro.csv");
  await writeFile(semiCsvPath, ";id;val;val\n0;S1;1.5;2.5\n1;S2;3.5;4.5\n", "utf8");
  const semiUnit = await extractCsvDataUnit(semiCsvPath, { unitColumn: "id", unitKind: "global" });
  assert.deepEqual(semiUnit.unitIds, ["S1", "S2"]);
  assert.equal(Object.values(semiUnit.rowFingerprintCounts).reduce((a, b) => a + b, 0), 2);

  // Claim with needsData and no supporting checks evaluates to untested.
  const evaluated = evaluateProject(reloaded);
  assert.equal(evaluated.claims.find((c) => c.claim.id === "clm-mech")?.primaryStatus, "untested");

  // Validation error cases:
  assert.throws(
    () =>
      validateProject(
        makeProject([], [
          makeDataCheck("chk-bad-groups", {
            design: {
              input_csv: "a.csv",
              value_column: "y",
              comparison: { kind: "threshold", threshold_column: "x", cutoff: 1 },
              group_columns: ["g1", "g2", "g3", "g4"],
            },
          }),
        ]),
      ),
    /at most 3 columns/,
  );

  assert.throws(
    () =>
      validateProject(
        makeProject([], [
          makeDataCheck("chk-bad-cutoff", {
            design: {
              input_csv: "a.csv",
              value_column: "y",
              comparison: { kind: "threshold", threshold_column: "x", cutoff: Number.NaN },
            },
          }),
        ]),
      ),
    /finite number/,
  );

  assert.throws(
    () =>
      validateProject(
        makeProject([], [
          makeDataCheck("chk-bad-csv", {
            design: {
              input_csv: "../escape.csv",
              value_column: "y",
              comparison: { kind: "threshold", threshold_column: "x", cutoff: 1 },
            },
          }),
        ]),
      ),
    /unsafe path segment/,
  );

  assert.throws(
    () => validateProject(makeProject([makeClaim("clm-self", { explainsClaimId: "clm-self" })], [])),
    /cannot reference itself/,
  );

  assert.throws(
    () =>
      validateProject(
        makeProject([makeClaim("clm-bad-rs", { reviewState: "confirmed" as "unreviewed" })], []),
      ),
    /Invalid.*reviewState/,
  );

  assert.throws(
    () =>
      validateProject(
        makeProject([baseClaim], [], {
          guidance: [
            { id: "g-dup", text: "One", createdAt: "2026-12-18T00:00:00Z" },
            { id: "g-dup", text: "Two", createdAt: "2026-12-18T00:01:00Z" },
          ],
        }),
      ),
    /Duplicate guidance ID/,
  );

  // Forbidden causal proposal fields on retire-claim, remove-evidence, reclassify-evidence in validateProject.
  for (const kind of ["retire-claim", "remove-evidence", "reclassify-evidence"] as const) {
    const badChange: TrackedChange = {
      id: `chg-bad-${kind}`,
      kind,
      claimId: "clm-obs",
      ...(kind !== "retire-claim" ? { targetCheckId: "chk-th" } : {}),
      ...(kind === "reclassify-evidence" ? { proposedRole: "context" } : {}),
      proposedMechanismColumn: "site",
      reason: "Invalid field",
      status: "pending",
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-18T00:00:00Z",
    };
    assert.throws(() => validateProject(makeProject([baseClaim], [], { trackedChanges: [badChange] })), /must not specify proposedMechanismColumn/);
  }
});

test("T1 lenient details normalization: normalizeCheckResultPayload and readOnDiskCheckHashes never falsely mark stale", async (t) => {
  // Unit checks for normalizeCheckResultPayload.
  const arrNorm = normalizeCheckResultPayload({ verdict: "supports", summary: "ok", metrics: { a: 1 }, details: ["bad"] });
  assert.deepEqual(arrNorm.payload, { verdict: "supports", summary: "ok", metrics: { a: 1 } });
  assert.match(arrNorm.droppedDetailsWarning ?? "", /array/);

  const strNorm = normalizeCheckResultPayload({ verdict: "supports", summary: "ok", metrics: {}, details: "text" });
  assert.equal("details" in (strNorm.payload as Record<string, unknown>), false);
  assert.match(strNorm.droppedDetailsWarning ?? "", /string/);

  const nullNorm = normalizeCheckResultPayload({ verdict: "supports", summary: "ok", metrics: {}, details: null });
  assert.equal("details" in (nullNorm.payload as Record<string, unknown>), false);
  assert.match(nullNorm.droppedDetailsWarning ?? "", /null/);

  const objPayload = { verdict: "supports", summary: "ok", metrics: {}, details: { fold: 3 } };
  const objNorm = normalizeCheckResultPayload(objPayload);
  assert.equal(objNorm.droppedDetailsWarning, undefined);
  assert.deepEqual(objNorm.payload, objPayload);

  // End-to-end on-disk staleness test: raw out/result.json has malformed details array while cached check.result omitted it.
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-t1-details-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createProjectFolder(dir, { id: "norm-proj", title: "Norm", question: "Freshness?" });
  const csvContent = "id,val\n1,10\n";
  await writeFile(path.join(dir, "sources/data.csv"), csvContent);
  const csvHash = sha256Text(csvContent);

  const scriptContent = "print('ok')\n";
  const paramsObj = { alpha: 0.05 };
  const paramsContent = `${JSON.stringify(paramsObj, null, 2)}\n`;
  const rawResultOnDisk = `${JSON.stringify({
    verdict: "supports",
    summary: "Normalized check",
    metrics: { effect: 2.5 },
    details: ["unexpected", "list"],
  })}\n`;

  const normalized = normalizeCheckResultPayload(JSON.parse(rawResultOnDisk));
  assert.ok(normalized.droppedDetailsWarning);

  const check = makeDataCheck("chk-norm", {
    declaredInputs: ["data.csv"],
    dataUnit: makeDataUnit({ inputHashes: [csvHash] }),
    result: normalized.payload as Check["result"],
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: sha256Text(scriptContent),
      paramsHash: sha256Text(paramsContent),
      inputHashes: { "data.csv": csvHash },
      resultHash: sha256Text(rawResultOnDisk),
      exitCode: 0,
      durationMs: 12,
      ranAt: "2026-12-18T00:00:00Z",
    },
  });

  await writeCheckFiles(dir, check, { script: scriptContent, params: paramsObj });
  await writeFile(path.join(dir, "checks/chk-norm/out/result.json"), rawResultOnDisk);

  const proj = makeProject([makeClaim("clm-1", { evidence: [{ checkId: "chk-norm", role: "primary" }] })], [check]);
  const hashes = await readOnDiskCheckHashes(dir, proj);
  assert.equal(hashes["chk-norm"]?.resultMatchesCached, true);
  assert.equal(evaluateCheckFreshness(check, hashes["chk-norm"]).isStale, false);

  // Tampering a metric on disk MUST still be caught even when details is non-object.
  await writeFile(
    path.join(dir, "checks/chk-norm/out/result.json"),
    `${JSON.stringify({ verdict: "supports", summary: "Normalized check", metrics: { effect: 999 }, details: ["unexpected"] })}\n`,
  );
  const tamperedHashes = await readOnDiskCheckHashes(dir, proj);
  assert.equal(tamperedHashes["chk-norm"]?.resultMatchesCached, false);
  assert.equal(evaluateCheckFreshness(check, tamperedHashes["chk-norm"]).isStale, true);
});

test("T1 non-destructive retire-claim, competing group exclusion, anti-HARKing preservation, and briefing diff", () => {
  const chkA = makeDataCheck("chk-a", {
    dataUnit: makeDataUnit({ inputHashes: ["ha"], unitKind: "global", unitIds: ["s1", "s2"] }),
  });
  const chkASub = makeDataCheck("chk-a-sub", {
    dataUnit: makeDataUnit({ inputHashes: ["ha-sub"], unitKind: "global", unitIds: ["s1"] }),
  });

  const clm1 = makeClaim("clm-1", {
    text: "Mechanism A drives growth.",
    competingGroupId: "grp-mech",
    evidence: [{ checkId: "chk-a", role: "primary" }],
  });
  const clm2 = makeClaim("clm-2", {
    text: "Mechanism B drives growth.",
    competingGroupId: "grp-mech",
    evidence: [{ checkId: "chk-a", role: "primary" }],
  });
  const clmChild = makeClaim("clm-child", {
    text: "Narrowed Mechanism A on subset.",
    refinedFrom: "clm-1",
    evidence: [{ checkId: "chk-a-sub", role: "primary" }],
  });

  let proj = makeProject([clm1, clm2, clmChild], [chkA, chkASub]);
  const evalBefore = evaluateProject(proj);
  assert.equal(evalBefore.claims.find((c) => c.claim.id === "clm-1")?.isCompeting, true);
  assert.equal(evalBefore.claims.find((c) => c.claim.id === "clm-2")?.isCompeting, true);

  proj = proposeChange(
    proj,
    { id: "chg-reword-1", kind: "reword-claim", claimId: "clm-1", proposedText: "Edited A", reason: "Pending edit" },
    "agent",
  );
  proj = proposeChange(
    proj,
    { id: "chg-retire-1", kind: "retire-claim", claimId: "clm-1", reason: "Mechanism A ruled out by assay" },
    "agent",
  );

  const afterRetire = acceptChange(proj, "chg-retire-1", "scientist", "2026-12-18T03:00:00Z");

  // Claim stays in project.claims with retiredAt and retiredReason.
  assert.equal(afterRetire.claims.length, 3);
  const retired = afterRetire.claims.find((c) => c.id === "clm-1")!;
  assert.equal(retired.retiredAt, "2026-12-18T03:00:00Z");
  assert.equal(retired.retiredReason, "Mechanism A ruled out by assay");
  assert.equal(afterRetire.trackedChanges.find((c) => c.id === "chg-retire-1")?.resolvedBy, "scientist");

  // Other pending changes targeting clm-1 were auto-rejected.
  assert.equal(afterRetire.trackedChanges.find((c) => c.id === "chg-reword-1")?.status, "rejected");

  // Child claim preserved parent evidence IDs for anti-HARKing guard.
  const child = afterRetire.claims.find((c) => c.id === "clm-child")!;
  assert.deepEqual(child.refinedFromCheckIds, ["chk-a"]);

  // Evaluator excludes retired clm-1 from competing counts, so neither clm-1 nor sole active clm-2 is competing.
  const evalAfter = evaluateProject(afterRetire);
  assert.equal(evalAfter.claims.find((c) => c.claim.id === "clm-1")?.isCompeting, false);
  assert.equal(evalAfter.claims.find((c) => c.claim.id === "clm-2")?.isCompeting, false);
  assert.equal(evalAfter.claims.find((c) => c.claim.id === "clm-child")?.primaryStatus, "untested");

  // computeBriefingDiff emits a retired transition cleanly, and does not re-emit on subsequent diffs.
  const diff = computeBriefingDiff(evalBefore, evalAfter);
  const retireTransition = diff.statusTransitions.find((tr) => tr.claimId === "clm-1");
  assert.ok(retireTransition);
  assert.match(retireTransition.summary, /Claim "clm-1" retired/);

  const diffSteady = computeBriefingDiff(evalAfter, evaluateProject(afterRetire));
  assert.equal(diffSteady.statusTransitions.length, 0);

  // Refuses retiring an already-retired claim via proposeChange AND via acceptChange.
  assert.throws(
    () =>
      proposeChange(
        afterRetire,
        { id: "chg-retire-again", kind: "retire-claim", claimId: "clm-1", reason: "Double retire" },
        "agent",
      ),
    /already retired/,
  );

  const projWithStaleRetire: DraftProject = {
    ...afterRetire,
    trackedChanges: [
      ...afterRetire.trackedChanges,
      {
        id: "chg-retire-stale",
        kind: "retire-claim",
        claimId: "clm-1",
        reason: "Already retired",
        status: "pending",
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-18T03:05:00Z",
      },
    ],
  };
  assert.throws(() => acceptChange(projWithStaleRetire, "chg-retire-stale", "scientist"), /already retired/);
});

test("T1 causal proposal fields on add-claim/reword-claim and rejectChange resolutionNote", () => {
  const baseClaim = makeClaim("clm-obs", { text: "Main observation." });
  let proj = makeProject([baseClaim], []);

  // add-claim copies causal fields cleanly (mechanismColumn alone, or needsData alone).
  proj = proposeChange(
    proj,
    {
      id: "chg-add-causal",
      kind: "add-claim",
      claimId: "clm-cause",
      proposedText: "Batch effect drives main observation.",
      proposedExplainsClaimId: "clm-obs",
      proposedMechanismColumn: "  batch_id  ",
      reason: "Test batch confounding",
    },
    "agent",
  );
  proj = acceptChange(proj, "chg-add-causal", "scientist");
  const added = proj.claims.find((c) => c.id === "clm-cause")!;
  assert.equal(added.explainsClaimId, "clm-obs");
  assert.equal(added.mechanismColumn, "batch_id");
  assert.equal(added.needsData, undefined);
  assert.equal(added.reviewState, undefined);

  // reword-claim switching to proposedNeedsData clears mechanismColumn, and vice versa.
  proj = proposeChange(
    proj,
    {
      id: "chg-reword-needs",
      kind: "reword-claim",
      claimId: "clm-cause",
      proposedText: "Plate position drives main observation.",
      proposedNeedsData: "  Edge vs interior well map  ",
      reason: "Column missing from table",
    },
    "agent",
  );
  proj = acceptChange(proj, "chg-reword-needs", "scientist");
  const switchedToNeeds = proj.claims.find((c) => c.id === "clm-cause")!;
  assert.equal(switchedToNeeds.mechanismColumn, undefined);
  assert.equal(switchedToNeeds.needsData, "Edge vs interior well map");

  proj = proposeChange(
    proj,
    {
      id: "chg-reword-mech",
      kind: "reword-claim",
      claimId: "clm-cause",
      proposedText: "Plate row drives main observation.",
      proposedMechanismColumn: "plate_row",
      reason: "New CSV includes plate_row",
    },
    "agent",
  );
  proj = acceptChange(proj, "chg-reword-mech", "scientist");
  const reworded = proj.claims.find((c) => c.id === "clm-cause")!;
  assert.equal(reworded.mechanismColumn, "plate_row");
  assert.equal(reworded.needsData, undefined);

  // proposeChange forbids causal fields on retire-claim, remove-evidence, reclassify-evidence.
  const chk1 = makeDataCheck("chk-1");
  const projWithEv = makeProject([makeClaim("clm-e", { evidence: [{ checkId: "chk-1", role: "primary" }] })], [chk1]);
  assert.throws(
    () =>
      proposeChange(
        projWithEv,
        { id: "bad-1", kind: "retire-claim", claimId: "clm-e", proposedExplainsClaimId: "clm-obs", reason: "nope" },
        "agent",
      ),
    /must not specify proposedExplainsClaimId/,
  );
  assert.throws(
    () =>
      proposeChange(
        projWithEv,
        {
          id: "bad-2",
          kind: "remove-evidence",
          claimId: "clm-e",
          targetCheckId: "chk-1",
          proposedNeedsData: "nope",
          reason: "nope",
        },
        "agent",
      ),
    /must not specify proposedNeedsData/,
  );
  assert.throws(
    () =>
      proposeChange(
        projWithEv,
        {
          id: "bad-3",
          kind: "reclassify-evidence",
          claimId: "clm-e",
          targetCheckId: "chk-1",
          proposedRole: "context",
          proposedMechanismColumn: "col",
          reason: "nope",
        },
        "agent",
      ),
    /must not specify proposedMechanismColumn/,
  );

  // rejectChange trims and stores resolutionNote and sets resolvedBy: "scientist".
  proj = proposeChange(
    proj,
    { id: "chg-rej-note", kind: "reword-claim", claimId: "clm-obs", proposedText: "Bad reword", reason: "guess" },
    "agent",
  );
  const rejectedWithNote = rejectChange(
    proj,
    "chg-rej-note",
    "scientist",
    "2026-12-18T04:00:00Z",
    "  Not supported by protocol  ",
  );
  const rejItem = rejectedWithNote.trackedChanges.find((c) => c.id === "chg-rej-note")!;
  assert.equal(rejItem.status, "rejected");
  assert.equal(rejItem.resolvedBy, "scientist");
  assert.equal(rejItem.resolutionNote, "Not supported by protocol");

  // Whitespace-only note is omitted rather than stored as empty string.
  const rejectedBlankNote = rejectChange(proj, "chg-rej-note", "scientist", "2026-12-18T04:00:00Z", "   ");
  assert.equal(rejectedBlankNote.trackedChanges.find((c) => c.id === "chg-rej-note")?.resolutionNote, undefined);
});

test("T1 Full-Auto trust boundary: isFullAutoAcceptable, acceptChangeForFullAuto, and confirmClaim", async (t) => {
  const chkSup = makeDataCheck("chk-sup", { verdict: "supports" });
  const chkCon = makeDataCheck("chk-con", { verdict: "contradicts" });

  const confirmedObserved = makeClaim("clm-confirmed", {
    text: "Scientist-confirmed claim.",
    evidence: [{ checkId: "chk-sup", role: "primary" }],
  });
  const confirmedContradicted = makeClaim("clm-confirmed-d", {
    text: "Scientist-confirmed but contradicted claim.",
    evidence: [{ checkId: "chk-con", role: "primary" }],
  });

  let proj = makeProject([confirmedObserved, confirmedContradicted], [chkSup, chkCon]);

  // 1. Full-Auto allows add-claim -> marks new claim reviewState: "unreviewed" and change resolvedBy: "full-auto".
  proj = proposeChange(
    proj,
    {
      id: "chg-fa-add",
      kind: "add-claim",
      claimId: "clm-auto",
      proposedText: "Auto-added rival explanation.",
      proposedExplainsClaimId: "clm-confirmed",
      proposedEvidence: [{ checkId: "chk-sup", role: "primary" }],
      reason: "Autonomous rival discovery",
    },
    "agent",
  );
  let evaluated = evaluateProject(proj);
  const addChange = proj.trackedChanges.find((c) => c.id === "chg-fa-add")!;
  assert.equal(isFullAutoAcceptable(addChange, evaluated), true);

  proj = acceptChangeForFullAuto(proj, "chg-fa-add", evaluated, "2026-12-18T05:00:00Z");
  const autoClaim = proj.claims.find((c) => c.id === "clm-auto")!;
  assert.equal(autoClaim.reviewState, "unreviewed");
  assert.equal(autoClaim.explainsClaimId, "clm-confirmed");
  assert.equal(proj.trackedChanges.find((c) => c.id === "chg-fa-add")?.resolvedBy, "full-auto");

  // 2. Full-Auto blocks substantive reword-claim on evidence-backed claims (even unreviewed)
  //    and NEVER allows reword-claim on scientist-confirmed claims; only non-substantive whitespace
  //    normalizations are auto-acceptable on unreviewed evidence-backed claims.
  proj = proposeChange(
    proj,
    { id: "chg-fa-reword-substantive", kind: "reword-claim", claimId: "clm-auto", proposedText: "Sharper auto claim.", reason: "clarify" },
    "agent",
  );
  proj = proposeChange(
    proj,
    { id: "chg-fa-reword-ok", kind: "reword-claim", claimId: "clm-auto", proposedText: "  Auto-added rival explanation.  ", reason: "trim whitespace" },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-fa-reword-confirmed",
      kind: "reword-claim",
      claimId: "clm-confirmed",
      proposedText: "Unauthorized edit.",
      reason: "try mutating confirmed",
    },
    "agent",
  );
  evaluated = evaluateProject(proj);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-reword-substantive")!, evaluated), false);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-reword-ok")!, evaluated), true);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-reword-confirmed")!, evaluated), false);
  assert.throws(() => acceptChangeForFullAuto(proj, "chg-fa-reword-confirmed", evaluated), /Full-Auto policy forbids/);

  proj = acceptChangeForFullAuto(proj, "chg-fa-reword-ok", evaluated, "2026-12-18T05:05:00Z");
  assert.equal(proj.claims.find((c) => c.id === "clm-auto")?.text.trim(), "Auto-added rival explanation.");
  assert.equal(proj.claims.find((c) => c.id === "clm-auto")?.reviewState, "unreviewed");

  // 3. Full-Auto NEVER allows remove-evidence or reclassify-evidence, even on unreviewed claims!
  proj = proposeChange(
    proj,
    {
      id: "chg-fa-rem",
      kind: "remove-evidence",
      claimId: "clm-auto",
      targetCheckId: "chk-sup",
      reason: "try removing evidence",
    },
    "agent",
  );
  proj = proposeChange(
    proj,
    {
      id: "chg-fa-reclass",
      kind: "reclassify-evidence",
      claimId: "clm-auto",
      targetCheckId: "chk-sup",
      proposedRole: "context",
      reason: "try demoting evidence",
    },
    "agent",
  );
  evaluated = evaluateProject(proj);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-rem")!, evaluated), false);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-reclass")!, evaluated), false);
  assert.throws(() => acceptChangeForFullAuto(proj, "chg-fa-rem", evaluated), /Full-Auto policy forbids/);
  assert.throws(() => acceptChangeForFullAuto(proj, "chg-fa-reclass", evaluated), /Full-Auto policy forbids/);

  // 4. Full-Auto retire-claim: refused on non-contradicted unreviewed claim AND on contradicted confirmed claim.
  proj = proposeChange(
    proj,
    { id: "chg-fa-ret-not-d", kind: "retire-claim", claimId: "clm-auto", reason: "not contradicted yet" },
    "agent",
  );
  proj = proposeChange(
    proj,
    { id: "chg-fa-ret-confirmed", kind: "retire-claim", claimId: "clm-confirmed-d", reason: "contradicted but confirmed" },
    "agent",
  );
  evaluated = evaluateProject(proj);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-ret-not-d")!, evaluated), false);
  assert.equal(isFullAutoAcceptable(proj.trackedChanges.find((c) => c.id === "chg-fa-ret-confirmed")!, evaluated), false);
  assert.throws(() => acceptChangeForFullAuto(proj, "chg-fa-ret-not-d", evaluated), /Full-Auto policy forbids/);
  assert.throws(() => acceptChangeForFullAuto(proj, "chg-fa-ret-confirmed", evaluated), /Full-Auto policy forbids/);

  // 5. Once unreviewed claim becomes contradicted (D === true), Full-Auto CAN retire it non-destructively.
  const projContradictedAuto: DraftProject = {
    ...proj,
    claims: proj.claims.map((c) =>
      c.id === "clm-auto" ? { ...c, evidence: [...c.evidence, { checkId: "chk-con", role: "replication" }] } : c,
    ),
  };
  const evalContradictedAuto = evaluateProject(projContradictedAuto);
  assert.equal(evalContradictedAuto.claims.find((c) => c.claim.id === "clm-auto")?.predicates.D, true);
  assert.equal(
    isFullAutoAcceptable(projContradictedAuto.trackedChanges.find((c) => c.id === "chg-fa-ret-not-d")!, evalContradictedAuto),
    true,
  );
  const afterFaRetire = acceptChangeForFullAuto(
    projContradictedAuto,
    "chg-fa-ret-not-d",
    evalContradictedAuto,
    "2026-12-18T05:10:00Z",
  );
  const retiredAuto = afterFaRetire.claims.find((c) => c.id === "clm-auto")!;
  assert.equal(retiredAuto.retiredAt, "2026-12-18T05:10:00Z");
  assert.equal(retiredAuto.retiredReason, "not contradicted yet");
  assert.equal(afterFaRetire.trackedChanges.find((c) => c.id === "chg-fa-ret-not-d")?.resolvedBy, "full-auto");

  // Retired claims are frozen against further proposals, agent evidence links, and confirmClaim.
  assert.throws(
    () =>
      proposeChange(
        afterFaRetire,
        { id: "chg-reword-retired", kind: "reword-claim", claimId: "clm-auto", proposedText: "Edit retired", reason: "nope" },
        "agent",
      ),
    /already retired/,
  );
  assert.throws(() => confirmClaim(afterFaRetire, "clm-auto", "scientist"), /retired claim/);

  // 6. confirmClaim is scientist-only and locks the claim out of subsequent Full-Auto mutations.
  assert.throws(() => confirmClaim(proj, "clm-auto", "agent"), /Permission denied/);
  const confirmedProj = confirmClaim(proj, "clm-auto", "scientist", "2026-12-18T06:00:00Z");
  assert.equal(confirmedProj.claims.find((c) => c.id === "clm-auto")?.reviewState, undefined);

  const projTryMutateConfirmed = proposeChange(
    confirmedProj,
    { id: "chg-after-confirm", kind: "reword-claim", claimId: "clm-auto", proposedText: "Sneaky edit", reason: "nope" },
    "agent",
  );
  const evalConfirmed = evaluateProject(projTryMutateConfirmed);
  assert.equal(
    isFullAutoAcceptable(projTryMutateConfirmed.trackedChanges.find((c) => c.id === "chg-after-confirm")!, evalConfirmed),
    false,
  );

  // 7. Full-Auto state persists cleanly via writeProject / readProject.
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-t1-fa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createProjectFolder(dir, { id: afterFaRetire.id, title: afterFaRetire.title, question: afterFaRetire.question });
  await writeProject(dir, afterFaRetire);
  const persisted = await readProject(dir);
  assert.deepEqual(persisted, afterFaRetire);
});

test("T1 review regressions (Fable M1 + Minors): stale evaluated rejected, scientist reword confirms claim, retired freeze, and strict validation", () => {
  const chkSup = makeDataCheck("chk-sup", { verdict: "supports" });
  const chkCon = makeDataCheck("chk-con", { verdict: "contradicts" });

  let proj = makeProject(
    [
      makeClaim("clm-auto", {
        text: "Auto claim.",
        reviewState: "unreviewed",
        evidence: [
          { checkId: "chk-sup", role: "primary" },
          { checkId: "chk-con", role: "replication" },
        ],
      }),
    ],
    [chkSup, chkCon],
  );
  proj = proposeChange(proj, { id: "chg-ret-1", kind: "retire-claim", claimId: "clm-auto", reason: "Contradicted" }, "agent");

  // M1: evaluate while contradicted, then scientist detaches chk-con -> stale evaluated MUST be rejected!
  const staleEval = evaluateProject(proj);
  assert.equal(staleEval.claims[0]?.predicates.D, true);
  const afterDetach = detachEvidence(proj, "clm-auto", "chk-con", "scientist");
  assert.throws(
    () => acceptChangeForFullAuto(afterDetach, "chg-ret-1", staleEval),
    /EvaluatedProject computed from the current project/,
  );

  // Minor 1: scientist accepting a reword on an unreviewed claim clears reviewState so Full Auto cannot overwrite it.
  const projWithReword = proposeChange(
    afterDetach,
    { id: "chg-reword-sci", kind: "reword-claim", claimId: "clm-auto", proposedText: "Scientist-approved text.", reason: "polish" },
    "agent",
  );
  const afterSciReword = acceptChange(projWithReword, "chg-reword-sci", "scientist");
  assert.equal(afterSciReword.claims[0]?.reviewState, undefined);
  assert.equal(confirmClaim(afterSciReword, "clm-auto", "scientist"), afterSciReword);

  // Minor 2: computeBriefingDiff distinguishes added-and-retired and stays quiet on already-retired claims.
  const emptyEval = evaluateProject(makeProject([], [chkCon]));
  const retiredOnce = acceptChangeForFullAuto(proj, "chg-ret-1", staleEval, "2026-12-18T07:00:00Z");
  const evalRetiredOnce = evaluateProject(retiredOnce);
  const diffAddAndRetire = computeBriefingDiff(emptyEval, evalRetiredOnce);
  assert.match(diffAddAndRetire.statusTransitions[0]?.summary ?? "", /added and retired/);

  // Minor 5: appendAgentCheck refuses linking a new check to a retired claim.
  assert.throws(
    () => appendAgentCheck(retiredOnce, makeDataCheck("chk-extra"), [{ claimId: "clm-auto", role: "break-it" }]),
    /retired claim/,
  );

  // Minor 7: validateProject rejects dangling/cyclic explainsClaimId, dangling guidance claimId, passage design, and pending resolvedBy.
  assert.throws(
    () =>
      validateProject(
        makeProject([makeClaim("clm-a", { explainsClaimId: "clm-missing" })], []),
      ),
    /explainsClaimId references non-existent claim/,
  );
  assert.throws(
    () =>
      validateProject(
        makeProject(
          [
            makeClaim("clm-a", { explainsClaimId: "clm-b" }),
            makeClaim("clm-b", { explainsClaimId: "clm-a" }),
          ],
          [],
        ),
      ),
    /explainsClaimId forms a cycle/,
  );
  assert.throws(
    () =>
      validateProject(
        makeProject([], [], {
          guidance: [{ id: "g-1", text: "Focus", claimId: "clm-missing", createdAt: "2026-12-18T00:00:00Z" }],
        }),
      ),
    /guidance\[0\]\.claimId references non-existent claim/,
  );
});
