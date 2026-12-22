import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  createProjectFolder,
  extractCsvDataUnit,
  hashSourceFile,
  isValidId,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  sha256File,
  sha256Text,
  validateCheck,
  validateClaim,
  validateProject,
  writeCheckFiles,
  writeCheckParams,
  writeProject,
} from "../../src/v2/store.ts";
import type { Check, Claim, DraftProject } from "../../src/v2/types.ts";
import { V2_SCHEMA_VERSION } from "../../src/v2/types.ts";

const REF_SOURCES_DIR = path.resolve(process.cwd(), "test/reference-board/sources");

function makeSampleDataCheck(overrides: Partial<Check> = {}): Check {
  return {
    id: "chk-growth-v1",
    kind: "data",
    title: "Primary KX-417 growth rate check",
    role: "primary",
    verdict: "supports",
    summary: "Wild-type growth rate rises by 18.4% at 10 uM KX-417.",
    dataUnit: {
      unitKind: "global",
      unitColumn: "plate",
      unitIds: ["P1", "P2", "P3"],
      inputHashes: ["a".repeat(64)],
      derivedFromHashes: [],
      cohortIds: ["lab-1-tr9"],
      rowFingerprintCounts: { ["b".repeat(64)]: 2 },
    },
    declaredInputs: ["growth-rates.csv"],
    scriptPath: "checks/chk-growth-v1/script.py",
    paramsPath: "checks/chk-growth-v1/params.json",
    outDir: "checks/chk-growth-v1/out",
    result: {
      verdict: "supports",
      summary: "Wild-type growth rate rises by 18.4%.",
      metrics: { wt_rise_pct: 18.42, n_plates: 3, label: "WT", significant: true },
      table: {
        keyColumn: "strain",
        columns: ["strain", "delta_pct"],
        rows: [
          { strain: "wild-type", delta_pct: 18.42 },
          { strain: "kxra-ko", delta_pct: 0.31 },
        ],
      },
    },
    lastRun: {
      command: "python3",
      args: ["script.py", "--params", "params.json", "--out", "out"],
      pythonVersion: "3.12.0",
      scriptHash: "c".repeat(64),
      paramsHash: "d".repeat(64),
      inputHashes: { "growth-rates.csv": "a".repeat(64) },
      resultHash: "e".repeat(64),
      exitCode: 0,
      durationMs: 42,
      ranAt: "2026-12-15T00:00:00Z",
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function makeSamplePassageCheck(overrides: Partial<Check> = {}): Check {
  return {
    id: "chk-paper-1",
    kind: "passage",
    title: "Original KX-417 paper Table 1",
    role: "context",
    verdict: "supports",
    summary: "Paper reports increased growth in wild-type TR-9.",
    dataUnit: {
      unitIds: [],
      inputHashes: ["f".repeat(64)],
      derivedFromHashes: ["a".repeat(64)],
      cohortIds: ["lab-1-tr9"],
      rowFingerprintCounts: {},
    },
    declaredInputs: ["kx417-growth-paper.pdf"],
    passage: {
      sourceFile: "kx417-growth-paper.pdf",
      sourceHash: "f".repeat(64),
      page: 2,
      figureOrTable: "Table 1",
      quote: "KX-417 increased wild-type growth rate by 18%.",
    },
    authoredBy: { actor: "agent", agentProgram: "codex", model: "gpt-5" },
    createdAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

function makeSampleClaim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: "clm-wt-rise",
    text: "KX-417 increases wild-type TR-9 growth by {{chk-growth-v1:wt_rise_pct:.1f}}%.",
    evidence: [
      { checkId: "chk-growth-v1", role: "primary" },
      { checkId: "chk-paper-1", role: "context" },
    ],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

test("strict ID and safe relative path validation rejects traversal, absolute paths, NUL bytes, and symlink escapes", async (t) => {
  assert.equal(isValidId("chk-1"), true);
  assert.equal(isValidId("a"), true);
  assert.equal(isValidId("0-valid-id-9"), true);
  assert.equal(isValidId("a".repeat(64)), true);
  assert.equal(isValidId("a".repeat(65)), false);
  assert.equal(isValidId("-leading-dash"), false);
  assert.equal(isValidId("UpperCase"), false);
  assert.equal(isValidId("has_underscore"), false);
  assert.equal(isValidId("../escape"), false);
  assert.throws(() => assertValidId("Bad_ID", "check.id"), /Invalid check\.id/);

  for (const badPath of [
    "",
    "../outside.csv",
    "sources/../../etc/passwd",
    "/etc/passwd",
    "C:\\windows\\file.csv",
    "sources\\file.csv",
    "sources/foo\0bar.csv",
    "./growth-rates.csv",
    "sources//double.csv",
  ]) {
    assert.throws(() => assertSafeRelativePath(badPath, "testPath"), /Invalid testPath/);
  }
  assert.equal(assertSafeRelativePath("sources/growth-rates.csv"), "sources/growth-rates.csv");

  const workspace = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-store-sec-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const projectDir = path.join(workspace, "proj");
  const outsideFile = path.join(workspace, "secret.txt");
  await mkdir(path.join(projectDir, "sources"), { recursive: true });
  await writeFile(outsideFile, "top-secret\n");
  await symlink(outsideFile, path.join(projectDir, "sources", "escape-link.csv"));
  await symlink(path.join(workspace, "nonexistent-outside.csv"), path.join(projectDir, "sources", "dangling-escape.csv"));

  await assert.rejects(
    () => resolveSafeProjectPath(projectDir, "sources/escape-link.csv"),
    /escapes project root/,
  );
  await assert.rejects(
    () => resolveSafeProjectPath(projectDir, "sources/dangling-escape.csv"),
    /escapes project root/,
  );
  await assert.rejects(
    () => hashSourceFile(projectDir, "escape-link.csv"),
    /escapes project root/,
  );
});

test("extractCsvDataUnit parses quoted CSV, CRLF, blank lines, reordered columns, multiplicity, and missing unitColumn", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-csv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const csvA = path.join(dir, "a.csv");
  const csvB = path.join(dir, "b.csv");

  // Quoted commas, escaped quotes, CRLF, padded headers, duplicate row, blank trailing lines.
  await writeFile(
    csvA,
    [
      " sample_id , note , value ",
      'S1,"alpha, ""quoted""",10.5',
      'S1,"alpha, ""quoted""",10.5',
      'S2,"beta",20.0',
      "",
      "   ",
    ].join("\r\n"),
  );
  // Same rows with reordered columns and LF endings -> different file hash, IDENTICAL rowFingerprintCounts.
  await writeFile(
    csvB,
    [
      "value,sample_id,note",
      '10.5,S1,"alpha, ""quoted"""',
      '20.0,S2,beta',
      '10.5,S1,"alpha, ""quoted"""',
      "",
    ].join("\n"),
  );

  const unitA = await extractCsvDataUnit(csvA, { unitColumn: "sample_id", unitKind: "global" });
  const unitB = await extractCsvDataUnit(csvB, { unitColumn: "sample_id", unitKind: "global" });

  assert.notEqual(unitA.inputHashes[0], unitB.inputHashes[0]);
  assert.deepEqual(unitA.rowFingerprintCounts, unitB.rowFingerprintCounts);
  assert.deepEqual(unitA.unitIds, ["S1", "S2"]);
  assert.deepEqual(Object.values(unitA.rowFingerprintCounts).sort(), [1, 2]);
  assert.equal(unitA.unitColumn, "sample_id");
  assert.equal(unitA.unitKind, "global");

  // Missing unitColumn must throw loudly.
  await assert.rejects(
    () => extractCsvDataUnit(csvA, { unitColumn: "nonexistent_col" }),
    /Requested unitColumn "nonexistent_col" not found/,
  );

  // Real reference-board files: copy == v2, v1 has 144 rows subset of v2's 192 rows, lab 2 has 96 disjoint rows.
  const refV1 = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "growth-rates.csv"), {
    unitColumn: "plate",
    unitKind: "global",
  });
  const refV2 = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "new-version/growth-rates.csv"), {
    unitColumn: "plate",
    unitKind: "global",
  });
  const refCopy = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "growth-rates-copy.csv"), {
    unitColumn: "plate",
    unitKind: "global",
  });
  const refLab2 = await extractCsvDataUnit(path.join(REF_SOURCES_DIR, "second-lab-growth-rates.csv"), {
    unitColumn: "plate",
    unitKind: "global",
  });

  const sumCounts = (counts: Record<string, number>) => Object.values(counts).reduce((acc, n) => acc + n, 0);
  assert.equal(sumCounts(refV1.rowFingerprintCounts), 144);
  assert.equal(sumCounts(refV2.rowFingerprintCounts), 192);
  assert.equal(sumCounts(refCopy.rowFingerprintCounts), 192);
  assert.equal(sumCounts(refLab2.rowFingerprintCounts), 96);
  assert.deepEqual(refV2.inputHashes, refCopy.inputHashes);
  assert.deepEqual(refV2.rowFingerprintCounts, refCopy.rowFingerprintCounts);
});

