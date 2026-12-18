import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  EXPECTED_CORE_ASSERTIONS,
  EXPECTED_CORE_TOTAL_ASSERTIONS,
  formatBenchmarkMarkdown,
  runV2Benchmark,
  studentTCritical,
} from "../../src/v2/index.ts";

const REFERENCE_SOURCES_DIR = path.resolve("test/reference-board/sources");

test("studentTCritical matches exact textbook Student-t quantiles and rejects invalid arguments", () => {
  const cases: ReadonlyArray<{ df: number; alpha: number; expected: number }> = [
    { df: 1, alpha: 0.05, expected: 12.706205 },
    { df: 1, alpha: 0.01, expected: 63.656741 },
    { df: 2, alpha: 0.05, expected: 4.302653 },
    { df: 10, alpha: 0.05, expected: 2.228139 },
    { df: 100, alpha: 0.05, expected: 1.983972 },
  ];

  for (const { df, alpha, expected } of cases) {
    const actual = studentTCritical(df, alpha);
    assert.ok(
      Math.abs(actual - expected) <= 1e-6,
      `studentTCritical(df=${df}, alpha=${alpha}) = ${actual}, expected ${expected} (±1e-6)`,
    );
  }

  assert.throws(() => studentTCritical(0, 0.05), /degrees of freedom/);
  assert.throws(() => studentTCritical(-2, 0.05), /degrees of freedom/);
  assert.throws(() => studentTCritical(10, 0), /alpha/);
  assert.throws(() => studentTCritical(10, 1), /alpha/);
});

test("v2 core benchmark suite passes 100% of frozen assertions and renders scorecard + previews", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-bench-"));
  const workRoot = path.join(tempRoot, "work");
  const previewDir = path.join(tempRoot, "previews");

  try {
    const report = await runV2Benchmark({
      workRoot,
      referenceSourcesDir: REFERENCE_SOURCES_DIR,
      previewDir,
    });

    assert.equal(report.expectedCoreAssertions, EXPECTED_CORE_TOTAL_ASSERTIONS);
    assert.equal(report.totalAssertions, EXPECTED_CORE_TOTAL_ASSERTIONS);
    assert.equal(report.optionalRealData, undefined);

    const failureDetails = report.scenarios.flatMap((scenario) =>
      scenario.assertions
        .filter((a) => !a.passed)
        .map((a) => `${scenario.id}/${a.id}: ${a.detail}`),
    );
    assert.equal(
      report.failedAssertions,
      0,
      `Expected zero core failures, got ${report.failedAssertions}:\n${failureDetails.join("\n")}`,
    );
    assert.equal(report.passedAssertions, report.totalAssertions);
    assert.equal(report.allCorePassed, true);
    assert.equal(report.scenarios.length, Object.keys(EXPECTED_CORE_ASSERTIONS).length);

    for (const scenario of report.scenarios) {
      const expectedCount = EXPECTED_CORE_ASSERTIONS[scenario.id as keyof typeof EXPECTED_CORE_ASSERTIONS];
      assert.equal(scenario.expectedAssertions, expectedCount);
      assert.equal(scenario.assertions.length, expectedCount);
      assert.equal(scenario.passedAssertions, expectedCount);
      assert.equal(scenario.failedAssertions, 0);
      assert.equal(scenario.passed, true);
      assert.equal(scenario.error, undefined);
    }

    // Verify preview artifacts were written with embedded SVG figures
    const refHtml = await readFile(path.join(previewDir, "reference-board-draft.html"), "utf8");
    assert.ok(refHtml.includes("data:image/svg+xml;base64,"), "reference-board-draft.html should embed SVG figures");
    assert.ok(refHtml.includes("CONTRADICTED"), "reference-board-draft.html should reflect Lab 2 contradiction");
    assert.ok(refHtml.includes("(n=12)"), "reference-board-draft.html should cite exact wild-type arm sample sizes (n=12)");
    assert.ok(refHtml.includes("+20.5%"), "reference-board-draft.html should reflect true wild-type rise (+20.5%)");
    assert.ok(!refHtml.includes("n=144 wells"), "reference-board-draft.html must not conflate total CSV rows (144) with compared wells");

    const coralHtml = await readFile(path.join(previewDir, "coral-reefs-draft.html"), "utf8");
    assert.ok(coralHtml.includes("data:image/svg+xml;base64,"), "coral-reefs-draft.html should embed SVG figures");
    assert.ok(coralHtml.includes("FRAGILE"), "coral-reefs-draft.html should reflect automatic fragility downgrade");
    assert.ok(
      coralHtml.includes("Miniature 5-Ecoregion Synthetic Fixture"),
      "coral-reefs-draft.html should clearly label the miniature 5-ecoregion synthetic fixture",
    );

    const markdown = formatBenchmarkMarkdown(report);
    assert.ok(markdown.includes("# Deep Dive v2 Benchmark Scorecard"));
    assert.ok(markdown.includes(`${EXPECTED_CORE_TOTAL_ASSERTIONS}/${EXPECTED_CORE_TOTAL_ASSERTIONS}`));
    assert.ok(markdown.includes("| Scenario | Score | Status | Runtime |"));
    assert.ok(markdown.includes("Reference Board (KX-417 / TR-9)"));
    assert.ok(markdown.includes("Coral Reefs Depth-Bleaching Sensitivity (Miniature 5-Ecoregion Synthetic Fixture)"));
    assert.ok(markdown.includes("real 31-ecoregion (3 baseline-significant, 1 surviving)"));

    const writtenReportStat = await stat(path.join(previewDir, "benchmark-report.md"));
    assert.ok(writtenReportStat.size > 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("v2 benchmark freezes denominator and counts missing required reference fixtures as FAIL (never skipped)", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-bench-missing-"));
  const workRoot = path.join(tempRoot, "work");
  const emptyRefDir = path.join(tempRoot, "empty-ref-sources");

  try {
    const report = await runV2Benchmark({
      workRoot,
      referenceSourcesDir: emptyRefDir,
    });

    // Denominator stays strictly frozen at EXPECTED_CORE_TOTAL_ASSERTIONS
    assert.equal(report.totalAssertions, EXPECTED_CORE_TOTAL_ASSERTIONS);
    assert.equal(report.expectedCoreAssertions, EXPECTED_CORE_TOTAL_ASSERTIONS);
    assert.equal(report.allCorePassed, false);

    const scenario1 = report.scenarios.find((s) => s.id === "scenario-1-reference-board");
    assert.ok(scenario1);
    assert.equal(scenario1.expectedAssertions, EXPECTED_CORE_ASSERTIONS["scenario-1-reference-board"]);
    assert.equal(scenario1.assertions.length, EXPECTED_CORE_ASSERTIONS["scenario-1-reference-board"]);
    assert.equal(scenario1.passedAssertions, 0);
    assert.equal(scenario1.failedAssertions, EXPECTED_CORE_ASSERTIONS["scenario-1-reference-board"]);
    assert.equal(scenario1.passed, false);
    assert.ok(scenario1.error && scenario1.error.includes("Required reference source missing"));

    // Remaining 5 core scenarios still pass cleanly
    const otherScenarios = report.scenarios.filter((s) => s.id !== "scenario-1-reference-board");
    assert.equal(otherScenarios.length, 5);
    for (const s of otherScenarios) {
      assert.equal(s.passed, true, `Scenario ${s.id} should still pass independently`);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
