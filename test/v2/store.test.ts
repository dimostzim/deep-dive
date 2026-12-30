import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { profileCsvFile, profileCsvFileStreaming } from "../../src/v2/csv-profile.ts";
import { evaluateProject } from "../../src/v2/evaluator.ts";
import {
  classifyInputFileFromPath,
  classifyInputFileKind,
  detectTabularLayout,
  readTabularPrefixDecoded,
} from "../../src/v2/tabular-format.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  createProjectFolder,
  extractCsvDataUnit,
  extractMultiFileTabularDataUnit,
  hashSourceFile,
  isValidId,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  ROW_FINGERPRINT_CAP,
  sha256File,
  sha256Text,
  validateCheck,
  validateClaim,
  validateProject,
  validateSourceSamplingRecord,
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

test("v1.4 T2: extractCsvDataUnit handles semicolon delimiter, unnamed leading index, and duplicate headers consistently", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-store-tabular-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const semiPath = path.join(dir, "euro.csv");
  await writeFile(
    semiPath,
    [
      ";sample_id;score;score",
      "0;S1;10.5;100.1",
      "1;S2;12.0;200.2",
      "2;S3;10.5;300.3",
    ].join("\n"),
    "utf8",
  );

  const unit = await extractCsvDataUnit(semiPath, { unitColumn: "sample_id", unitKind: "global" });
  assert.deepEqual(unit.unitIds, ["S1", "S2", "S3"]);
  assert.equal(Object.keys(unit.rowFingerprintCounts).length, 3);

  // Also verify duplicate header disambiguation: changing only `score__2` changes the row fingerprint.
  const semiModPath = path.join(dir, "euro-mod.csv");
  await writeFile(
    semiModPath,
    [
      ";sample_id;score;score",
      "0;S1;10.5;999.9",
      "1;S2;12.0;200.2",
      "2;S3;10.5;300.3",
    ].join("\n"),
    "utf8",
  );
  const unitMod = await extractCsvDataUnit(semiModPath, { unitColumn: "sample_id", unitKind: "global" });
  assert.notDeepEqual(unit.rowFingerprintCounts, unitMod.rowFingerprintCounts);
});

test("Speedup regressions: frozen rowFingerprintCounts WeakSet safety, parallel readProject sorted order, and stat-keyed result.json LRU cache", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-store-speedup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Mutable rowFingerprintCounts is NEVER memoized in WeakSet: mutating after validation is still caught!
  const mutableCounts: Record<string, number> = { "row-a": 1 };
  const mutableCheck = makeSampleDataCheck({
    id: "chk-mutable",
    dataUnit: {
      unitIds: [],
      inputHashes: ["h1"],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: mutableCounts,
    },
  });
  validateCheck(mutableCheck);
  mutableCounts["row-bad"] = -5;
  assert.throws(() => validateCheck(mutableCheck), /must be a positive integer/);

  // 2. Parallel readProject with 20 checks returns deterministically sorted check keys and honors result.json LRU cache.
  const projDir = path.join(dir, "proj-many");
  await mkdir(path.join(projDir, "sources"), { recursive: true });
  await writeFile(path.join(projDir, "sources", "input.csv"), "id,val\n1,10\n", "utf8");
  const checks: Record<string, Check> = {};
  const checkIds: string[] = [];
  for (let i = 20; i >= 1; i -= 1) {
    const cid = `chk-${String(i).padStart(2, "0")}`;
    checkIds.push(cid);
    checks[cid] = makeSampleDataCheck({
      id: cid,
      declaredInputs: ["input.csv"],
      scriptPath: `checks/${cid}/script.py`,
      paramsPath: `checks/${cid}/params.json`,
      outDir: `checks/${cid}/out`,
      dataUnit: {
        unitIds: [],
        inputHashes: ["h1"],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: { [`fp-${cid}`]: 1 },
      },
      result: { verdict: "supports", summary: `Check ${cid}`, metrics: { v: i } },
    });
  }
  await createProjectFolder(projDir, {
    id: "many-checks",
    title: "Many Checks",
    question: "Do parallel loads stay sorted and cache result.json safely?",
    checks,
  });
  for (const cid of checkIds) {
    await writeCheckFiles(projDir, checks[cid]!, { script: `print(${cid.slice(-2)})\n`, params: { k: cid } });
    await writeFile(
      path.join(projDir, "checks", cid, "out", "result.json"),
      JSON.stringify({ verdict: "supports", summary: `Check ${cid}`, metrics: { v: Number(cid.slice(-2)) } }),
      "utf8",
    );
  }

  const loaded = await readProject(projDir);
  assert.deepEqual(Object.keys(loaded.checks), [...checkIds].sort());
  assert.equal(Object.isFrozen(loaded.checks["chk-01"]!.dataUnit.rowFingerprintCounts), true);

  // First readOnDiskCheckHashes populates result.json cache; second hits cache; modifying invalidates cache.
  const hashes1 = await readOnDiskCheckHashes(projDir, loaded);
  const hashes2 = await readOnDiskCheckHashes(projDir, loaded);
  assert.equal(hashes1["chk-01"]?.resultMatchesCached, true);
  assert.equal(hashes2["chk-01"]?.resultMatchesCached, true);
  assert.equal(hashes1["chk-01"]?.resultHash, hashes2["chk-01"]?.resultHash);

  const resPath = path.join(projDir, "checks", "chk-01", "out", "result.json");
  await writeFile(
    resPath,
    JSON.stringify({ verdict: "supports", summary: "Check chk-01", metrics: { v: 999 } }),
    "utf8",
  );
  const hashes3 = await readOnDiskCheckHashes(projDir, loaded);
  assert.equal(hashes3["chk-01"]?.resultMatchesCached, false);
  assert.notEqual(hashes3["chk-01"]?.resultHash, hashes1["chk-01"]?.resultHash);

  // Deleting result.json invalidates cache and clears resultHash.
  await rm(resPath);
  const hashes4 = await readOnDiskCheckHashes(projDir, loaded);
  assert.equal(hashes4["chk-01"]?.resultHash, undefined);
});