test("project folder round-trip persistence, atomic writes, check params, and on-disk hash verification", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-proj-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dataCheck = makeSampleDataCheck();
  const passageCheck = makeSamplePassageCheck();
  const claim = makeSampleClaim();

  const created = await createProjectFolder(dir, {
    id: "kx417-study",
    title: "KX-417 TR-9 Growth Study",
    question: "Does KX-417 increase wild-type TR-9 growth?",
    scopeNotes: "Includes lab-1, lab-2, and heat-inactivated control.",
    claims: [claim],
    checks: { [dataCheck.id]: dataCheck, [passageCheck.id]: passageCheck },
    trackedChanges: [
      {
        id: "chg-1",
        kind: "reword-claim",
        claimId: claim.id,
        proposedText: "KX-417 increases wild-type growth by {{chk-growth-v1:wt_rise_pct:.2f}}%.",
        reason: "Show two decimal places",
        status: "pending",
        authoredBy: { actor: "agent", agentProgram: "codex" },
        createdAt: "2026-12-15T00:01:00Z",
      },
    ],
    createdAt: "2026-12-15T00:00:00Z",
  });

  const loaded = await readProject(dir);
  assert.deepEqual(loaded, created);

  // Confirm no leftover .tmp files exist.
  const rootEntries = await readdir(dir);
  assert.equal(rootEntries.some((f) => f.endsWith(".tmp")), false);

  // Write script, params, result, and real sources, then verify readOnDiskCheckHashes.
  await cp(path.join(REF_SOURCES_DIR, "growth-rates.csv"), path.join(dir, "sources/growth-rates.csv"));
  await cp(path.join(REF_SOURCES_DIR, "kx417-growth-paper.pdf"), path.join(dir, "sources/kx417-growth-paper.pdf"));

  const scriptText = "print('hello')\n";
  await writeCheckFiles(dir, dataCheck, { script: scriptText, params: { threshold: 10, seed: 7 } });
  const resultJsonText = JSON.stringify({ verdict: "supports", summary: "ok", metrics: { wt_rise_pct: 18.42 } });
  await writeFile(path.join(dir, "checks", dataCheck.id, "out", "result.json"), resultJsonText);

  assert.deepEqual(await readCheckParams(dir, dataCheck.id), { threshold: 10, seed: 7 });
  await writeCheckParams(dir, dataCheck.id, { threshold: 12, seed: 7 });
  assert.deepEqual(await readCheckParams(dir, dataCheck.id), { threshold: 12, seed: 7 });

  const hashes = await readOnDiskCheckHashes(dir, loaded);
  assert.equal(hashes[dataCheck.id]?.scriptHash, sha256Text(scriptText));
  assert.equal(hashes[dataCheck.id]?.resultHash, sha256Text(resultJsonText));
  assert.equal(
    hashes[dataCheck.id]?.sourceHashes["growth-rates.csv"],
    await sha256File(path.join(dir, "sources/growth-rates.csv")),
  );
  assert.equal(
    hashes[passageCheck.id]?.sourceHashes["kx417-growth-paper.pdf"],
    await sha256File(path.join(dir, "sources/kx417-growth-paper.pdf")),
  );

  // Missing file reports undefined (does not throw).
  await rm(path.join(dir, "sources/kx417-growth-paper.pdf"));
  const hashesAfterDelete = await readOnDiskCheckHashes(dir, loaded);
  assert.equal(hashesAfterDelete[passageCheck.id]?.sourceHashes["kx417-growth-paper.pdf"], undefined);

  // Re-write project with updated scopeNotes and verify round-trip.
  const updated: DraftProject = { ...loaded, scopeNotes: "Updated notes" };
  await writeProject(dir, updated);
  assert.equal((await readProject(dir)).scopeNotes, "Updated notes");
});

test("validators fail loudly on invalid IDs, duplicate check IDs, invalid roles/verdicts, and non-finite metrics", () => {
  const validCheck = makeSampleDataCheck();
  const validClaim = makeSampleClaim();
  const validProject: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: "proj-1",
    title: "Test Project",
    question: "Does X cause Y?",
    scopeNotes: "",
    requireBreakItForReplication: true,
    claims: [validClaim],
    checks: { [validCheck.id]: validCheck },
    trackedChanges: [],
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };

  validateCheck(validCheck);
  validateClaim(validClaim);
  validateProject(validProject);

  // Non-finite metrics (NaN, Infinity, -Infinity) must throw.
  for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () =>
        validateCheck(
          makeSampleDataCheck({
            result: {
              verdict: "supports",
              summary: "bad",
              metrics: { x: badNum },
            },
          }),
        ),
      /finite number/,
    );
  }

  // Non-finite table cell must throw.
  assert.throws(
    () =>
      validateCheck(
        makeSampleDataCheck({
          result: {
            verdict: "supports",
            summary: "bad table",
            metrics: {},
            table: {
              keyColumn: "k",
              columns: ["k", "v"],
              rows: [{ k: "r1", v: Number.NaN }],
            },
          },
        }),
      ),
    /finite number/,
  );

  // Invalid role and invalid verdict must throw.
  assert.throws(() => validateCheck(makeSampleDataCheck({ role: "bogus" as Check["role"] })), /Invalid check\.role/);
  assert.throws(() => validateCheck(makeSampleDataCheck({ verdict: "bogus" as Check["verdict"] })), /Invalid check\.verdict/);

  // Duplicate checkId in claim.evidence must throw.
  assert.throws(
    () =>
      validateClaim(
        makeSampleClaim({
          evidence: [
            { checkId: "chk-1", role: "primary" },
            { checkId: "chk-1", role: "replication" },
          ],
        }),
      ),
    /duplicate checkId/,
  );

  // Mismatched check map key vs check.id must throw.
  assert.throws(
    () =>
      validateProject({
        ...validProject,
        checks: { "wrong-key": validCheck },
      }),
    /does not match check\.id/,
  );

  // Duplicate claim IDs must throw.
  assert.throws(
    () =>
      validateProject({
        ...validProject,
        claims: [validClaim, validClaim],
      }),
    /Duplicate claim ID/,
  );

  // Missing required title or non-string question must throw (blank string question is allowed in v1.3.1+).
  assert.throws(() => validateProject({ ...validProject, title: "   " }), /project\.title/);
  assert.throws(() => validateProject({ ...validProject, question: 123 as unknown as string }), /project\.question/);
  validateProject({ ...validProject, question: "" });

  // TrackedChange forbidden fields must throw in validateProject.
  assert.throws(
    () =>
      validateProject({
        ...validProject,
        trackedChanges: [
          {
            id: "chg-bad-retire",
            kind: "retire-claim",
            claimId: validClaim.id,
            proposedText: "should not be allowed",
            reason: "invalid field",
            status: "pending",
            authoredBy: { actor: "agent" },
            createdAt: "2026-12-15T00:00:00Z",
          },
        ],
      }),
    /must not specify proposedText/,
  );
});