test("Duo R1 Store regressions (MF #1, MF #2, MF #14): sampleIdColumn, rowFingerprintsMissing on deleted sidecar, and whole-set writeProject rollback", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-store-r1-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // 1. MF #1: validateSourceSamplingRecord trims & preserves optional sampleIdColumn, rejects blank;
  //    extractCsvDataUnit honors preferred sampleIdColumn and records unitColumnByInput[sourceFile].
  const validRec = validateSourceSamplingRecord(
    {
      sourceFile: "cohort-a.csv",
      sourceHash: "a".repeat(64),
      sampledPopulation: "UK adults",
      sampleIdSystem: "UKB_EID",
      sampleIdColumn: "  eid  ",
      cohortId: "cohort-a",
      confirmedBy: "scientist",
      confirmedAt: "2026-12-28T00:00:00Z",
    },
    "rec",
  );
  assert.equal(validRec.sampleIdColumn, "eid");
  assert.throws(
    () =>
      validateSourceSamplingRecord(
        { ...validRec, sampleIdColumn: "   " },
        "rec",
      ),
    /sampleIdColumn must be a non-empty string/,
  );

  const csvPath = path.join(dir, "cohort-a.csv");
  await writeFile(csvPath, "site,eid,score\nS1,E101,10.5\nS2,E102,11.2\n", "utf8");
  const extracted = await extractCsvDataUnit(csvPath, {
    unitColumn: "site",
    sampleIdColumn: "eid",
    sourceFile: "cohort-a.csv",
    unitKind: "global",
  });
  assert.equal(extracted.unitColumn, "eid");
  assert.deepEqual(extracted.unitColumnByInput, { "cohort-a.csv": "eid" });
  assert.deepEqual(extracted.unitIds, ["E101", "E102"]);

  // 2. MF #2: deleting checks/<id>/row-fingerprints.json on a tabular data check marks rowFingerprintsMissing = true.
  const projDir = path.join(dir, "proj-r1");
  await mkdir(path.join(projDir, "sources"), { recursive: true });
  await writeFile(path.join(projDir, "sources", "cohort-a.csv"), "site,eid,score\nS1,E101,10.5\nS2,E102,11.2\n", "utf8");
  const chk1 = makeSampleDataCheck({
    id: "chk-a",
    declaredInputs: ["cohort-a.csv"],
    scriptPath: "checks/chk-a/script.py",
    paramsPath: "checks/chk-a/params.json",
    outDir: "checks/chk-a/out",
    dataUnit: extracted,
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: "s".repeat(64),
      paramsHash: "p".repeat(64),
      inputHashes: { "cohort-a.csv": extracted.inputHashes[0]! },
      resultHash: "r".repeat(64),
      exitCode: 0,
      durationMs: 10,
      ranAt: "2026-12-28T00:00:00Z",
    },
  });
  await createProjectFolder(projDir, {
    id: "proj-r1",
    title: "Original Title",
    question: "Q?",
    checks: { "chk-a": chk1 },
  });

  const fpPath = path.join(projDir, "checks", "chk-a", "row-fingerprints.json");
  const origFpRaw = await readFile(fpPath, "utf8");
  const origCheckJsonRaw = await readFile(path.join(projDir, "checks", "chk-a", "check.json"), "utf8");
  const origClaimsRaw = await readFile(path.join(projDir, "claims.json"), "utf8");

  await rm(fpPath);
  const loadedMissingFp = await readProject(projDir);
  assert.equal(loadedMissingFp.checks["chk-a"]?.dataUnit.rowFingerprintsMissing, true);
  assert.deepEqual(loadedMissingFp.checks["chk-a"]?.dataUnit.rowFingerprintCounts, {});

  // Restore original row-fingerprints.json and verify clean load clears rowFingerprintsMissing.
  await writeFile(fpPath, origFpRaw, "utf8");
  const loadedRestored = await readProject(projDir);
  assert.equal(loadedRestored.checks["chk-a"]?.dataUnit.rowFingerprintsMissing, undefined);
  assert.deepEqual(loadedRestored.checks["chk-a"]?.dataUnit.rowFingerprintCounts, extracted.rowFingerprintCounts);

  // 3. MF #14: Whole-set atomic rollback in writeProject when project.json write fails mid-way
  //    after checks/chk-a/check.json and row-fingerprints.json were overwritten (and a new check written).
  const modifiedChkA: Check = {
    ...chk1,
    summary: "MODIFIED SUMMARY THAT MUST BE ROLLED BACK",
    dataUnit: {
      ...chk1.dataUnit,
      rowFingerprintCounts: { ["f".repeat(64)]: 99 },
    },
  };
  const brandNewChkB = makeSampleDataCheck({
    id: "chk-b-new",
    declaredInputs: ["cohort-a.csv"],
    dataUnit: {
      ...extracted,
      rowFingerprintCounts: { ["e".repeat(64)]: 7 },
    },
  });

  // Make top-level projDir read-only so check files under checks/ succeed, then claims.json/project.json fail!
  await chmod(projDir, 0o555);
  try {
    await assert.rejects(
      writeProject(projDir, {
        ...loadedRestored,
        title: "Title That Must Fail",
        checks: {
          "chk-a": modifiedChkA,
          "chk-b-new": brandNewChkB,
        },
        updatedAt: "2026-12-28T01:00:00Z",
      }),
    );
  } finally {
    await chmod(projDir, 0o755);
  }

  // Verify chk-a/check.json, chk-a/row-fingerprints.json, and claims.json were restored byte-for-byte,
  // and newly written chk-b-new files were removed!
  assert.equal(await readFile(path.join(projDir, "checks", "chk-a", "check.json"), "utf8"), origCheckJsonRaw);
  assert.equal(await readFile(fpPath, "utf8"), origFpRaw);
  assert.equal(await readFile(path.join(projDir, "claims.json"), "utf8"), origClaimsRaw);
  await assert.rejects(readFile(path.join(projDir, "checks", "chk-b-new", "check.json"), "utf8"));
  await assert.rejects(readFile(path.join(projDir, "checks", "chk-b-new", "row-fingerprints.json"), "utf8"));

  const reloadedAfterRollback = await readProject(projDir);
  assert.equal(reloadedAfterRollback.title, "Original Title");
  assert.equal(reloadedAfterRollback.checks["chk-a"]?.summary, chk1.summary);
  assert.deepEqual(reloadedAfterRollback.checks["chk-a"]?.dataUnit.rowFingerprintCounts, extracted.rowFingerprintCounts);
  assert.equal(reloadedAfterRollback.checks["chk-b-new"], undefined);
});