test("regression: repeated path segments, blank CSV unit IDs, strict CSV quotes, quoted empty row, and resultMatchesCached", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-store-reg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Repeated path segments: existing "src" + non-existent "src/file.txt" must resolve to "src/src/file.txt", NOT "src/src/src/file.txt".
  await mkdir(path.join(dir, "src"), { recursive: true });
  const resolvedRepeated = await resolveSafeProjectPath(dir, "src/src/file.txt", "repeated");
  assert.equal(resolvedRepeated, path.join(await resolveSafeProjectPath(dir, "src"), "src", "file.txt"));

  // 2. Blank / whitespace-only identifiers in requested unitColumn must throw naming row number and unitColumn.
  const blankUnitCsv = path.join(dir, "blank-unit.csv");
  await writeFile(blankUnitCsv, "sample_id,val\nS1,1.0\n   ,2.0\n", "utf8");
  await assert.rejects(
    () => extractCsvDataUnit(blankUnitCsv, { unitColumn: "sample_id", unitKind: "global" }),
    /row 3.*unitColumn "sample_id"/,
  );

  // 3. Strict CSV quote parsing: reject trailing non-whitespace after closing quote and interior unquoted quotes.
  const badQuoteTrailing = path.join(dir, "bad-quote-trailing.csv");
  await writeFile(badQuoteTrailing, 'sample_id,val\n"A"B,1\n', "utf8");
  await assert.rejects(() => extractCsvDataUnit(badQuoteTrailing), /Malformed CSV.*after closing quote/);

  const badQuoteInterior = path.join(dir, "bad-quote-interior.csv");
  await writeFile(badQuoteInterior, 'sample_id,val\nA"B,1\n', "utf8");
  await assert.rejects(() => extractCsvDataUnit(badQuoteInterior), /Malformed CSV.*unquoted field/);

  // Trailing whitespace after closing quote is still accepted cleanly.
  const trailingSpaceQuote = path.join(dir, "trailing-space-quote.csv");
  await writeFile(trailingSpaceQuote, 'sample_id,val\n"S1" ,1\n', "utf8");
  const trailingSpaceUnit = await extractCsvDataUnit(trailingSpaceQuote, { unitColumn: "sample_id" });
  assert.deepEqual(trailingSpaceUnit.unitIds, ["S1"]);

  // 4. Quoted single-column empty observation "" is preserved, while unquoted blank lines are skipped.
  const quotedEmptyCsv = path.join(dir, "quoted-empty.csv");
  await writeFile(quotedEmptyCsv, 'note\n""\n\n   \n', "utf8");
  const quotedEmptyUnit = await extractCsvDataUnit(quotedEmptyCsv);
  const totalObservedRows = Object.values(quotedEmptyUnit.rowFingerprintCounts).reduce((a, b) => a + b, 0);
  assert.equal(totalObservedRows, 1);

  // 5. readOnDiskCheckHashes sets resultMatchesCached structurally (key-order insensitive) and false on mismatch/invalid JSON.
  const projDir = path.join(dir, "proj");
  const dataCheck = makeSampleDataCheck({
    result: {
      verdict: "supports",
      summary: "Exact match check",
      metrics: { a: 1, b: 2 },
    },
  });
  const project = await createProjectFolder(projDir, {
    id: "cache-proj",
    title: "Cache Match",
    question: "Does cached result match on disk?",
    checks: { [dataCheck.id]: dataCheck },
  });
  await writeCheckFiles(projDir, dataCheck, { script: "print(1)\n", params: {} });

  // Same structure with reordered keys & whitespace -> resultMatchesCached === true.
  const resultPath = path.join(projDir, "checks", dataCheck.id, "out", "result.json");
  await writeFile(
    resultPath,
    JSON.stringify({ metrics: { b: 2, a: 1 }, summary: "Exact match check", verdict: "supports" }),
    "utf8",
  );
  const matchingHashes = await readOnDiskCheckHashes(projDir, project);
  assert.equal(matchingHashes[dataCheck.id]?.resultMatchesCached, true);

  // Different metric value -> resultMatchesCached === false.
  await writeFile(
    resultPath,
    JSON.stringify({ verdict: "supports", summary: "Exact match check", metrics: { a: 999, b: 2 } }),
    "utf8",
  );
  const mismatchedHashes = await readOnDiskCheckHashes(projDir, project);
  assert.equal(mismatchedHashes[dataCheck.id]?.resultMatchesCached, false);

  // Unparseable JSON -> resultMatchesCached === false.
  await writeFile(resultPath, "{not valid json", "utf8");
  const corruptHashes = await readOnDiskCheckHashes(projDir, project);
  assert.equal(corruptHashes[dataCheck.id]?.resultMatchesCached, false);
});