test("Duo R2 store regressions (MF #2 empty row-fingerprints.json, Decision 2/MF #8 validation, SF #12 writeCheckFiles rollback)", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-store-r2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const csvPath = path.join(dir, "sources", "cohort.csv");
  await mkdir(path.join(dir, "sources"), { recursive: true });
  await writeFile(csvPath, "pid,val\nP1,1.5\nP2,2.5\n", "utf8");
  const du = await extractCsvDataUnit(csvPath, { unitColumn: "pid", unitKind: "global", sourceFile: "cohort.csv" });

  const chk: Check = {
    id: "chk-tab",
    kind: "data",
    title: "Tabular check",
    role: "primary",
    verdict: "supports",
    summary: "ok",
    dataUnit: du,
    declaredInputs: ["cohort.csv"],
    result: { verdict: "supports", summary: "ok", metrics: { m: 1 } },
    lastRun: {
      command: "python3",
      args: ["script.py"],
      pythonVersion: "3.12.0",
      scriptHash: sha256Text("s"),
      paramsHash: sha256Text("p"),
      inputHashes: { "cohort.csv": du.inputHashes[0]! },
      resultHash: sha256Text("r"),
      exitCode: 0,
      durationMs: 5,
      ranAt: "2026-12-29T00:00:00Z",
    },
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-29T00:00:00Z",
  };
  await createProjectFolder(dir, {
    id: "proj-store-r2",
    title: "Store R2",
    question: "Does empty row-fingerprints.json mark missing?",
    claims: [],
    checks: { [chk.id]: chk },
    createdAt: "2026-12-29T00:00:00Z",
    updatedAt: "2026-12-29T00:00:00Z",
  });

  // MF #2: Overwrite sidecar row-fingerprints.json with empty {} -> readProject MUST set rowFingerprintsMissing = true!
  await writeFile(path.join(dir, "checks", "chk-tab", "row-fingerprints.json"), "{}\n", "utf8");
  const reloadedEmptyFp = await readProject(dir);
  assert.equal(reloadedEmptyFp.checks["chk-tab"]?.dataUnit.rowFingerprintsMissing, true);

  // Decision 2 & MF #8 & MF #10c & MF #12: validateCheck enforces 64-char lowercase hex SHA-256 unitIdHashes,
  // supersedesMeta.claimIds, and supersedesMeta.claimRoles.
  const validSha = "a".repeat(64);
  assert.doesNotThrow(() =>
    validateCheck({
      ...chk,
      dataUnit: { ...du, unitIds: [], unitIdHashes: [validSha] },
      supersedesCheckId: "chk-old",
      supersedesMeta: {
        claimId: "clm-x",
        claimIds: ["clm-x", "clm-y"],
        claimRoles: { "clm-x": "primary", "clm-y": "replication" },
        role: "primary",
      },
    }),
  );
  for (const badHash of ["", "abc123", "A".repeat(64), "g".repeat(64), "a".repeat(63)]) {
    assert.throws(
      () =>
        validateCheck({
          ...chk,
          dataUnit: { ...du, unitIdHashes: [badHash] },
        }),
      /unitIdHashes\[0\].*64-character lowercase hex SHA-256/,
    );
  }
  assert.throws(
    () =>
      validateCheck({
        ...chk,
        supersedesCheckId: "chk-old",
        supersedesMeta: { claimId: "clm-x", claimIds: [], role: "primary" },
      }),
    /claimIds must be non-empty/,
  );
  assert.throws(
    () =>
      validateCheck({
        ...chk,
        supersedesCheckId: "chk-old",
        supersedesMeta: {
          claimId: "clm-x",
          claimRoles: { "clm-x": "invalid-role" as unknown as "primary" },
          role: "primary",
        },
      }),
    /supersedesMeta\.claimRoles\["clm-x"\]/,
  );

  // SF Sample IDs: ROW_FINGERPRINT_CAP exported, blank cells skipped cleanly in confirmed sampleIdColumn,
  // all-blank column preserves unitColumnByInput, and tabular + PDF/notes does NOT set rowFingerprintsTruncated.
  assert.equal(ROW_FINGERPRINT_CAP, 100_000);
  const partialBlankCsv = path.join(dir, "partial-blank.csv");
  await writeFile(partialBlankCsv, "pid,val\nP1,1.0\n   ,2.0\nP3,3.0\n", "utf8");
  const partialUnit = await extractCsvDataUnit(partialBlankCsv, {
    sampleIdColumn: "pid",
    sourceFile: "partial-blank.csv",
    unitKind: "global",
  });
  assert.deepEqual(partialUnit.unitIds, ["P1", "P3"]);
  assert.equal(partialUnit.unitColumn, "pid");
  assert.deepEqual(partialUnit.unitColumnByInput, { "partial-blank.csv": "pid" });

  const allBlankCsv = path.join(dir, "all-blank.csv");
  await writeFile(allBlankCsv, "pid,val\n,1.0\n   ,2.0\n", "utf8");
  const allBlankUnit = await extractCsvDataUnit(allBlankCsv, {
    sampleIdColumn: "pid",
    sourceFile: "all-blank.csv",
    unitKind: "global",
  });
  assert.deepEqual(allBlankUnit.unitIds, []);
  assert.equal(allBlankUnit.unitColumn, "pid");
  assert.deepEqual(allBlankUnit.unitColumnByInput, { "all-blank.csv": "pid" });

  const pdfPath = path.join(dir, "protocol.pdf");
  await writeFile(pdfPath, "%PDF-1.4\nprotocol notes\n", "utf8");
  const mixedUnit = await extractMultiFileTabularDataUnit(
    [
      { relPath: "partial-blank.csv", absPath: partialBlankCsv, isTabular: true, fileKind: "tabular" },
      { relPath: "protocol.pdf", absPath: pdfPath, isTabular: false, fileKind: "pdf" },
    ],
    {
      sampleIdColumnByInput: { "partial-blank.csv": "pid" },
      unitKind: "global",
      cohortIds: [],
      derivedFromHashes: [],
    },
  );
  assert.equal(mixedUnit.rowFingerprintsTruncated, undefined);
  assert.deepEqual(mixedUnit.unitIds, ["P1", "P3"]);
  assert.deepEqual(mixedUnit.unitColumnByInput, { "partial-blank.csv": "pid" });

  const mixedAllBlank = await extractMultiFileTabularDataUnit(
    [
      { relPath: "all-blank.csv", absPath: allBlankCsv, isTabular: true, fileKind: "tabular" },
      { relPath: "protocol.pdf", absPath: pdfPath, isTabular: false, fileKind: "pdf" },
    ],
    {
      sampleIdColumnByInput: { "all-blank.csv": "pid" },
      unitKind: "global",
      cohortIds: [],
      derivedFromHashes: [],
    },
  );
  assert.equal(mixedAllBlank.rowFingerprintsTruncated, undefined);
  assert.deepEqual(mixedAllBlank.unitIds, []);
  assert.deepEqual(mixedAllBlank.unitColumnByInput, { "all-blank.csv": "pid" });

  // SF #12: writeCheckFiles failure leaves NO unlinked check.json on disk!
  const chkBadParams: Check = { ...chk, id: "chk-bad-params" };
  await assert.rejects(
    () =>
      writeCheckFiles(dir, chkBadParams, {
        script: "print('hi')\n",
        params: "not-an-object" as unknown as Record<string, unknown>,
      }),
    /must be a plain object/,
  );
  await assert.rejects(readFile(path.join(dir, "checks", "chk-bad-params", "check.json"), "utf8"));
});