test("readProject isolates a single corrupt checks/<id>/check.json without crashing project load", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-corrupt-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const goodCheck = makeSampleDataCheck({ id: "chk-good" });
  const badJsonCheck = makeSampleDataCheck({ id: "chk-bad-json" });
  const badSchemaCheck = makeSampleDataCheck({ id: "chk-bad-schema" });
  const claim = makeSampleClaim({
    id: "clm-keep",
    text: "Wild-type growth rises by {{chk-good:wt_rise_pct:.1f}}%.",
    evidence: [
      { checkId: "chk-good", role: "primary" },
      { checkId: "chk-bad-json", role: "context" },
      { checkId: "chk-bad-schema", role: "context" },
    ],
  });

  const created = await createProjectFolder(dir, {
    id: "corrupt-isolation",
    title: "Corrupt Check Isolation",
    question: "Does one corrupt check block loading the project?",
    claims: [claim],
    checks: {
      [goodCheck.id]: goodCheck,
      [badJsonCheck.id]: badJsonCheck,
      [badSchemaCheck.id]: badSchemaCheck,
    },
    createdAt: "2026-12-20T00:00:00Z",
  });

  // Corrupt one check with truncated JSON, one with an invalid schema verdict, and one with ONLY a corrupt row-fingerprints.json.
  const fpOnlyCheck = makeSampleDataCheck({ id: "chk-fp-corrupt" });
  const contradictingCheck = makeSampleDataCheck({ id: "chk-contra-corrupt", verdict: "contradicts" });
  const contraClaim = makeSampleClaim({
    id: "clm-contra",
    text: "Claim with a contradicting check.",
    evidence: [
      { checkId: "chk-good", role: "primary" },
      { checkId: "chk-contra-corrupt", role: "replication" },
    ],
  });
  await writeProject(dir, {
    ...created,
    claims: [claim, contraClaim],
    checks: {
      ...created.checks,
      [fpOnlyCheck.id]: fpOnlyCheck,
      [contradictingCheck.id]: contradictingCheck,
    },
  });

  const corruptJsonRaw = '{"id":"chk-bad-json",';
  const corruptSchemaRaw = JSON.stringify({ id: "chk-bad-schema", kind: "data", verdict: "not-a-verdict" });
  const corruptFpRaw = "{truncated-fp";
  const keptFpRaw = '{"rowhash1":2}\n';
  await writeFile(path.join(dir, "checks", "chk-bad-json", "check.json"), corruptJsonRaw, "utf8");
  await writeFile(path.join(dir, "checks", "chk-bad-json", "row-fingerprints.json"), keptFpRaw, "utf8");
  await writeFile(path.join(dir, "checks", "chk-bad-schema", "check.json"), corruptSchemaRaw, "utf8");
  await writeFile(path.join(dir, "checks", "chk-fp-corrupt", "row-fingerprints.json"), corruptFpRaw, "utf8");
  await writeFile(path.join(dir, "checks", "chk-contra-corrupt", "check.json"), "{corrupt-contra", "utf8");

  const loaded = await readProject(dir);
  assert.deepEqual(loaded.checks["chk-good"], goodCheck);
  assert.deepEqual(loaded.claims, [claim, contraClaim]);

  // 1. Corrupt row-fingerprints.json alone preserves the healthy check and marks rowFingerprintsTruncated = true!
  assert.equal(loaded.checks["chk-fp-corrupt"]?.verdict, "supports");
  assert.equal(loaded.checks["chk-fp-corrupt"]?.dataUnit.rowFingerprintsTruncated, true);

  for (const corruptId of ["chk-bad-json", "chk-bad-schema", "chk-contra-corrupt"]) {
    const placeholder = loaded.checks[corruptId];
    assert.ok(placeholder, `Expected synthetic placeholder for ${corruptId}`);
    assert.equal(placeholder.id, corruptId);
    assert.equal(placeholder.kind, "data");
    assert.equal(placeholder.role, "context");
    assert.equal(placeholder.verdict, "failed");
    assert.equal(placeholder.title, `Corrupt check (${corruptId})`);
    assert.equal(placeholder.summary, "Check file could not be read (corrupt check.json)");
    assert.equal(placeholder.createdAt, created.createdAt);
    validateCheck(placeholder);
  }

  // 2. Saving an unrelated edit MUST NOT overwrite any corrupt check.json or delete its row-fingerprints.json!
  await writeProject(dir, { ...loaded, title: "Renamed After Corrupt Load" });
  assert.equal(
    await readFile(path.join(dir, "checks", "chk-bad-json", "check.json"), "utf8"),
    corruptJsonRaw,
    "Unrelated save must not overwrite corrupt check.json with placeholder",
  );
  assert.equal(
    await readFile(path.join(dir, "checks", "chk-bad-json", "row-fingerprints.json"), "utf8"),
    keptFpRaw,
    "Unrelated save must not delete row-fingerprints.json alongside corrupt check.json",
  );
  assert.equal(
    await readFile(path.join(dir, "checks", "chk-bad-schema", "check.json"), "utf8"),
    corruptSchemaRaw,
    "Unrelated save must not overwrite invalid-schema check.json",
  );
  assert.equal(
    await readFile(path.join(dir, "checks", "chk-fp-corrupt", "row-fingerprints.json"), "utf8"),
    corruptFpRaw,
    "Unrelated save must preserve corrupt row-fingerprints.json sidecar",
  );

  // 3. Corrupting a contradicting check must mark its linked claim stale/needs-attention (never silently observed)!
  const evaluated = evaluateProject(loaded);
  const evalContra = evaluated.claims.find((c) => c.claim.id === "clm-contra");
  assert.equal(evalContra?.primaryStatus, "stale", "Corrupt linked check must flag claim as stale");
  assert.ok(
    (evalContra?.staleReasons ?? []).some((r) => r.includes("chk-contra-corrupt")),
    "staleReasons must explain which check file was unreadable",
  );

  // Corrupting claims.json or project.json must still fail loudly.
  await writeFile(path.join(dir, "claims.json"), "{corrupt claims", "utf8");
  await assert.rejects(() => readProject(dir));
});