test("Duo R4 store regressions (MF #10 partial blank sampleIdColumn & table+PDF IDs, SF damaged row-fingerprints.json across spreads, schema validation for new fields)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r4-store-"));
  try {
    // 1. Validate new schema fields: hasMissingUnitIds, builtInBreakItKind, surroundingContext, inconclusiveReason.
    const validCheck = makeSampleDataCheck({
      builtInBreakItKind: "label-permutation",
      dataUnit: {
        ...makeSampleDataCheck().dataUnit,
        hasMissingUnitIds: true,
      },
    });
    assert.doesNotThrow(() => validateCheck(validCheck));
    assert.throws(
      () => validateCheck({ ...validCheck, dataUnit: { ...validCheck.dataUnit, hasMissingUnitIds: "yes" as unknown as boolean } }),
      /hasMissingUnitIds must be a boolean/,
    );
    assert.throws(
      () => validateCheck({ ...validCheck, builtInBreakItKind: "   " }),
      /builtInBreakItKind/,
    );
    const validPassage: Check = {
      id: "chk-passage-r4",
      kind: "passage",
      title: "Passage check",
      role: "context",
      verdict: "inconclusive",
      summary: "Ambiguous quote",
      dataUnit: { unitIds: [], inputHashes: ["c".repeat(64)], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      declaredInputs: ["paper.pdf"],
      passage: {
        sourceFile: "paper.pdf",
        sourceHash: "c".repeat(64),
        page: 2,
        quote: "Results were suggestive.",
        surroundingContext: "Although trends appeared positive, results were suggestive.",
        inconclusiveReason: "Qualified language without numerical effect.",
      },
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-29T00:00:00Z",
    };
    assert.doesNotThrow(() => validateCheck(validPassage));
    assert.throws(
      () => validateCheck({ ...validPassage, passage: { ...validPassage.passage!, surroundingContext: 123 as unknown as string } }),
      /surroundingContext must be a string/,
    );
    assert.throws(
      () => validateCheck({ ...validPassage, passage: { ...validPassage.passage!, inconclusiveReason: false as unknown as string } }),
      /inconclusiveReason must be a string/,
    );

    // 2. MF #10: Partial blank sampleIdColumn retains all non-empty unitIds AND sets hasMissingUnitIds: true;
    //    multi-file table + protocol PDF retains the table's unitIds!
    const partialBlankPath = path.join(root, "partial.csv");
    const pdfPath = path.join(root, "protocol.pdf");
    await writeFile(partialBlankPath, "pid,val\nP1,1.0\n,2.0\nP2,3.0\n", "utf8");
    await writeFile(pdfPath, "%PDF-1.7\n1 0 obj\n", "utf8");
    const singleUnit = await extractCsvDataUnit(partialBlankPath, {
      sampleIdColumn: "pid",
      sourceFile: "partial.csv",
      unitKind: "global",
    });
    assert.deepEqual(singleUnit.unitIds, ["P1", "P2"]);
    assert.equal(singleUnit.hasMissingUnitIds, true);

    const multiUnit = await extractMultiFileTabularDataUnit(
      [
        { relPath: "partial.csv", absPath: partialBlankPath, isTabular: true, fileKind: "tabular" },
        { relPath: "protocol.pdf", absPath: pdfPath, isTabular: false, fileKind: "pdf" },
      ],
      {
        sampleIdColumnByInput: { "partial.csv": "pid" },
        unitKind: "global",
        cohortIds: ["c1"],
        derivedFromHashes: [],
      },
    );
    assert.deepEqual(multiUnit.unitIds, ["P1", "P2"]);
    assert.equal(multiUnit.hasMissingUnitIds, true);

    // 3. SF Damaged row-fingerprints.json: Spreading `{ ...check }` during sampling confirmation MUST NOT delete
    //    a damaged row-fingerprints.json file on disk!
    const projDir = path.join(root, "proj-damaged-fp");
    const proj = await createProjectFolder(projDir, {
      id: "proj-damaged-fp",
      title: "Damaged FP Test",
      question: "Does damaged sidecar survive check spread?",
      createdAt: "2026-12-29T00:00:00Z",
    });
    const chk = makeSampleDataCheck({ id: "chk-fp-1", declaredInputs: ["partial.csv"] });
    await writeProject(projDir, { ...proj, checks: { [chk.id]: chk } });
    const fpPath = path.join(projDir, "checks", chk.id, "row-fingerprints.json");
    await writeFile(fpPath, "{corrupt json!!!", "utf8");

    const loaded = await readProject(projDir);
    assert.equal(loaded.checks[chk.id]?.dataUnit.rowFingerprintsMissing, true);
    // Simulate sampling confirmation creating a fresh shallow-copied check object (`{ ...check }`):
    const copiedCheck: Check = {
      ...loaded.checks[chk.id]!,
      dataUnit: { ...loaded.checks[chk.id]!.dataUnit },
    };
    await writeProject(projDir, {
      ...loaded,
      checks: { [chk.id]: copiedCheck },
    });
    // Damaged row-fingerprints.json MUST STILL EXIST on disk untouched!
    assert.equal(await readFile(fpPath, "utf8"), "{corrupt json!!!");
    const reloaded = await readProject(projDir);
    assert.equal(reloaded.checks[chk.id]?.dataUnit.rowFingerprintsMissing, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Duo R5 store regressions (SF NA sample ID sentinels, legacyExitZeroFailedChecks keyed by realpath+id, preserve existing {} row-fingerprints.json)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r5-store-"));
  try {
    // 1. Missing-value sentinels in confirmed sampleIdColumn set hasMissingUnitIds=true and NEVER appear in unitIds!
    const sentinelCsv = path.join(root, "sentinels.csv");
    await writeFile(
      sentinelCsv,
      [
        "pid,arm,val",
        "P1,drug,1.0",
        "NA,ctrl,2.0",
        "N/A,drug,3.0",
        "NaN,ctrl,4.0",
        "null,drug,5.0",
        "None,ctrl,6.0",
        ".,drug,7.0",
        ",ctrl,8.0",
        "P2,drug,9.0",
      ].join("\n") + "\n",
      "utf8",
    );
    const extracted = await extractCsvDataUnit(sentinelCsv, {
      sampleIdColumn: "pid",
      sourceFile: "sentinels.csv",
      unitKind: "global",
      cohortIds: ["c1"],
    });
    assert.deepEqual(extracted.unitIds, ["P1", "P2"]);
    assert.equal(extracted.hasMissingUnitIds, true);

    // 2. legacyExitZeroFailedChecks keyed by `${realpath(projectDir)}::${check.id}` survives object cloning!
    const projDir = path.join(root, "proj-r5");
    await createProjectFolder(projDir, {
      id: "proj-r5",
      title: "Legacy & Empty FP Test",
      question: "Do legacy exit-0 failed checks survive cloning and does {} row-fingerprints.json stay untouched?",
      createdAt: "2026-12-29T00:00:00Z",
    });
    const legacyCheck: Check = {
      ...makeSampleDataCheck({ id: "chk-legacy-0", declaredInputs: ["sentinels.csv"] }),
      verdict: "failed",
      result: { verdict: "failed", summary: "legacy fail", metrics: {} },
    };
    await mkdir(path.join(projDir, "checks", "chk-legacy-0"), { recursive: true });
    await writeFile(
      path.join(projDir, "checks", "chk-legacy-0", "check.json"),
      `${JSON.stringify(legacyCheck, null, 2)}\n`,
      "utf8",
    );
    // Also place an existing `{}` row-fingerprints.json on disk!
    const emptyFpPath = path.join(projDir, "checks", "chk-legacy-0", "row-fingerprints.json");
    await writeFile(emptyFpPath, "{}\n", "utf8");

    const loaded = await readProject(projDir);
    assert.equal(loaded.checks["chk-legacy-0"]?.verdict, "failed");
    assert.equal(loaded.checks["chk-legacy-0"]?.dataUnit.rowFingerprintsMissing, true);

    // Clone the entire project via structuredClone (new object identity!) and save an unrelated title change.
    const cloned = structuredClone(loaded);
    cloned.title = "Updated Title After Clone";
    await assert.doesNotReject(() => writeProject(projDir, cloned));

    // Existing `{}` row-fingerprints.json MUST NOT have been deleted by unrelated save!
    assert.equal(await readFile(emptyFpPath, "utf8"), "{}\n");

    // Brand-new check with exitCode 0 and verdict "failed" MUST still be rejected!
    const brandNewBad: Check = {
      ...legacyCheck,
      id: "chk-brand-new-bad",
    };
    await assert.rejects(
      () => writeProject(projDir, { ...cloned, checks: { ...cloned.checks, [brandNewBad.id]: brandNewBad } }),
      /exitCode 0 cannot record verdict "failed"/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Sweep 1 gzip prefix regressions: empty valid .gz reports empty (not binary bytes), corrupt .gz fails fatally in multi-file extraction while classifyInputFileFromPath returns other", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sweep1-gz-"));
  try {
    const goodCsvPath = path.join(root, "good.csv");
    const emptyGzPath = path.join(root, "empty.csv.gz");
    const corruptDataGzPath = path.join(root, "corrupt-data.csv.gz");
    const truncatedGzPath = path.join(root, "truncated.csv.gz");

    await writeFile(goodCsvPath, "sample_id,val\nS1,1.0\nS2,2.0\n", "utf8");
    await writeFile(emptyGzPath, gzipSync(Buffer.alloc(0)));
    // Valid 10-byte gzip header followed by invalid deflate block -> Z_DATA_ERROR with 0 output bytes.
    await writeFile(
      corruptDataGzPath,
      Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]),
    );
    // Truncated gzip header -> Z_BUF_ERROR with 0 output bytes.
    await writeFile(truncatedGzPath, gzipSync(Buffer.from("sample_id,val\nS1,1\n")).subarray(0, 5));

    // 1. Valid empty `.gz`: classified as "other", and readers report "empty" instead of "binary bytes".
    assert.equal(await classifyInputFileFromPath(emptyGzPath, "empty.csv.gz"), "other");
    await assert.rejects(() => extractCsvDataUnit(emptyGzPath), /is empty/i);
    await assert.rejects(() => profileCsvFile(emptyGzPath, "empty.csv.gz"), /is empty/i);
    await assert.rejects(() => profileCsvFileStreaming(emptyGzPath, "empty.csv.gz"), /is empty/i);

    // 2. Corrupt/truncated `.gz`: classifyInputFileFromPath falls back cleanly to "other",
    //    while extractCsvDataUnit and extractMultiFileTabularDataUnit propagate the fatal zlib error code.
    for (const [corruptPath, expectedCode] of [
      [corruptDataGzPath, "Z_DATA_ERROR"],
      [truncatedGzPath, "Z_BUF_ERROR"],
    ] as const) {
      assert.equal(await classifyInputFileFromPath(corruptPath, path.basename(corruptPath)), "other");
      await assert.rejects(
        () => extractCsvDataUnit(corruptPath),
        (err: unknown) =>
          typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === expectedCode,
        `extractCsvDataUnit must preserve ${expectedCode}`,
      );
      await assert.rejects(
        () =>
          extractMultiFileTabularDataUnit(
            [
              { relPath: "good.csv", absPath: goodCsvPath, isTabular: true, fileKind: "tabular" },
              { relPath: path.basename(corruptPath), absPath: corruptPath, isTabular: true, fileKind: "tabular" },
            ],
            {
              unitColumn: "sample_id",
              unitKind: "global",
              cohortIds: ["c1"],
              derivedFromHashes: [],
            },
          ),
        (err: unknown) =>
          typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === expectedCode,
        `extractMultiFileTabularDataUnit must rethrow fatal ${expectedCode}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R10 MF 1a & 1b store parity: ordinary TSV beats synthetic R row names, quoted title skips header, 1-col R NA preserved, and plain vs gzip 70k prefix match", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r10-store-"));
  try {
    // 1. Ordinary 2-col TSV with commas inside header and values
    const tsvText = [
      "sample_id\tmarkers, sorted",
      "S1\tTP53,EGFR,MYC",
      "S2\tTP53,FOS,AKT1",
      "S3\tMYC,CDK2,AKT2",
      "",
    ].join("\n");
    const tsvPath = path.join(root, "markers-sorted.csv");
    await writeFile(tsvPath, tsvText, "utf8");
    assert.equal(classifyInputFileKind("markers-sorted.csv", tsvText), "tabular");
    assert.equal(await classifyInputFileFromPath(tsvPath, "markers-sorted.csv"), "tabular");
    const [tsvProf, tsvUnit] = await Promise.all([
      profileCsvFile(tsvPath, "markers-sorted.csv"),
      extractCsvDataUnit(tsvPath, { sampleIdColumn: "sample_id", sourceFile: "markers-sorted.csv" }),
    ]);
    assert.equal(tsvProf.delimiter, "\t");
    assert.equal(tsvProf.hasRRowNames ?? false, false);
    assert.deepEqual(tsvProf.columns.map((c) => c.name), ["sample_id", "markers, sorted"]);
    assert.equal(tsvProf.rowCount, 3);
    assert.deepEqual(tsvUnit.unitIds, ["S1", "S2", "S3"]);

    // 2. Quoted multi-word title above 2-column categorical header
    const quotedTitleText = [
      '"Experiment Report 2026"',
      "Sample No.,Group",
      "S1,Ctrl",
      "S2,Treat",
      "",
    ].join("\n");
    const quotedTitlePath = path.join(root, "quoted-title.csv");
    await writeFile(quotedTitlePath, quotedTitleText, "utf8");
    assert.equal(classifyInputFileKind("quoted-title.csv", quotedTitleText), "tabular");
    assert.equal(await classifyInputFileFromPath(quotedTitlePath, "quoted-title.csv"), "tabular");
    const [quotedProf, quotedUnit] = await Promise.all([
      profileCsvFile(quotedTitlePath, "quoted-title.csv"),
      extractCsvDataUnit(quotedTitlePath, { sampleIdColumn: "Sample No.", sourceFile: "quoted-title.csv" }),
    ]);
    assert.equal(quotedProf.delimiter, ",");
    assert.equal(quotedProf.hasRRowNames ?? false, false);
    assert.equal(quotedProf.skippedPreambleLines, 1);
    assert.deepEqual(quotedProf.columns.map((c) => c.name), ["Sample No.", "Group"]);
    assert.equal(quotedProf.rowCount, 2);
    assert.deepEqual(quotedUnit.unitIds, ["S1", "S2"]);

    // 3. 1-col R write.table with NA in row 1 preserved
    const rNaText = '"value"\n"GeneA"\tNA\n"GeneB"\t8\n"GeneC"\t12\n';
    const rNaPath = path.join(root, "r-na.tsv");
    await writeFile(rNaPath, rNaText, "utf8");
    assert.equal(classifyInputFileKind("r-na.tsv", rNaText), "tabular");
    assert.equal(await classifyInputFileFromPath(rNaPath, "r-na.tsv"), "tabular");
    const [rNaProf, rNaUnit] = await Promise.all([
      profileCsvFile(rNaPath, "r-na.tsv"),
      extractCsvDataUnit(rNaPath, { sampleIdColumn: "__row_name", sourceFile: "r-na.tsv" }),
    ]);
    assert.equal(rNaProf.hasRRowNames, true);
    assert.deepEqual(rNaProf.columns.map((c) => c.name), ["__row_name", "value"]);
    assert.equal(rNaProf.rowCount, 3);
    assert.deepEqual(rNaUnit.unitIds, ["GeneA", "GeneB", "GeneC"]);

    // 4. Plain .csv and .csv.gz with `# instrument,meta,note,extra` + 70k note produce identical profiles and units
    const note70k = Array.from({ length: 70_000 }, (_, i) => String.fromCharCode(97 + ((i * 7 + (i >> 3)) % 26))).join("");
    const meta70k = [
      "# instrument,meta,note,extra",
      "site,condition,value,note",
      "SiteA,treated,NA,short",
      `SiteB,control,1,${note70k}`,
      "",
    ].join("\n");
    const plain70kPath = path.join(root, "meta-70k.csv");
    const gz70kPath = path.join(root, "meta-70k.csv.gz");
    await writeFile(plain70kPath, meta70k, "utf8");
    await writeFile(gz70kPath, gzipSync(Buffer.from(meta70k, "utf8")));
    const [plainProf, gzProf, plainUnit, gzUnit] = await Promise.all([
      profileCsvFile(plain70kPath, "meta-70k.csv"),
      profileCsvFile(gz70kPath, "meta-70k.csv.gz"),
      extractCsvDataUnit(plain70kPath, { sampleIdColumn: "site", sourceFile: "meta-70k.csv" }),
      extractCsvDataUnit(gz70kPath, { sampleIdColumn: "site", sourceFile: "meta-70k.csv.gz" }),
    ]);
    assert.deepEqual(plainProf.columns.map((c) => c.name), ["site", "condition", "value", "note"]);
    assert.deepEqual(gzProf.columns.map((c) => c.name), ["site", "condition", "value", "note"]);
    assert.deepEqual(plainUnit.unitIds, ["SiteA", "SiteB"]);
    assert.deepEqual(gzUnit.unitIds, ["SiteA", "SiteB"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R11 MF 1b & SF 4 store parity: 300k # + 3 NA rows, R-row-names blank extra >256 KiB, and quoted 1-col R header vs report title", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-r11-store-"));
  try {
    const note300k = Array.from({ length: 300_000 }, (_, i) =>
      String.fromCharCode(97 + ((i * 11 + (i >> 4)) % 26)),
    ).join("");

    // 1. Astra exact 300k `#` + 3 NA rows + numeric row in plain .csv and .csv.gz
    const astraCsv = [
      "# instrument,meta,note,extra",
      "site,condition,value,note",
      "X,A,NA,short",
      "Y,A,NA,short",
      "X,B,NA,short",
      `Y,B,1,${note300k}`,
      "",
    ].join("\n");
    const astraPlain = path.join(root, "astra-300k.csv");
    const astraGz = path.join(root, "astra-300k.csv.gz");
    await writeFile(astraPlain, astraCsv, "utf8");
    await writeFile(astraGz, gzipSync(Buffer.from(astraCsv, "utf8")));
    const [apProf, agProf, apUnit, agUnit] = await Promise.all([
      profileCsvFile(astraPlain, "astra-300k.csv"),
      profileCsvFile(astraGz, "astra-300k.csv.gz"),
      extractCsvDataUnit(astraPlain, { sampleIdColumn: "site", sourceFile: "astra-300k.csv" }),
      extractCsvDataUnit(astraGz, { sampleIdColumn: "site", sourceFile: "astra-300k.csv.gz" }),
    ]);
    for (const prof of [apProf, agProf]) {
      assert.deepEqual(prof.columns.map((c) => c.name), ["site", "condition", "value", "note"]);
      assert.equal(prof.skippedPreambleLines, 1);
      assert.equal(prof.rowCount, 4);
    }
    assert.deepEqual(apUnit.unitIds, ["X", "Y"]);
    assert.deepEqual(agUnit.unitIds, ["X", "Y"]);

    // 2. R row names with blank extra field on row 1 and non-blank row 2 past 256 KiB (plain .tsv and .tsv.gz)
    const rTsv = ["site\tcondition\tvalue\tnote", "S1\tX\tA\t1\t", `S2\tY\tB\t2\t${note300k}`, ""].join("\n");
    const rPlain = path.join(root, "r-blank-300k.tsv");
    const rGz = path.join(root, "r-blank-300k.tsv.gz");
    await writeFile(rPlain, rTsv, "utf8");
    await writeFile(rGz, gzipSync(Buffer.from(rTsv, "utf8")));
    const [rpProf, rgProf, rpUnit, rgUnit] = await Promise.all([
      profileCsvFile(rPlain, "r-blank-300k.tsv"),
      profileCsvFile(rGz, "r-blank-300k.tsv.gz"),
      extractCsvDataUnit(rPlain, { sampleIdColumn: "__row_name", sourceFile: "r-blank-300k.tsv" }),
      extractCsvDataUnit(rGz, { sampleIdColumn: "__row_name", sourceFile: "r-blank-300k.tsv.gz" }),
    ]);
    for (const prof of [rpProf, rgProf]) {
      assert.equal(prof.hasRRowNames, true);
      assert.deepEqual(prof.columns.map((c) => c.name), ["__row_name", "site", "condition", "value", "note"]);
      assert.equal(prof.rowCount, 2);
    }
    assert.deepEqual(rpUnit.unitIds, ["S1", "S2"]);
    assert.deepEqual(rgUnit.unitIds, ["S1", "S2"]);

    // 3. Quoted 1-col R header `"cell type"` stays R row names (preserving S1), alongside `"Experiment Report 2026"` title skip
    const cellTypeTsv = ['"cell type"', '"S1"\t"T cell"', '"S2"\t"B cell"', '"S3"\t"Monocyte"', ""].join("\n");
    const cellTypePath = path.join(root, "cell-type.tsv");
    await writeFile(cellTypePath, cellTypeTsv, "utf8");
    const [ctProf, ctUnit] = await Promise.all([
      profileCsvFile(cellTypePath, "cell-type.tsv"),
      extractCsvDataUnit(cellTypePath, { sampleIdColumn: "__row_name", sourceFile: "cell-type.tsv" }),
    ]);
    assert.equal(ctProf.hasRRowNames, true);
    assert.deepEqual(ctProf.columns.map((c) => c.name), ["__row_name", "cell type"]);
    assert.equal(ctProf.rowCount, 3);
    assert.deepEqual(ctUnit.unitIds, ["S1", "S2", "S3"]);

    const reportCsv = ['"Experiment Report 2026"', "Sample No.,Group", "S1,Ctrl", "S2,Treat", ""].join("\n");
    const reportPath = path.join(root, "report-2026.csv");
    await writeFile(reportPath, reportCsv, "utf8");
    const [repProf, repUnit] = await Promise.all([
      profileCsvFile(reportPath, "report-2026.csv"),
      extractCsvDataUnit(reportPath, { sampleIdColumn: "Sample No.", sourceFile: "report-2026.csv" }),
    ]);
    assert.equal(repProf.hasRRowNames ?? false, false);
    assert.equal(repProf.skippedPreambleLines, 1);
    assert.deepEqual(repProf.columns.map((c) => c.name), ["Sample No.", "Group"]);
    assert.equal(repProf.rowCount, 2);
    assert.deepEqual(repUnit.unitIds, ["S1", "S2"]);

    // 4. R12 Nonblocking #2: Quoted report title WITHOUT a year (`"Experiment Report"`) also skips the title line,
    //    while `"cell type"` above still stays R row names with 3 data rows.
    const reportNoYearCsv = ['"Experiment Report"', "Sample No.,Group", "S1,Ctrl", "S2,Treat", ""].join("\n");
    const reportNoYearPath = path.join(root, "report-no-year.csv");
    await writeFile(reportNoYearPath, reportNoYearCsv, "utf8");
    const [repNoYrProf, repNoYrUnit] = await Promise.all([
      profileCsvFile(reportNoYearPath, "report-no-year.csv"),
      extractCsvDataUnit(reportNoYearPath, { sampleIdColumn: "Sample No.", sourceFile: "report-no-year.csv" }),
    ]);
    assert.equal(repNoYrProf.hasRRowNames ?? false, false);
    assert.equal(repNoYrProf.skippedPreambleLines, 1);
    assert.deepEqual(repNoYrProf.columns.map((c) => c.name), ["Sample No.", "Group"]);
    assert.equal(repNoYrProf.rowCount, 2);
    assert.deepEqual(repNoYrUnit.unitIds, ["S1", "S2"]);

    // 5. R12 Nonblocking #1: Multi-byte UTF-8 sniffing parity — detectTabularLayout bounds full text by
    //    UTF-8 bytes (16 MiB) instead of UTF-16 code units, matching readTabularPrefixDecoded without
    //    splitting 4-byte surrogate pairs on the boundary.
    //    Row 0 ties `,` vs `;`; row 1's 2-byte UTF-8 quoted field extends past 16 MiB UTF-8 bytes (< 9M UTF-16
    //    code units) with a 4-byte emoji straddling the 16 MiB boundary; rows 2-3 beyond 16 MiB favor `;`.
    //    Under UTF-16 capping full text would see rows 2-3 and pick `;`, diverging from prefix decoding (`,`).
    const headerLine = "a,b;note\n";
    const row1Prefix = 'S1,x;"';
    const boundaryTarget = 16 * 1024 * 1024;
    const prefixBytes = Buffer.byteLength(headerLine + row1Prefix, "utf8");
    const padCount = Math.floor((boundaryTarget - prefixBytes - 2) / 2);
    const wideUtf8Csv =
      headerLine +
      row1Prefix +
      "é".repeat(padCount) +
      "🧬" +
      'ok"\nS2,x,y;plain\nS3,x,y;plain\n';
    assert.ok(wideUtf8Csv.length < boundaryTarget, "UTF-16 length should be well below 16M code units");
    assert.ok(Buffer.byteLength(wideUtf8Csv, "utf8") > boundaryTarget, "UTF-8 byte length must exceed 16 MiB");
    const wideUtf8Path = path.join(root, "wide-utf8.csv");
    await writeFile(wideUtf8Path, wideUtf8Csv, "utf8");
    const prefixDecoded = await readTabularPrefixDecoded(wideUtf8Path);
    assert.ok(prefixDecoded !== null);
    assert.equal(prefixDecoded.wasTruncated, true);
    const fullLayout = detectTabularLayout(wideUtf8Csv, "wide-utf8.csv");
    const prefixLayout = detectTabularLayout(prefixDecoded.text, "wide-utf8.csv", undefined, {
      wasTruncated: prefixDecoded.wasTruncated,
    });
    assert.equal(fullLayout.delimiter, ",");
    assert.deepEqual(fullLayout, prefixLayout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
