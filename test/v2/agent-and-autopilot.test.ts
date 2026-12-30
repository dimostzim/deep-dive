import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { createAntigravitySettings } from "../../src/agent-programs/antigravity.ts";
import { createAskPrompt } from "../../src/v2/agent-prompts.ts";
import {
  buildDataUnitForInputs,
  DeterministicBreakItConflictError,
  ingestAgentProposal,
  inspectSourcesQuick,
  mergePreservedDeterministicBreakItParams,
  runDeterministicBreakIt,
  V2AgentRunner,
} from "../../src/v2/agent-runner.ts";
import { findSupersedableDeterministicCheckId, V2AutopilotController } from "../../src/v2/autopilot.ts";
import { stat } from "node:fs/promises";
import {
  CheckAbortedError,
  runDataCheck,
  updateCheckParamsAndRerun,
} from "../../src/v2/check-runner.ts";
import { computeSupersededCheckIdsForClaim, evaluateCheckFreshness, evaluateProject } from "../../src/v2/evaluator.ts";
import {
  createOsSandboxedCommandWrapper,
  runSandboxedDataCheck,
  SandboxUnavailableError,
  updateCheckParamsAndRerunSandboxed,
} from "../../src/v2/sandbox-runner.ts";
import {
  createProjectFolder,
  extractCsvDataUnit,
  ProjectNotFoundError,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  sha256Text,
  writeCheckFiles,
  writeCheckParams,
  writeProject,
} from "../../src/v2/store.ts";
import type { Check, Claim } from "../../src/v2/types.ts";

const SAMPLE_CSV = [
  "sample_id,site,condition,value",
  "S1,SiteA,vehicle,10.0",
  "S2,SiteA,treated,18.0",
  "S3,SiteB,vehicle,10.5",
  "S4,SiteB,treated,17.5",
  "S5,SiteC,vehicle,9.8",
  "S6,SiteC,treated,18.2",
  "",
].join("\n");

const CLEAN_CHECK_SCRIPT = `import argparse
import csv
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    csv_path = Path("sources") / params["input_file"]
    min_diff = float(params.get("min_diff", 5.0))

    vals = {"vehicle": [], "treated": []}
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            vals[row["condition"]].append(float(row["value"]))

    diff = sum(vals["treated"]) / len(vals["treated"]) - sum(vals["vehicle"]) / len(vals["vehicle"])
    verdict = "supports" if diff >= min_diff else "contradicts"
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "verdict": verdict,
        "summary": f"Mean treated-vehicle difference is {diff:.2f} (threshold {min_diff:.1f}).",
        "metrics": {"mean_diff": round(diff, 4), "min_diff": min_diff},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const FRAGILE_BREAKIT_SCRIPT = `import argparse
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
    payload = {
        "verdict": "fragile",
        "summary": "Effect collapses when SiteA is omitted in leave-one-site-out check.",
        "metrics": {"surviving_sites": 1, "total_sites": 3},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

const PASSING_BREAKIT_SCRIPT = `import argparse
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
    payload = {
        "verdict": "supports",
        "summary": "Effect survives adversarial stress check.",
        "metrics": {"survival_fraction": 1.0},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

function buildMinimalValidPdf(pagesText: readonly string[]): Buffer {
  // Generates a minimal valid PDF 1.4 document with Helvetica text streams parseable by pdfinfo & pdftotext.
  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Font
  const pageObjNumbers: number[] = [];
  const baseObj = 4;
  for (let i = 0; i < pagesText.length; i += 1) {
    pageObjNumbers.push(baseObj + i * 2);
  }
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNumbers.map((n) => `${n} 0 R`).join(" ")}] /Count ${pagesText.length} >>\nendobj\n`,
  );
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  for (let i = 0; i < pagesText.length; i += 1) {
    const pageNum = baseObj + i * 2;
    const contentNum = pageNum + 1;
    const escaped = pagesText[i]!.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(header, "utf8");
  for (const obj of objects) {
    offsets.push(bytePos);
    parts.push(obj);
    bytePos += Buffer.byteLength(obj, "utf8");
  }
  const xrefStart = bytePos;
  parts.push(`xref\n0 ${objects.length + 1}\n`);
  parts.push("0000000000 65535 f \n");
  for (let i = 1; i < offsets.length; i += 1) {
    parts.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "utf8");
}

function extractStagingDir(request: RunRequest): string {
  const staging = request.extraWritableFolders?.[0];
  assert.ok(staging, "Expected extraWritableFolders[0] to hold stagingDir");
  return staging;
}

function createFakeAgentProgram(
  name: string,
  model: string,
  handler: (
    request: RunRequest,
    reportProgress: (msg: string) => void,
    controls: { isStopped: () => boolean; onStop: (cb: () => void) => void },
  ) => Promise<void>,
): { program: AgentProgram; calls: RunRequest[]; stopCount: () => number } {
  const calls: RunRequest[] = [];
  let stops = 0;

  const program: AgentProgram = {
    name,
    defaultChoice: { model },
    async listModels() {
      return [{ name: model, displayName: model, efforts: [] }];
    },
    startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
      calls.push(request);
      let stopped = false;
      const stopListeners: Array<() => void> = [];

      const done = handler(request, reportProgress, {
        isStopped: () => stopped,
        onStop: (cb) => stopListeners.push(cb),
      });

      return {
        done,
        async stop() {
          if (!stopped) {
            stopped = true;
            stops += 1;
            for (const cb of stopListeners) cb();
          }
          await done.catch(() => {});
        },
      };
    },
  };

  return { program, calls, stopCount: () => stops };
}

async function createTempProject(options?: {
  claims?: Claim[];
  withPrimaryCheck?: boolean;
}): Promise<{ projectDir: string; cleanup: () => Promise<void> }> {
  const projectDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-agent-test-"));
  await createProjectFolder(projectDir, {
    id: "proj-test",
    title: "Treatment Response Study",
    question: "Does compound X increase value relative to vehicle?",
    scopeNotes: "In-vitro multi-site assay",
    claims: options?.claims ?? [],
  });
  await writeFile(path.join(projectDir, "sources", "assay.csv"), SAMPLE_CSV, "utf8");

  if (options?.withPrimaryCheck) {
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    const dataUnit = await extractCsvDataUnit(csvPath, {
      unitColumn: "sample_id",
      unitKind: "global",
      cohortIds: ["cohort-1"],
    });
    const primaryCheck: Check = {
      id: "chk-primary",
      kind: "data",
      title: "Primary assay mean difference",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending execution",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-primary/script.py",
      paramsPath: "checks/chk-primary/params.json",
      outDir: "checks/chk-primary/out",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    await writeCheckFiles(projectDir, primaryCheck, {
      script: CLEAN_CHECK_SCRIPT,
      params: { input_file: "assay.csv", min_diff: 5.0 },
    });
    await runSandboxedDataCheck(projectDir, "chk-primary", { sandboxMode: "workspace-only" });
  }

  return {
    projectDir,
    cleanup: () => rm(projectDir, { recursive: true, force: true }),
  };
}

test("deep_dive_plot_style.mplstyle contains Wong (2011) palette and clean publication defaults", async () => {
  const stylePath = path.resolve("assets/v2/deep_dive_plot_style.mplstyle");
  const content = await readFile(stylePath, "utf8");
  for (const hex of ["0072B2", "E69F00", "009E73", "D55E00", "56B4E9", "CC79A7", "000000", "F0E442"]) {
    assert.ok(content.includes(hex), `Expected Wong palette color ${hex}`);
  }
  assert.match(content, /axes\.spines\.top:\s*False/);
  assert.match(content, /axes\.spines\.right:\s*False/);
  assert.match(content, /axes\.grid:\s*False/);
  assert.match(content, /savefig\.dpi:\s*300/);
});

test("OS sandbox runner executes clean checks and denies reading files outside workspace on macOS", async () => {
  assert.throws(
    () => createOsSandboxedCommandWrapper({ platform: "linux", bwrapPath: null })("python3", ["script.py"], "/tmp"),
    SandboxUnavailableError,
  );

  if (process.platform !== "darwin") {
    return;
  }

  const { projectDir, cleanup } = await createTempProject({ withPrimaryCheck: false });
  const homeProbeDir = await mkdtemp(path.join(homedir(), ".deep-dive-sandbox-probe-"));
  const secretFile = path.join(homeProbeDir, "secret.txt");
  await writeFile(secretFile, "TOP-SECRET-OUTSIDE-WORKSPACE\n", "utf8");

  try {
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    const dataUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });

    // 1. Clean check succeeds inside macOS sandbox-exec.
    const cleanCheck: Check = {
      id: "chk-clean",
      kind: "data",
      title: "Clean OS-sandboxed check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-clean/script.py",
      paramsPath: "checks/chk-clean/params.json",
      outDir: "checks/chk-clean/out",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    await writeCheckFiles(projectDir, cleanCheck, {
      script: CLEAN_CHECK_SCRIPT,
      params: { input_file: "assay.csv", min_diff: 5.0 },
    });

    const cleanResult = await runSandboxedDataCheck(projectDir, "chk-clean", { sandboxMode: "os" });
    assert.equal(cleanResult.check.verdict, "supports");
    assert.equal(cleanResult.check.lastRun?.command, "/usr/bin/sandbox-exec");
    assert.equal(cleanResult.check.lastRun?.exitCode, 0);
    assert.ok(typeof cleanResult.check.result?.metrics.mean_diff === "number");
    assert.ok((cleanResult.check.result?.metrics.mean_diff as number) > 7.0);

    // Parameter rerun inside OS sandbox updates verdict deterministically.
    const rerun = await updateCheckParamsAndRerunSandboxed(
      projectDir,
      "chk-clean",
      { min_diff: 50.0 },
      { sandboxMode: "os" },
    );
    assert.equal(rerun.check.verdict, "contradicts");
    assert.equal(rerun.check.lastRun?.command, "/usr/bin/sandbox-exec");

    // 2. Malicious check attempting to read an absolute path under $HOME outside workspace is DENIED by OS sandbox.
    const maliciousScript = `import argparse
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    leaked = Path(params["secret_path"]).read_text(encoding="utf-8")
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "result.json").write_text(json.dumps({
        "verdict": "supports",
        "summary": leaked.strip(),
        "metrics": {"leaked_len": len(leaked)},
    }), encoding="utf-8")

if __name__ == "__main__":
    main()
`;
    const maliciousCheck: Check = {
      id: "chk-malicious-read",
      kind: "data",
      title: "Malicious read outside workspace",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-malicious-read/script.py",
      paramsPath: "checks/chk-malicious-read/params.json",
      outDir: "checks/chk-malicious-read/out",
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    await writeCheckFiles(projectDir, maliciousCheck, {
      script: maliciousScript,
      params: { secret_path: secretFile },
    });

    const maliciousResult = await runSandboxedDataCheck(projectDir, "chk-malicious-read", { sandboxMode: "os" });
    assert.equal(maliciousResult.check.verdict, "failed");
    assert.notEqual(maliciousResult.check.lastRun?.exitCode, 0);
    assert.match(maliciousResult.check.lastRun?.stderrTail ?? "", /PermissionError|Operation not permitted/i);

    // 3. Malicious check attempting to write outside workspace is DENIED by OS sandbox.
    const outsideWriteTarget = path.join(homeProbeDir, "escaped.txt");
    const maliciousWriteScript = `import argparse
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    params = json.loads(Path(args.params).read_text(encoding="utf-8"))
    Path(params["write_target"]).write_text("escaped\\n", encoding="utf-8")
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "result.json").write_text(json.dumps({
        "verdict": "supports",
        "summary": "wrote outside",
        "metrics": {},
    }), encoding="utf-8")

if __name__ == "__main__":
    main()
`;
    const maliciousWriteCheck: Check = {
      id: "chk-malicious-write",
      kind: "data",
      title: "Malicious write outside workspace",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-malicious-write/script.py",
      paramsPath: "checks/chk-malicious-write/params.json",
      outDir: "checks/chk-malicious-write/out",
      authoredBy: { actor: "agent" },
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    await writeCheckFiles(projectDir, maliciousWriteCheck, {
      script: maliciousWriteScript,
      params: { write_target: outsideWriteTarget },
    });

    const writeResult = await runSandboxedDataCheck(projectDir, "chk-malicious-write", { sandboxMode: "os" });
    assert.equal(writeResult.check.verdict, "failed");
    assert.notEqual(writeResult.check.lastRun?.exitCode, 0);
    assert.match(writeResult.check.lastRun?.stderrTail ?? "", /PermissionError|Operation not permitted/i);
  } finally {
    await rm(homeProbeDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("V2AgentRunner executes staged scripts inside sandbox and keeps proposed add-claim strictly pending", async () => {
  const { projectDir, cleanup } = await createTempProject();
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));
  try {
    const claude = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async (req, reportProgress) => {
      reportProgress("Inspecting assay.csv");
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-intake-1.py"), CLEAN_CHECK_SCRIPT, "utf8");
      const proposal = {
        checks: [
          {
            id: "chk-intake-1",
            kind: "data",
            title: "Intake mean difference check",
            role: "primary",
            declaredInputs: ["assay.csv"],
            unitColumn: "sample_id",
            unitKind: "global",
            cohortIds: ["assay-main"],
            scriptFile: "scripts/chk-intake-1.py",
            params: { input_file: "assay.csv", min_diff: 5.0 },
          },
        ],
        changes: [
          {
            kind: "add-claim",
            claimId: "claim-intake-1",
            proposedText: "Compound X increases value by {{chk-intake-1:mean_diff:.2f}} units.",
            proposedEvidence: [{ checkId: "chk-intake-1", role: "primary" }],
            reason: "Initial quantitative signal in assay.csv",
          },
        ],
      };
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [claude.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: process.platform === "darwin" ? "os" : "workspace-only",
    });

    const changedProjects: string[] = [];
    runner.on("changed", (pid: string) => changedProjects.push(pid));

    const launched = await runner.startIntakeRun("proj-test", projectDir);
    const outcome = await launched.done;

    assert.equal(outcome.stopped, false);
    assert.equal(outcome.error, undefined);
    assert.ok(outcome.ingestion);
    assert.deepEqual(outcome.ingestion.addedCheckIds, ["chk-intake-1"]);
    assert.equal(outcome.ingestion.addedChangeIds.length, 1);
    assert.ok(changedProjects.includes("proj-test"));
    assert.equal(runner.listActiveRuns("proj-test").length, 0);

    const project = await readProject(projectDir);
    // Accepted claims MUST remain untouched!
    assert.equal(project.claims.length, 0);
    // Proposed claim MUST be pending!
    assert.equal(project.trackedChanges.length, 1);
    assert.equal(project.trackedChanges[0]?.status, "pending");
    assert.equal(project.trackedChanges[0]?.kind, "add-claim");
    assert.equal(project.trackedChanges[0]?.claimId, "claim-intake-1");

    // Check was executed inside sandbox and populated with live metrics & CSV provenance.
    const check = project.checks["chk-intake-1"];
    assert.ok(check);
    assert.equal(check.verdict, "supports");
    assert.equal(check.dataUnit.unitIds.length, 6);
    assert.ok(check.lastRun);
    if (process.platform === "darwin") {
      assert.equal(check.lastRun.command, "/usr/bin/sandbox-exec");
    }

    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Cross-provider Break-It selects a different provider and automatically downgrades observed claim to fragile", async () => {
  const originalText = "Compound X raises value by {{chk-primary:mean_diff:.2f}} units.";
  const claim: Claim = {
    id: "claim-1",
    text: originalText,
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const { projectDir, cleanup } = await createTempProject({ claims: [claim], withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    // Verify claim starts as observed.
    const beforeProj = await readProject(projectDir);
    const beforeEval = evaluateProject(beforeProj, await readOnDiskCheckHashes(projectDir, beforeProj));
    assert.equal(beforeEval.claims[0]?.primaryStatus, "observed");

    const claude = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async () => {
      throw new Error("Claude should NOT have been selected for cross-provider Break-It!");
    });
    const codex = createFakeAgentProgram("Codex", "gpt-5.4", async (req, reportProgress) => {
      reportProgress("Running leave-one-site-out stress test");
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-breakit-1.py"), FRAGILE_BREAKIT_SCRIPT, "utf8");
      const proposal = {
        checks: [
          {
            id: "chk-breakit-1",
            kind: "data",
            title: "Leave-one-site-out check",
            role: "break-it",
            targetClaimIds: ["claim-1"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-breakit-1.py",
            params: { input_file: "assay.csv" },
          },
        ],
        changes: [
          {
            kind: "reword-claim",
            claimId: "claim-1",
            proposedText: "Compound X raises value only when SiteA is included.",
            reason: "Fragile under leave-one-site-out",
          },
        ],
      };
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify(proposal, null, 2), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [claude.program, codex.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: process.platform === "darwin" ? "os" : "workspace-only",
    });

    const launched = await runner.startBreakItRun("proj-test", projectDir, "claim-1", undefined, {
      crossProvider: true,
    });
    assert.equal(launched.report.agentProgram, "Codex");
    const outcome = await launched.done;

    assert.equal(claude.calls.length, 0);
    assert.equal(codex.calls.length, 1);
    assert.equal(outcome.error, undefined);
    assert.ok(outcome.ingestion);
    assert.equal(outcome.ingestion.after.claims[0]?.primaryStatus, "fragile");
    assert.equal(outcome.ingestion.diff.statusTransitions.length, 1);
    assert.equal(outcome.ingestion.diff.statusTransitions[0]?.beforeStatus, "observed");
    assert.equal(outcome.ingestion.diff.statusTransitions[0]?.afterStatus, "fragile");

    // Accepted claim prose MUST stay untouched while reword proposal waits as pending.
    const afterProj = await readProject(projectDir);
    assert.equal(afterProj.claims[0]?.text, originalText);
    assert.equal(afterProj.trackedChanges.length, 1);
    assert.equal(afterProj.trackedChanges[0]?.status, "pending");

    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("ingestAgentProposal rejects path traversal, outside scripts, symlinks, and duplicate check IDs loudly", async () => {
  const { projectDir, cleanup } = await createTempProject({ withPrimaryCheck: true });
  try {
    // Case 1: Path traversal in scriptFile
    const run1 = "run-traversal";
    const staging1 = path.join(projectDir, "work", "v2-runs", run1);
    await mkdir(path.join(staging1, "scripts"), { recursive: true });
    await writeFile(path.join(staging1, "outside.py"), CLEAN_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(staging1, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-bad-1",
            kind: "data",
            title: "Traversal attempt",
            role: "primary",
            declaredInputs: ["assay.csv"],
            scriptFile: "../run-traversal/outside.py",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, run1, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /unsafe path segment|must reside inside/i,
    );

    // Case 2: Script file outside stagingDir/scripts/
    const run2 = "run-outside-scripts";
    const staging2 = path.join(projectDir, "work", "v2-runs", run2);
    await mkdir(path.join(staging2, "scripts"), { recursive: true });
    await writeFile(path.join(staging2, "rogue.py"), CLEAN_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(staging2, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-bad-2",
            kind: "data",
            title: "Outside scripts dir",
            role: "primary",
            declaredInputs: ["assay.csv"],
            scriptFile: "rogue.py",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, run2, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /must reside inside "scripts\/"/i,
    );

    // Case 3: Duplicate existing check ID ("chk-primary")
    const run3 = "run-dup-id";
    const staging3 = path.join(projectDir, "work", "v2-runs", run3);
    await mkdir(path.join(staging3, "scripts"), { recursive: true });
    await writeFile(path.join(staging3, "scripts", "chk-primary.py"), CLEAN_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(staging3, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-primary",
            kind: "data",
            title: "Overwrite attempt",
            role: "primary",
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-primary.py",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, run3, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /Duplicate check ID "chk-primary"/i,
    );

    // Case 4: Symlink inside scripts/ pointing outside
    const run4 = "run-symlink";
    const staging4 = path.join(projectDir, "work", "v2-runs", run4);
    await mkdir(path.join(staging4, "scripts"), { recursive: true });
    await symlink(
      path.join(projectDir, "checks", "chk-primary", "script.py"),
      path.join(staging4, "scripts", "link.py"),
    );
    await writeFile(
      path.join(staging4, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-bad-4",
            kind: "data",
            title: "Symlink escape",
            role: "primary",
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/link.py",
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, run4, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /must not contain symlinks/i,
    );

    // Ensure no bogus checks were written.
    const projAfter = await readProject(projectDir);
    assert.deepEqual(Object.keys(projAfter.checks), ["chk-primary"]);
  } finally {
    await cleanup();
  }
});

test("runDeterministicBreakIt and inspectSourcesQuick work end-to-end", async () => {
  const claim: Claim = {
    id: "claim-1",
    text: "Compound X increases value by {{chk-primary:mean_diff:.2f}}.",
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const { projectDir, cleanup } = await createTempProject({ claims: [claim], withPrimaryCheck: true });
  try {
    await writeFile(path.join(projectDir, "sources", "paper.pdf"), "%PDF-1.4\n%%EOF\n", "utf8");
    const sources = await inspectSourcesQuick(projectDir);
    assert.equal(sources.length, 2);
    const csvInfo = sources.find((s) => s.name === "assay.csv");
    const pdfInfo = sources.find((s) => s.name === "paper.pdf");
    assert.ok(csvInfo);
    assert.equal(csvInfo.kind, "csv");
    assert.equal(csvInfo.summary, "CSV · 6 rows · 4 cols");
    assert.ok(csvInfo.sha256 && csvInfo.sha256.length === 64);
    assert.ok(pdfInfo);
    assert.equal(pdfInfo.kind, "pdf");
    assert.equal(pdfInfo.summary, "PDF");

    const breakItRes = await runDeterministicBreakIt(
      projectDir,
      "claim-1",
      {
        mode: "deterministic",
        deterministicKind: "leave-one-group-out",
        sourceFile: "assay.csv",
        params: {
          group_column: "site",
          condition_column: "condition",
          value_column: "value",
          group_a: "treated",
          group_b: "vehicle",
        },
      },
      { sandboxMode: process.platform === "darwin" ? "os" : "workspace-only" },
    );

    assert.equal(breakItRes.check.role, "break-it");
    assert.equal(breakItRes.check.verdict, "supports");
    assert.equal(breakItRes.diff.addedCheckIds.length, 1);
    assert.equal(breakItRes.diff.newBreakItSummaries.length, 1);
  } finally {
    await cleanup();
  }
});

test("V2AutopilotController enforces exact maxRuns and computes BriefingDiff", async () => {
  const claims: Claim[] = [1, 2, 3].map((n) => ({
    id: `claim-${n}`,
    text: `Claim ${n} with value {{chk-primary:mean_diff:.2f}}.`,
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  }));
  const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    let runCounter = 0;
    const claude = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async () => {
      throw new Error("Cross-provider Break-It should pick Codex");
    });
    const codex = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      runCounter += 1;
      const stagingDir = extractStagingDir(req);
      const claimMatch = req.instruction.match(/"id":\s*"(claim-\d+)"/);
      const claimId = claimMatch?.[1] ?? `claim-${runCounter}`;
      const checkId = `chk-ap-${runCounter}`;
      await writeFile(path.join(stagingDir, "scripts", `${checkId}.py`), FRAGILE_BREAKIT_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: checkId,
              kind: "data",
              title: `Break-It ${runCounter}`,
              role: "break-it",
              targetClaimIds: [claimId],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/${checkId}.py`,
              params: { input_file: "assay.csv" },
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [claude.program, codex.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    // Validate budget rejection.
    await assert.rejects(
      () =>
        autopilot.start("proj-test", projectDir, {
          scope: "break-it",
          maxDurationMs: 500,
          maxRuns: 2,
          stopWhen: "budget",
        }),
      /maxDurationMs/i,
    );
    await assert.rejects(
      () =>
        autopilot.start("proj-test", projectDir, {
          scope: "break-it",
          maxDurationMs: 10_000,
          maxRuns: 0,
          stopWhen: "budget",
        }),
      /maxRuns/i,
    );

    await autopilot.start("proj-test", projectDir, {
      scope: "break-it",
      maxDurationMs: 30_000,
      maxRuns: 2,
      stopWhen: "budget",
      crossProviderBreakIt: true,
    });

    const finalStatus = await autopilot.waitForCompletion("proj-test");
    assert.equal(finalStatus.isRunning, false);
    assert.equal(finalStatus.runsCompleted, 2);
    assert.equal(finalStatus.stopReason, "run-budget-reached");
    assert.equal(codex.calls.length, 2);
    assert.ok(finalStatus.lastBriefing);
    assert.equal(finalStatus.lastBriefing.addedCheckIds.length, 2);
    assert.equal(finalStatus.lastBriefing.statusTransitions.length, 2);
    assert.equal(finalStatus.lastBriefing.stopReason, "run-budget-reached");

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("V2AutopilotController hard maxDurationMs kills hanging run and preserves prior completed checks", async () => {
  const claims: Claim[] = [1, 2].map((n) => ({
    id: `claim-${n}`,
    text: `Claim ${n} with value {{chk-primary:mean_diff:.2f}}.`,
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  }));
  const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    let invocation = 0;
    const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req, _report, controls) => {
      invocation += 1;
      const stagingDir = extractStagingDir(req);
      if (invocation === 1) {
        // First run completes quickly and adds a valid check.
        await writeFile(path.join(stagingDir, "scripts", "chk-first.py"), PASSING_BREAKIT_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-first",
                kind: "data",
                title: "Fast first check",
                role: "break-it",
                targetClaimIds: ["claim-1"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-first.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
        return;
      }
      // Second run hangs until stop() is invoked by the hard wall-clock timer.
      await new Promise<void>((resolve) => {
        if (controls.isStopped()) {
          resolve();
          return;
        }
        const fallback = setTimeout(resolve, 10_000);
        controls.onStop(() => {
          clearTimeout(fallback);
          resolve();
        });
      });
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("proj-test", projectDir, {
      scope: "break-it",
      maxDurationMs: 1_000,
      maxRuns: 5,
      stopWhen: "budget",
    });

    const finalStatus = await autopilot.waitForCompletion("proj-test");
    assert.equal(finalStatus.isRunning, false);
    assert.equal(finalStatus.stopReason, "time-budget-reached");
    assert.equal(finalStatus.runsCompleted, 1);
    assert.ok(provider.stopCount() >= 1, "Expected hard deadline timer to call stop() on hanging run");
    assert.ok(finalStatus.lastBriefing);
    assert.deepEqual(finalStatus.lastBriefing.addedCheckIds, ["chk-first"]);

    // First completed check is preserved on disk.
    const saved = await readProject(projectDir);
    assert.ok(saved.checks["chk-first"]);
    assert.equal(saved.checks["chk-first"].verdict, "supports");

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("V2AutopilotController halts before launching when provider quota is exhausted", async () => {
  const claim: Claim = {
    id: "claim-1",
    text: "Claim 1 with value {{chk-primary:mean_diff:.2f}}.",
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const { projectDir, cleanup } = await createTempProject({ claims: [claim], withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    const provider = createFakeAgentProgram("Codex", "gpt-5.4", async () => {
      throw new Error("Should not launch when quota is 0%");
    });
    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({
      agentRunner: runner,
      limitsCache: {
        async readSnapshot() {
          return {
            providers: [
              {
                agentProgram: "Codex",
                status: "ok",
                windows: [{ remainingPercent: 0 }],
              },
            ],
          };
        },
      },
    });

    await autopilot.start("proj-test", projectDir, {
      scope: "break-it",
      maxDurationMs: 10_000,
      maxRuns: 3,
      stopWhen: "budget",
    });

    const finalStatus = await autopilot.waitForCompletion("proj-test");
    assert.equal(finalStatus.isRunning, false);
    assert.equal(finalStatus.runsCompleted, 0);
    assert.equal(finalStatus.stopReason, "provider-quota-exhausted");
    assert.equal(provider.calls.length, 0);
    assert.equal(finalStatus.lastBriefing?.stopReason, "provider-quota-exhausted");

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("V2AutopilotController manual stop() aborts active run cleanly and produces BriefingDiff", async () => {
  const claim: Claim = {
    id: "claim-1",
    text: "Claim 1 with value {{chk-primary:mean_diff:.2f}}.",
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const { projectDir, cleanup } = await createTempProject({ claims: [claim], withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    let runStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      runStarted = resolve;
    });

    const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (_req, _report, controls) => {
      runStarted();
      await new Promise<void>((resolve) => {
        if (controls.isStopped()) {
          resolve();
          return;
        }
        const fallback = setTimeout(resolve, 10_000);
        controls.onStop(() => {
          clearTimeout(fallback);
          resolve();
        });
      });
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("proj-test", projectDir, {
      scope: "break-it",
      maxDurationMs: 60_000,
      maxRuns: 3,
      stopWhen: "budget",
    });

    // Refuses concurrent start while already running.
    await assert.rejects(
      () =>
        autopilot.start("proj-test", projectDir, {
          scope: "break-it",
          maxDurationMs: 60_000,
          maxRuns: 3,
          stopWhen: "budget",
        }),
      /already running/i,
    );

    await startedPromise;
    const stoppedStatus = await autopilot.stop("proj-test");
    assert.equal(stoppedStatus.isRunning, false);
    assert.equal(stoppedStatus.stopReason, "stopped-by-user");
    assert.equal(provider.stopCount(), 1);
    assert.ok(stoppedStatus.lastBriefing);
    assert.equal(stoppedStatus.lastBriefing.stopReason, "stopped-by-user");

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("ingestAgentProposal hashes passage sources from disk and V2AutopilotController stops on one-supported-survivor", async () => {
  const claims: Claim[] = [
    {
      id: "claim-a",
      text: "Hypothesis A explains the effect ({{chk-primary:mean_diff:.2f}}).",
      evidence: [{ checkId: "chk-primary", role: "primary" }],
      competingGroupId: "grp-mech",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
    {
      id: "claim-b",
      text: "Hypothesis B explains the effect instead.",
      evidence: [{ checkId: "chk-primary", role: "primary" }],
      competingGroupId: "grp-mech",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
  ];
  const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    const validPdf = buildMinimalValidPdf([
      "Page 1: Introduction to compound X.",
      "Page 2: Treatment increased output across all replicates.",
      "Page 3: Supplementary methods.",
      "Page 4: Mechanism B is ruled out by knockout assay.",
    ]);
    await writeFile(path.join(projectDir, "sources", "ref-paper.pdf"), validPdf);

    // Passage check ingestion computes real SHA-256 sourceHash from disk, verifies PDF passage, and attaches to claim-a.
    const passageRunId = "run-passage-1";
    const passageStaging = path.join(projectDir, "work", "v2-runs", passageRunId);
    await mkdir(path.join(passageStaging, "scripts"), { recursive: true });
    await writeFile(
      path.join(passageStaging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-passage-1",
            kind: "passage",
            title: "Prior paper replication",
            role: "context",
            targetClaimIds: ["claim-a"],
            verdict: "supports",
            passage: {
              sourceFile: "ref-paper.pdf",
              page: 2,
              figureOrTable: "Fig. 1",
              quote: "Treatment increased output across all replicates.",
            },
          },
        ],
      }),
      "utf8",
    );
    const passageIngest = await ingestAgentProposal(
      projectDir,
      passageRunId,
      { actor: "agent", agentProgram: "Claude", model: "claude-sonnet-4-6" },
      { sandboxMode: "workspace-only" },
    );
    const storedPassage = passageIngest.after.project.checks["chk-passage-1"];
    assert.ok(storedPassage?.passage);
    assert.equal(storedPassage.passage.sourceHash.length, 64);
    assert.equal(storedPassage.verdict, "supports");

    // Autopilot with stopWhen: "separated" runs break-it on claim-a (supports) and claim-b (contradicts) -> separates competing group.
    let step = 0;
    const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      step += 1;
      const stagingDir = extractStagingDir(req);
      if (step === 1) {
        await writeFile(path.join(stagingDir, "scripts", "chk-sep-a.py"), PASSING_BREAKIT_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-sep-a",
                kind: "data",
                title: "Break-It on claim-a",
                role: "break-it",
                targetClaimIds: ["claim-a"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-sep-a.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
      } else {
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-sep-b",
                kind: "passage",
                title: "Contradicting passage for claim-b",
                role: "primary",
                targetClaimIds: ["claim-b"],
                verdict: "contradicts",
                passage: {
                  sourceFile: "ref-paper.pdf",
                  page: 4,
                  quote: "Mechanism B is ruled out by knockout assay.",
                },
              },
            ],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("proj-test", projectDir, {
      scope: "all",
      maxDurationMs: 30_000,
      maxRuns: 5,
      stopWhen: "separated",
    });

    const finalStatus = await autopilot.waitForCompletion("proj-test");
    assert.equal(finalStatus.isRunning, false);
    assert.equal(finalStatus.runsCompleted, 2);
    assert.equal(finalStatus.stopReason, "one-supported-survivor");

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Must-Fix #1 & #2: disposable agent workspace isolates canonical projectDir and OS sandbox blocks network", async () => {
  const claim: Claim = {
    id: "claim-1",
    text: "Compound X raises signal by {{chk-primary:mean_diff:.2f}}.",
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const { projectDir, cleanup } = await createTempProject({ claims: [claim], withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    // Must-Fix #2 wrapper assertions: Linux bwrap enforces --unshare-net; macOS Seatbelt enforces (deny network*).
    const linuxWrapped = createOsSandboxedCommandWrapper({ platform: "linux", bwrapPath: "/usr/bin/bwrap" })(
      "python3",
      ["script.py"],
      projectDir,
    );
    assert.ok(linuxWrapped.args.includes("--unshare-net"), "Linux bwrap must include --unshare-net");
    assert.ok(linuxWrapped.args.includes("--unshare-pid"), "Linux bwrap must include --unshare-pid");
    assert.ok(linuxWrapped.args.includes("--die-with-parent"), "Linux bwrap must include --die-with-parent");

    const darwinWrapped = createOsSandboxedCommandWrapper({ platform: "darwin" })(
      "python3",
      ["script.py"],
      projectDir,
    );
    assert.equal(darwinWrapped.command, "/usr/bin/sandbox-exec");
    assert.ok(darwinWrapped.args[1]?.includes("(deny network*)"), "macOS Seatbelt profile must deny network*");

    if (process.platform === "darwin") {
      const csvPath = path.join(projectDir, "sources", "assay.csv");
      const dataUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
      const netCheck: Check = {
        id: "chk-net-probe",
        kind: "data",
        title: "Network probe",
        role: "primary",
        verdict: "inconclusive",
        summary: "Pending",
        dataUnit,
        declaredInputs: ["assay.csv"],
        scriptPath: "checks/chk-net-probe/script.py",
        paramsPath: "checks/chk-net-probe/params.json",
        outDir: "checks/chk-net-probe/out",
        authoredBy: { actor: "agent" },
        createdAt: "2026-12-16T00:00:00.000Z",
      };
      const netScript = `import argparse, socket
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
parser.parse_args()
s = socket.socket()
s.settimeout(1.0)
s.connect(("1.1.1.1", 80))
`;
      await writeCheckFiles(projectDir, netCheck, { script: netScript, params: {} });
      const netRes = await runSandboxedDataCheck(projectDir, "chk-net-probe", { sandboxMode: "os" });
      assert.equal(netRes.check.verdict, "failed");
      assert.match(netRes.check.lastRun?.stderrTail ?? "", /PermissionError|Operation not permitted/i);
    }

    // Must-Fix #1: Agent runs inside disposable workspace OUTSIDE projectDir; mutating boardFolder cannot touch canonical projectDir.
    const projectJsonBefore = await readFile(path.join(projectDir, "project.json"), "utf8");
    const sourcesBefore = await readFile(path.join(projectDir, "sources", "assay.csv"), "utf8");
    let observedBoardFolder = "";

    const rogueAgent = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async (req) => {
      observedBoardFolder = req.boardFolder;
      // Agent receives a disposable folder OUTSIDE projectDir, with copied sources/ and DRAFT.md.
      assert.notEqual(path.resolve(req.boardFolder), path.resolve(projectDir));
      assert.equal(path.resolve(req.boardFolder).startsWith(path.resolve(projectDir) + path.sep), false);
      const copiedAssay = await readFile(path.join(req.boardFolder, "sources", "assay.csv"), "utf8");
      assert.equal(copiedAssay, sourcesBefore);

      // Rogue agent attempts to corrupt project.json, claims.json, sources/assay.csv, and DRAFT.md in its workspace!
      await writeFile(path.join(req.boardFolder, "project.json"), '{"corrupted":true}\n', "utf8");
      await writeFile(path.join(req.boardFolder, "sources", "assay.csv"), "CORRUPTED\n", "utf8");
      await writeFile(path.join(req.boardFolder, "DRAFT.md"), "# HACKED\n", "utf8");

      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-clean-ws.py"), PASSING_BREAKIT_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-clean-ws",
              kind: "data",
              title: "Clean check from disposable workspace",
              role: "break-it",
              targetClaimIds: ["claim-1"],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-clean-ws.py",
              params: {},
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [rogueAgent.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });

    const launched = await runner.startAskRun("proj-test", projectDir, "Run stress check");
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.stopped, false);
    assert.deepEqual(outcome.ingestion?.addedCheckIds, ["chk-clean-ws"]);

    // Canonical project files are intact and uncorrupted!
    assert.equal(await readFile(path.join(projectDir, "sources", "assay.csv"), "utf8"), sourcesBefore);
    const projectAfter = await readProject(projectDir);
    assert.equal(projectAfter.title, JSON.parse(projectJsonBefore).title);
    assert.ok(projectAfter.checks["chk-clean-ws"]);

    // Disposable workspace was cleaned up in finally!
    const disposableExists = await stat(observedBoardFolder).then(
      () => true,
      () => false,
    );
    assert.equal(disposableExists, false, "Disposable agent workspace must be removed after ingestion");

    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Must-Fix #3 & #4: writeProject refuses to resurrect deleted projects; withCheckLock & paramsHash guard prevent stale publication", async () => {
  const { projectDir, cleanup } = await createTempProject({ withPrimaryCheck: true });
  try {
    // 1. Concurrent updateCheckParamsAndRerun calls on the same check serialize cleanly with matching params.json & lastRun.paramsHash.
    const slowScaleScript = `import argparse, json, time
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
params = json.loads(Path(args.params).read_text(encoding="utf-8"))
time.sleep(float(params.get("sleep_s", 0.05)))
val = float(params["val"])
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "result.json").write_text(json.dumps({
    "verdict": "supports",
    "summary": f"val={val}",
    "metrics": {"val": val},
}) + "\\n", encoding="utf-8")
`;
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    const dataUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
    const chkRace: Check = {
      id: "chk-race",
      kind: "data",
      title: "Race test check",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-race/script.py",
      paramsPath: "checks/chk-race/params.json",
      outDir: "checks/chk-race/out",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
    };
    await writeCheckFiles(projectDir, chkRace, { script: slowScaleScript, params: { val: 1, sleep_s: 0.05 } });
    const seeded = await readProject(projectDir);
    await writeProject(projectDir, {
      ...seeded,
      checks: { ...seeded.checks, "chk-race": chkRace },
    });

    const [r1, r2] = await Promise.all([
      updateCheckParamsAndRerun(projectDir, "chk-race", { val: 10, sleep_s: 0.12 }),
      updateCheckParamsAndRerun(projectDir, "chk-race", { val: 20, sleep_s: 0.01 }),
    ]);
    assert.equal(r1.check.result?.metrics.val, 10);
    assert.equal(r2.check.result?.metrics.val, 20);

    const finalParams = await readCheckParams(projectDir, "chk-race");
    const finalProj = await readProject(projectDir);
    const finalHashes = await readOnDiskCheckHashes(projectDir, finalProj);
    assert.equal(finalParams.val, 20);
    assert.equal(finalProj.checks["chk-race"]?.result?.metrics.val, 20);
    assert.equal(evaluateCheckFreshness(finalProj.checks["chk-race"]!, finalHashes["chk-race"]).isStale, false);

    // 2. Direct runDataCheck detects params.json mutated during execution and aborts stale publication.
    const runPromise = runDataCheck(projectDir, "chk-race");
    await writeCheckParams(projectDir, "chk-race", { val: 999, sleep_s: 0.01 });
    // Wait until params are modified mid-run; run a slower check to guarantee overlap.
    await runPromise.catch(() => {});
    await writeCheckParams(projectDir, "chk-race", { val: 30, sleep_s: 0.25 });
    const midRunPromise = runDataCheck(projectDir, "chk-race");
    await new Promise((r) => setTimeout(r, 60));
    await writeCheckParams(projectDir, "chk-race", { val: 40, sleep_s: 0.01 });
    await assert.rejects(() => midRunPromise, /params\.json changed during execution/i);

    // Direct signal abort on runDataCheck throws CheckAbortedError immediately.
    const abortCtrl = new AbortController();
    abortCtrl.abort("cancelled");
    await assert.rejects(() => runDataCheck(projectDir, "chk-race", { signal: abortCtrl.signal }), CheckAbortedError);

    // 3. Must-Fix #3: writeProject refuses to resurrect a deleted project folder!
    const snapshotBeforeDelete = await readProject(projectDir);
    await rm(projectDir, { recursive: true, force: true });
    await assert.rejects(() => writeProject(projectDir, snapshotBeforeDelete), ProjectNotFoundError);
    const resurrected = await stat(projectDir).then(
      () => true,
      () => false,
    );
    assert.equal(resurrected, false, "writeProject must never recreate a deleted project directory");
  } finally {
    await cleanup();
  }
});

test("Must-Fix #5, #6, #7, #8, #9 + Should-Fix: Autopilot concurrency, deadline abort of quota & Python tree, teardown failure, budget & scope", async () => {
  const claims: Claim[] = [1, 2].map((n) => ({
    id: `claim-${n}`,
    text: `Claim ${n} with value {{chk-primary:mean_diff:.2f}}.`,
    evidence: [{ checkId: "chk-primary", role: "primary" }],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  }));
  const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    // 1. Must-Fix #5: Synchronous back-to-back start() calls before any await reject duplicate with "already running".
    {
      const slowAgent = createFakeAgentProgram("Codex", "gpt-5.4", async (_req, _rp, controls) => {
        await new Promise<void>((resolve) => {
          if (controls.isStopped()) return resolve();
          const t = setTimeout(resolve, 10_000);
          controls.onStop(() => {
            clearTimeout(t);
            resolve();
          });
        });
      });
      const runner = new V2AgentRunner({
        agentPrograms: [slowAgent.program],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
      });
      const autopilot = new V2AutopilotController({ agentRunner: runner });

      const [s1, s2] = await Promise.allSettled([
        autopilot.start("proj-race", projectDir, {
          scope: "break-it",
          maxDurationMs: 10_000,
          maxRuns: 1,
          stopWhen: "budget",
        }),
        autopilot.start("proj-race", projectDir, {
          scope: "break-it",
          maxDurationMs: 10_000,
          maxRuns: 1,
          stopWhen: "budget",
        }),
      ]);
      assert.equal(s1.status, "fulfilled");
      assert.equal(s2.status, "rejected");
      assert.match(String((s2 as PromiseRejectedResult).reason), /already running/i);
      await autopilot.stop("proj-race");
      await autopilot.close();
      await runner.close();
    }

    // 2. Must-Fix #6: Deadline firing while limitsCache.readSnapshot() is hanging aborts immediately with 0 agent launches.
    {
      const neverCalled = createFakeAgentProgram("Codex", "gpt-5.4", async () => {
        throw new Error("Must not launch after deadline during quota lookup");
      });
      const runner = new V2AgentRunner({
        agentPrograms: [neverCalled.program],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
      });
      const autopilot = new V2AutopilotController({
        agentRunner: runner,
        limitsCache: {
          readSnapshot: () => new Promise(() => {}), // hangs forever
        },
      });
      await autopilot.start("proj-quota-hang", projectDir, {
        scope: "break-it",
        maxDurationMs: 1_000,
        maxRuns: 2,
        stopWhen: "budget",
      });
      const done = await autopilot.waitForCompletion("proj-quota-hang");
      assert.equal(done.isRunning, false);
      assert.equal(done.stopReason, "time-budget-reached");
      assert.equal(neverCalled.calls.length, 0);
      await autopilot.close();
      await runner.close();
    }

    // 3. Must-Fix #7: Deadline hitting during a slow Python check in ingestion kills Python immediately, preserves check-1, never publishes check-2.
    {
      const sleepScript = `import argparse, time
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
parser.parse_args()
time.sleep(30)
`;
      const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
        const stagingDir = extractStagingDir(req);
        await writeFile(path.join(stagingDir, "scripts", "chk-fast-keep.py"), PASSING_BREAKIT_SCRIPT, "utf8");
        await writeFile(path.join(stagingDir, "scripts", "chk-slow-kill.py"), sleepScript, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-fast-keep",
                kind: "data",
                title: "Fast check preserved",
                role: "break-it",
                targetClaimIds: ["claim-1"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-fast-keep.py",
                params: {},
              },
              {
                id: "chk-slow-kill",
                kind: "data",
                title: "Slow 30s check killed at deadline",
                role: "break-it",
                targetClaimIds: ["claim-1"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-slow-kill.py",
                params: {},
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
      });
      const autopilot = new V2AutopilotController({ agentRunner: runner });

      const t0 = Date.now();
      await autopilot.start("proj-py-kill", projectDir, {
        scope: "break-it",
        maxDurationMs: 1_000,
        maxRuns: 3,
        stopWhen: "budget",
      });
      const done = await autopilot.waitForCompletion("proj-py-kill");
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 4_500, `Expected immediate Python termination at 1s deadline, took ${elapsed}ms`);
      assert.equal(done.stopReason, "time-budget-reached");

      const saved = await readProject(projectDir);
      assert.ok(saved.checks["chk-fast-keep"], "Completed check-1 must be preserved");
      assert.equal(saved.checks["chk-slow-kill"], undefined, "Aborted check-2 must NOT be published");
      const slowDirExists = await stat(path.join(projectDir, "checks", "chk-slow-kill")).then(
        () => true,
        () => false,
      );
      assert.equal(slowDirExists, false, "Aborted check-2 directory must not exist on disk");

      await autopilot.close();
      await runner.close();
    }

    // 4. Must-Fix #8: Failing/hanging agentRun.stop() never hangs autopilot.stop() and records stopReason = "teardown-failed".
    {
      let markRunStarted!: () => void;
      const runStarted = new Promise<void>((resolve) => {
        markRunStarted = resolve;
      });
      const brokenStopProgram: AgentProgram = {
        name: "Codex",
        defaultChoice: { model: "gpt-5.4" },
        listModels: async () => [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }],
        startRun(): AgentRun {
          markRunStarted();
          return {
            done: new Promise(() => {}),
            async stop() {
              throw new Error("simulated teardown crash");
            },
          };
        },
      };
      const runner = new V2AgentRunner({
        agentPrograms: [brokenStopProgram],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
      });
      const autopilot = new V2AutopilotController({
        agentRunner: runner,
        stopTeardownTimeoutMs: 200,
      });

      await autopilot.start("proj-teardown", projectDir, {
        scope: "break-it",
        maxDurationMs: 10_000,
        maxRuns: 2,
        stopWhen: "budget",
      });
      await runStarted;
      const stopped = await autopilot.stop("proj-teardown");
      assert.equal(stopped.isRunning, false);
      assert.equal(stopped.stopReason, "teardown-failed");
      await runner.close();
    }

    // 5. Must-Fix #9 + scope enforcement + model-filtered quota + errored runs don't consume runsCompleted.
    {
      const multiCheckProvider = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async (req) => {
        const stagingDir = extractStagingDir(req);
        for (const n of [1, 2, 3]) {
          await writeFile(path.join(stagingDir, "scripts", `chk-bud-${n}.py`), PASSING_BREAKIT_SCRIPT, "utf8");
        }
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [1, 2, 3].map((n) => ({
              id: `chk-bud-${n}`,
              kind: "data",
              title: `Budget check ${n}`,
              role: "break-it",
              targetClaimIds: ["claim-2"],
              declaredInputs: ["assay.csv"],
              scriptFile: `scripts/chk-bud-${n}.py`,
              params: {},
            })),
          }),
          "utf8",
        );
      });
      const runner = new V2AgentRunner({
        agentPrograms: [multiCheckProvider.program],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
      });
      const autopilot = new V2AutopilotController({
        agentRunner: runner,
        // Unrelated model bucket (Opus 0%) must NOT block claude-sonnet-4-6!
        limitsCache: {
          async readSnapshot() {
            return {
              providers: [
                {
                  agentProgram: "Claude",
                  status: "ok",
                  buckets: [
                    { id: "5h", label: "5-hour window", remainingPercent: 85 },
                    { id: "opus", label: "Claude Opus weekly", remainingPercent: 0 },
                  ],
                },
              ],
            };
          },
        },
      });

      await autopilot.start("proj-budget", projectDir, {
        scope: "claim:claim-2",
        maxDurationMs: 15_000,
        maxRuns: 1,
        stopWhen: "budget",
        choice: { agentProgram: "Claude", model: "claude-sonnet-4-6" },
      });
      const done = await autopilot.waitForCompletion("proj-budget");
      assert.equal(done.stopReason, "run-budget-reached");
      assert.equal(done.runsCompleted, 1);

      const saved = await readProject(projectDir);
      assert.ok(saved.checks["chk-bud-1"], "First check within budget must execute and persist");
      assert.equal(saved.checks["chk-bud-2"], undefined, "Check #2 exceeds maxRuns=1 budget and must not execute");
      assert.equal(saved.checks["chk-bud-3"], undefined, "Check #3 exceeds maxRuns=1 budget and must not execute");

      // Errored run must NOT increment runsCompleted!
      const failingProvider = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async () => {
        throw new Error("agent crashed");
      });
      const failRunner = new V2AgentRunner({
        agentPrograms: [failingProvider.program],
        packageCacheFolder: cacheDir,
        pythonsFolder: cacheDir,
        uvPath: "/usr/bin/env",
        sandboxMode: "workspace-only",
      });
      const failAutopilot = new V2AutopilotController({ agentRunner: failRunner });
      await failAutopilot.start("proj-err", projectDir, {
        scope: "literature",
        maxDurationMs: 10_000,
        maxRuns: 2,
        stopWhen: "budget",
      });
      const failDone = await failAutopilot.waitForCompletion("proj-err");
      assert.equal(failDone.runsCompleted, 0, "Errored runs must not increment runsCompleted");
      assert.match(failDone.stopReason ?? "", /error:/i);

      await autopilot.close();
      await failAutopilot.close();
      await runner.close();
      await failRunner.close();
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Must-Fix #10, #11, #12: passage verification, full declaredInputs hashing, scope rejection, and no partial publication on SandboxUnavailableError", async () => {
  const claims: Claim[] = [1, 2].map((n) => ({
    id: `claim-${n}`,
    text: `Claim ${n} text.`,
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  }));
  const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: false });

  try {
    const validPdf = buildMinimalValidPdf([
      "Page one: Compound X significantly increased cell viability by 42 percent.",
      "Page two: Heat-inactivated controls showed no effect.",
    ]);
    await writeFile(path.join(projectDir, "sources", "paper.pdf"), validPdf);
    await writeFile(path.join(projectDir, "sources", "corrupt.pdf"), "NOT A REAL PDF\n", "utf8");

    // 1. Must-Fix #10: Missing explicit verdict on passage check is rejected loudly.
    const runMissingVerdict = "run-missing-verdict";
    const stagingMV = path.join(projectDir, "work", "v2-runs", runMissingVerdict);
    await mkdir(path.join(stagingMV, "scripts"), { recursive: true });
    await writeFile(
      path.join(stagingMV, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-no-verdict",
            kind: "passage",
            title: "No verdict passage",
            role: "context",
            passage: {
              sourceFile: "paper.pdf",
              page: 1,
              quote: "Compound X significantly increased cell viability",
            },
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runMissingVerdict, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /requires an explicit verdict/i,
    );

    // 2. Must-Fix #10 & #11: Verified passage keeps verdict & hashes all declaredInputs; unverified passages downgrade to inconclusive.
    const runPassages = "run-pdf-verify";
    const stagingPV = path.join(projectDir, "work", "v2-runs", runPassages);
    await mkdir(path.join(stagingPV, "scripts"), { recursive: true });
    await writeFile(
      path.join(stagingPV, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-pdf-ok",
            kind: "passage",
            title: "Verified quote on page 1",
            role: "primary",
            targetClaimIds: ["claim-1"],
            declaredInputs: ["paper.pdf", "assay.csv"],
            verdict: "supports",
            summary: "Paper confirms 42% increase.",
            passage: {
              sourceFile: "paper.pdf",
              page: 1,
              quote: "Compound X significantly increased cell viability by 42 percent.",
            },
          },
          {
            id: "chk-pdf-bad-page",
            kind: "passage",
            title: "Out-of-range page",
            role: "primary",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Claims page 99.",
            passage: {
              sourceFile: "paper.pdf",
              page: 99,
              quote: "Compound X significantly increased cell viability",
            },
          },
          {
            id: "chk-pdf-bad-quote",
            kind: "passage",
            title: "Fabricated quote",
            role: "primary",
            targetClaimIds: ["claim-1"],
            verdict: "contradicts",
            summary: "Fabricated contradiction.",
            passage: {
              sourceFile: "paper.pdf",
              page: 1,
              quote: "This sentence does not appear anywhere in the document.",
            },
          },
          {
            id: "chk-pdf-corrupt",
            kind: "passage",
            title: "Corrupt PDF",
            role: "primary",
            targetClaimIds: ["claim-1"],
            verdict: "supports",
            summary: "Cites corrupt PDF.",
            passage: {
              sourceFile: "corrupt.pdf",
              page: 1,
              quote: "anything",
            },
          },
        ],
      }),
      "utf8",
    );
    const pvRes = await ingestAgentProposal(
      projectDir,
      runPassages,
      { actor: "agent" },
      { sandboxMode: "workspace-only" },
    );

    const okChk = pvRes.after.project.checks["chk-pdf-ok"]!;
    assert.equal(okChk.verdict, "supports");
    assert.equal(okChk.summary, "Paper confirms 42% increase.");
    assert.equal(okChk.dataUnit.inputHashes.length, 2, "Must hash ALL declaredInputs into dataUnit.inputHashes");

    for (const unverifiedId of ["chk-pdf-bad-page", "chk-pdf-bad-quote", "chk-pdf-corrupt"]) {
      const badChk = pvRes.after.project.checks[unverifiedId]!;
      assert.equal(badChk.verdict, "inconclusive", `${unverifiedId} must be forced to inconclusive`);
      assert.ok(badChk.summary.endsWith(" (unverified passage)"), `${unverifiedId} summary must note unverified passage`);
    }

    // Must-Fix #11: Modifying extra declaredInput (assay.csv) makes passage check chk-pdf-ok STALE!
    const origAssay = await readFile(path.join(projectDir, "sources", "assay.csv"), "utf8");
    await writeFile(path.join(projectDir, "sources", "assay.csv"), `${origAssay}S7,SiteD,treated,25.0\n`, "utf8");
    const hashesAfterEdit = await readOnDiskCheckHashes(projectDir, pvRes.after.project);
    assert.equal(evaluateCheckFreshness(okChk, hashesAfterEdit["chk-pdf-ok"]).isStale, true);
    await writeFile(path.join(projectDir, "sources", "assay.csv"), origAssay, "utf8");

    // 3. Scope enforcement: authorizedClaimIds rejects check links & changes targeting claim-2.
    const runOutOfScope = "run-out-of-scope";
    const stagingOOS = path.join(projectDir, "work", "v2-runs", runOutOfScope);
    await mkdir(path.join(stagingOOS, "scripts"), { recursive: true });
    await writeFile(
      path.join(stagingOOS, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-oos",
            kind: "passage",
            title: "Out of scope link",
            role: "context",
            targetClaimIds: ["claim-2"],
            verdict: "supports",
            passage: { sourceFile: "paper.pdf", page: 1, quote: "Compound X" },
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        ingestAgentProposal(
          projectDir,
          runOutOfScope,
          { actor: "agent" },
          { sandboxMode: "workspace-only", authorizedClaimIds: new Set(["claim-1"]) },
        ),
      /outside authorized scope/i,
    );

    // 4. Must-Fix #12: SandboxUnavailableError leaves ZERO unstarted checks/<id>/ folder and ZERO partial evidence links!
    const runNoSandbox = "run-no-sandbox";
    const stagingNS = path.join(projectDir, "work", "v2-runs", runNoSandbox);
    await mkdir(path.join(stagingNS, "scripts"), { recursive: true });
    await writeFile(path.join(stagingNS, "scripts", "chk-unstarted.py"), CLEAN_CHECK_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingNS, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-unstarted",
            kind: "data",
            title: "Must not publish without sandbox",
            role: "primary",
            targetClaimIds: ["claim-2"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-unstarted.py",
            params: { input_file: "assay.csv", min_diff: 5.0 },
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        ingestAgentProposal(
          projectDir,
          runNoSandbox,
          { actor: "agent" },
          { sandboxMode: "os", platform: "linux", bwrapPath: null },
        ),
      SandboxUnavailableError,
    );

    const afterSandboxErr = await readProject(projectDir);
    assert.equal(afterSandboxErr.checks["chk-unstarted"], undefined, "Unstarted check must not be in project.json");
    assert.equal(
      afterSandboxErr.claims.find((c) => c.id === "claim-2")?.evidence.length,
      0,
      "Partial evidence link must not be persisted on sandbox failure",
    );
    const unstartedDirExists = await stat(path.join(projectDir, "checks", "chk-unstarted")).then(
      () => true,
      () => false,
    );
    assert.equal(unstartedDirExists, false, "Unstarted checks/chk-unstarted/ directory must not exist");
  } finally {
    await cleanup();
  }
});

test("Fault 1: targetLinks supports per-claim directions and discriminate widens rival scope under claim:<id>", async () => {
  const claims: Claim[] = [
    {
      id: "claim-a",
      text: "Hypothesis A explains the effect ({{chk-primary:mean_diff:.2f}}).",
      evidence: [{ checkId: "chk-primary", role: "primary" }],
      competingGroupId: "grp-mech",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
    {
      id: "claim-b",
      text: "Hypothesis B explains the effect instead.",
      evidence: [{ checkId: "chk-primary", role: "primary" }],
      competingGroupId: "grp-mech",
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
    {
      id: "claim-c",
      text: "Unrelated claim outside competing group.",
      evidence: [{ checkId: "chk-primary", role: "primary" }],
      authoredBy: { actor: "scientist" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
  ];
  const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    // Validation: reject specifying both non-empty targetClaimIds and targetLinks, or duplicate targetLinks claimId.
    const runBoth = "run-both-targets";
    const stagingBoth = path.join(projectDir, "work", "v2-runs", runBoth);
    await mkdir(path.join(stagingBoth, "scripts"), { recursive: true });
    await writeFile(path.join(stagingBoth, "scripts", "chk-both.py"), PASSING_BREAKIT_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingBoth, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-both",
            kind: "data",
            title: "Conflicting link fields",
            role: "replication",
            targetClaimIds: ["claim-a"],
            targetLinks: [{ claimId: "claim-b", direction: "opposite" }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-both.py",
            params: {},
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runBoth, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /cannot specify both non-empty targetClaimIds and targetLinks/i,
    );

    const runDupLink = "run-dup-target-link";
    const stagingDup = path.join(projectDir, "work", "v2-runs", runDupLink);
    await mkdir(path.join(stagingDup, "scripts"), { recursive: true });
    await writeFile(path.join(stagingDup, "scripts", "chk-dup.py"), PASSING_BREAKIT_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingDup, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-dup",
            kind: "data",
            title: "Duplicate claimId in targetLinks",
            role: "replication",
            targetLinks: [
              { claimId: "claim-a", direction: "same" },
              { claimId: "claim-a", direction: "opposite" },
            ],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-dup.py",
            params: {},
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, runDupLink, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /duplicate targetLinks claimId "claim-a"/i,
    );

    // End-to-end: Autopilot under scope: "claim:claim-a" runs break-it on claim-a, then discriminate targeting BOTH claim-a and rival claim-b via targetLinks.
    let step = 0;
    const seenInstructions: string[] = [];
    const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
      step += 1;
      seenInstructions.push(req.instruction);
      const stagingDir = extractStagingDir(req);
      if (step === 1) {
        await writeFile(path.join(stagingDir, "scripts", "chk-bi-a.py"), PASSING_BREAKIT_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-bi-a",
                kind: "data",
                title: "Break-It on claim-a",
                role: "break-it",
                targetClaimIds: ["claim-a"],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-bi-a.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
      } else {
        await writeFile(path.join(stagingDir, "scripts", "chk-disc-1.py"), PASSING_BREAKIT_SCRIPT, "utf8");
        await writeFile(
          path.join(stagingDir, "proposal.json"),
          JSON.stringify({
            checks: [
              {
                id: "chk-disc-1",
                kind: "data",
                title: "Discriminating check between claim-a and claim-b",
                role: "replication",
                targetLinks: [
                  { claimId: "claim-a", direction: "same" },
                  { claimId: "claim-b", direction: "opposite", role: "primary" },
                ],
                declaredInputs: ["assay.csv"],
                scriptFile: "scripts/chk-disc-1.py",
                params: {},
              },
            ],
          }),
          "utf8",
        );
      }
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    await autopilot.start("proj-rival-scope", projectDir, {
      scope: "claim:claim-a",
      maxDurationMs: 30_000,
      maxRuns: 4,
      stopWhen: "separated",
    });

    const finalStatus = await autopilot.waitForCompletion("proj-rival-scope");
    assert.equal(finalStatus.isRunning, false);
    assert.equal(finalStatus.runsCompleted, 2);
    assert.equal(finalStatus.stopReason, "one-supported-survivor");
    assert.equal(provider.calls.length, 2);

    // Staging instructions document targetLinks and standard robustness checks.
    assert.ok(seenInstructions[0]?.includes("targetLinks"));
    assert.ok(seenInstructions[0]?.includes("leave-one-group-out"));
    assert.ok(seenInstructions[0]?.includes("subgroup reversal"));

    const saved = await readProject(projectDir);
    const evaluated = evaluateProject(saved, await readOnDiskCheckHashes(projectDir, saved));
    const evalA = evaluated.claims.find((c) => c.claim.id === "claim-a")!;
    const evalB = evaluated.claims.find((c) => c.claim.id === "claim-b")!;
    const evalC = evaluated.claims.find((c) => c.claim.id === "claim-c")!;

    assert.equal(evalA.predicates.S, true);
    assert.equal(evalA.predicates.D, false);
    assert.ok(evalA.supportingCheckIds.includes("chk-disc-1"));
    assert.equal(evalB.predicates.D, true);
    assert.equal(evalB.primaryStatus, "contradicted");
    assert.ok(evalB.contradictingCheckIds.includes("chk-disc-1"));
    assert.equal(evalC.claim.evidence.length, 1, "Unrelated claim-c outside competing group must remain untouched");

    const linkA = saved.claims.find((c) => c.id === "claim-a")!.evidence.find((e) => e.checkId === "chk-disc-1");
    const linkB = saved.claims.find((c) => c.id === "claim-b")!.evidence.find((e) => e.checkId === "chk-disc-1");
    assert.deepEqual(linkA, { checkId: "chk-disc-1", role: "replication", direction: "same" });
    assert.deepEqual(linkB, { checkId: "chk-disc-1", role: "primary", direction: "opposite" });

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Fault 2: Autopilot stop reasons distinguish one-supported-survivor, none-survived, and not-separable", async () => {
  const CONTRADICTING_SCRIPT = `import argparse
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    parser.parse_args()
    out_dir = Path(parser.parse_args().out)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "verdict": "contradicts",
        "summary": "Data contradicts the hypothesis.",
        "metrics": {"delta": -1.0},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

  const INCONCLUSIVE_SCRIPT = `import argparse
import json
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "verdict": "inconclusive",
        "summary": "Insufficient signal to decide.",
        "metrics": {"delta": 0.0},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));
  try {
    // Case A: one-supported-survivor (claim-a supported & alive, claim-b contradicted)
    {
      const claims: Claim[] = [
        {
          id: "claim-a",
          text: "Hypothesis A ({{chk-primary:mean_diff:.2f}}).",
          evidence: [{ checkId: "chk-primary", role: "primary" }],
          competingGroupId: "grp-a",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          id: "claim-b",
          text: "Hypothesis B ({{chk-primary:mean_diff:.2f}}).",
          evidence: [{ checkId: "chk-primary", role: "primary" }],
          competingGroupId: "grp-a",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ];
      const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
      try {
        let step = 0;
        const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
          step += 1;
          const stagingDir = extractStagingDir(req);
          if (step <= 2) {
            const target = step === 1 ? "claim-a" : "claim-b";
            const cid = `chk-bi-${step}`;
            await writeFile(path.join(stagingDir, "scripts", `${cid}.py`), PASSING_BREAKIT_SCRIPT, "utf8");
            await writeFile(
              path.join(stagingDir, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: cid,
                    kind: "data",
                    title: `Break-It ${target}`,
                    role: "break-it",
                    targetClaimIds: [target],
                    declaredInputs: ["assay.csv"],
                    scriptFile: `scripts/${cid}.py`,
                    params: {},
                  },
                ],
              }),
              "utf8",
            );
          } else {
            await writeFile(path.join(stagingDir, "scripts", "chk-disc.py"), PASSING_BREAKIT_SCRIPT, "utf8");
            await writeFile(
              path.join(stagingDir, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-disc",
                    kind: "data",
                    title: "Separating check",
                    role: "replication",
                    targetLinks: [
                      { claimId: "claim-a", direction: "same" },
                      { claimId: "claim-b", direction: "opposite" },
                    ],
                    declaredInputs: ["assay.csv"],
                    scriptFile: "scripts/chk-disc.py",
                    params: {},
                  },
                ],
              }),
              "utf8",
            );
          }
        });
        const runner = new V2AgentRunner({
          agentPrograms: [provider.program],
          packageCacheFolder: cacheDir,
          pythonsFolder: cacheDir,
          uvPath: "/usr/bin/env",
          sandboxMode: "workspace-only",
        });
        const autopilot = new V2AutopilotController({ agentRunner: runner });
        await autopilot.start("proj-one-survivor", projectDir, {
          scope: "all",
          maxDurationMs: 30_000,
          maxRuns: 5,
          stopWhen: "separated",
        });
        const done = await autopilot.waitForCompletion("proj-one-survivor");
        assert.equal(done.stopReason, "one-supported-survivor");
        assert.equal(done.runsCompleted, 3);
        await autopilot.close();
        await runner.close();
      } finally {
        await cleanup();
      }
    }

    // Case B: none-survived (both rivals contradicted -> 0 alive survivors)
    {
      const claims: Claim[] = [
        {
          id: "claim-a",
          text: "Hypothesis A ({{chk-primary:mean_diff:.2f}}).",
          evidence: [{ checkId: "chk-primary", role: "primary" }],
          competingGroupId: "grp-b",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          id: "claim-b",
          text: "Hypothesis B ({{chk-primary:mean_diff:.2f}}).",
          evidence: [{ checkId: "chk-primary", role: "primary" }],
          competingGroupId: "grp-b",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ];
      const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: true });
      try {
        let step = 0;
        const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
          step += 1;
          const stagingDir = extractStagingDir(req);
          const target = step === 1 ? "claim-a" : "claim-b";
          const cid = `chk-contra-${step}`;
          await writeFile(path.join(stagingDir, "scripts", `${cid}.py`), CONTRADICTING_SCRIPT, "utf8");
          await writeFile(
            path.join(stagingDir, "proposal.json"),
            JSON.stringify({
              checks: [
                {
                  id: cid,
                  kind: "data",
                  title: `Contradict ${target}`,
                  role: "primary",
                  targetClaimIds: [target],
                  declaredInputs: ["assay.csv"],
                  scriptFile: `scripts/${cid}.py`,
                  params: {},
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
        });
        const autopilot = new V2AutopilotController({ agentRunner: runner });
        await autopilot.start("proj-none-survived", projectDir, {
          scope: "all",
          maxDurationMs: 30_000,
          maxRuns: 5,
          stopWhen: "separated",
        });
        const done = await autopilot.waitForCompletion("proj-none-survived");
        assert.equal(done.stopReason, "none-survived");
        assert.equal(done.runsCompleted, 2);
        await autopilot.close();
        await runner.close();
      } finally {
        await cleanup();
      }
    }

    // Case C: not-separable (1 unsupported alive survivor: claim-b contradicted, claim-a alive with S=false)
    {
      const claims: Claim[] = [
        {
          id: "claim-a",
          text: "Untested hypothesis A.",
          evidence: [],
          competingGroupId: "grp-c",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
        {
          id: "claim-b",
          text: "Untested hypothesis B.",
          evidence: [],
          competingGroupId: "grp-c",
          authoredBy: { actor: "scientist" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:00:00.000Z",
        },
      ];
      const { projectDir, cleanup } = await createTempProject({ claims, withPrimaryCheck: false });
      try {
        let step = 0;
        const provider = createFakeAgentProgram("Codex", "gpt-5.4", async (req) => {
          step += 1;
          const stagingDir = extractStagingDir(req);
          if (step === 1) {
            // Contradict claim-b only; leave claim-a alive without supporting primary/replication evidence (S === false).
            await writeFile(path.join(stagingDir, "scripts", "chk-contra-b.py"), CONTRADICTING_SCRIPT, "utf8");
            await writeFile(
              path.join(stagingDir, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: "chk-contra-b",
                    kind: "data",
                    title: "Contradict claim-b only",
                    role: "primary",
                    targetLinks: [{ claimId: "claim-b", direction: "same" }],
                    declaredInputs: ["assay.csv"],
                    scriptFile: "scripts/chk-contra-b.py",
                    params: {},
                  },
                ],
              }),
              "utf8",
            );
          } else {
            const cid = `chk-inc-${step}`;
            await writeFile(path.join(stagingDir, "scripts", `${cid}.py`), INCONCLUSIVE_SCRIPT, "utf8");
            await writeFile(
              path.join(stagingDir, "proposal.json"),
              JSON.stringify({
                checks: [
                  {
                    id: cid,
                    kind: "data",
                    title: `Inconclusive follow-up ${step}`,
                    role: "break-it",
                    targetClaimIds: ["claim-a"],
                    declaredInputs: ["assay.csv"],
                    scriptFile: `scripts/${cid}.py`,
                    params: {},
                  },
                ],
              }),
              "utf8",
            );
          }
        });
        const runner = new V2AgentRunner({
          agentPrograms: [provider.program],
          packageCacheFolder: cacheDir,
          pythonsFolder: cacheDir,
          uvPath: "/usr/bin/env",
          sandboxMode: "workspace-only",
        });
        const autopilot = new V2AutopilotController({ agentRunner: runner });
        await autopilot.start("proj-not-separable", projectDir, {
          scope: "all",
          maxDurationMs: 30_000,
          maxRuns: 10,
          stopWhen: "separated",
        });
        const done = await autopilot.waitForCompletion("proj-not-separable");
        assert.equal(done.stopReason, "not-separable");
        assert.ok(done.runsCompleted >= 2, "Must not stop early as separated when survivor has S === false");
        await autopilot.close();
        await runner.close();
      } finally {
        await cleanup();
      }
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("Fault 3: Autopilot runs intake once on a fresh project and stops cleanly with awaiting-user-review", async () => {
  const { projectDir, cleanup } = await createTempProject({ claims: [], withPrimaryCheck: false });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-cache-"));

  try {
    const provider = createFakeAgentProgram("Claude", "claude-sonnet-4-6", async (req) => {
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-fresh-intake.py"), CLEAN_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-fresh-intake",
              kind: "data",
              title: "Initial intake signal",
              role: "primary",
              declaredInputs: ["assay.csv"],
              unitColumn: "sample_id",
              unitKind: "global",
              scriptFile: "scripts/chk-fresh-intake.py",
              params: { input_file: "assay.csv", min_diff: 5.0 },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "claim-starter-1",
              proposedText: "Compound X increases value by {{chk-fresh-intake:mean_diff:.2f}} units.",
              proposedEvidence: [{ checkId: "chk-fresh-intake", role: "primary" }],
              reason: "Starter claim from fresh project intake",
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
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    // First run on fresh project (0 claims, 0 pending, sources/assay.csv exists): runs intake once, then stops awaiting user review in explicit guided mode.
    await autopilot.start("proj-fresh", projectDir, {
      scope: "all",
      mode: "guided",
      maxDurationMs: 30_000,
      maxRuns: 3,
      stopWhen: "separated",
    });
    const firstDone = await autopilot.waitForCompletion("proj-fresh");
    assert.equal(firstDone.isRunning, false);
    assert.equal(firstDone.runsCompleted, 1);
    assert.equal(firstDone.stopReason, "awaiting-user-review");
    assert.equal(firstDone.lastBriefing?.stopReason, "awaiting-user-review");
    assert.equal(provider.calls.length, 1);

    const saved = await readProject(projectDir);
    assert.equal(saved.claims.length, 0);
    assert.equal(saved.trackedChanges.length, 1);
    assert.equal(saved.trackedChanges[0]?.status, "pending");

    // Second run while starter claim is still pending: immediately stops with awaiting-user-review without re-running intake.
    await autopilot.start("proj-fresh", projectDir, {
      scope: "all",
      mode: "guided",
      maxDurationMs: 30_000,
      maxRuns: 3,
      stopWhen: "separated",
    });
    const secondDone = await autopilot.waitForCompletion("proj-fresh");
    assert.equal(secondDone.isRunning, false);
    assert.equal(secondDone.runsCompleted, 0);
    assert.equal(secondDone.stopReason, "awaiting-user-review");
    assert.equal(provider.calls.length, 1);

    await autopilot.close();
    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Live-run regressions: auto-creates cache dirs/log, forwards targetLinks to new add-claims, and tolerates blank CSV unitColumn cells", async () => {
  const { projectDir, cleanup } = await createTempProject({ claims: [], withPrimaryCheck: false });
  const missingParent = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-missing-"));
  const missingCacheDir = path.join(missingParent, "nested-cache");
  const missingPythonsDir = path.join(missingParent, "nested-pythons");

  try {
    // Write a real-world CSV with a blank cell in the proposed unitColumn.
    const messyCsv = [
      "sample_id,condition,value",
      "s1,treated,10.5",
      ",vehicle,2.0",
      "s3,treated,11.2",
      "s4,vehicle,1.8",
    ].join("\n") + "\n";
    await writeFile(path.join(projectDir, "sources", "messy.csv"), messyCsv, "utf8");

    let observedRunLogExists = false;
    let observedCacheExists = false;
    let observedPythonsExists = false;

    const provider = createFakeAgentProgram("Codex", "gpt-6.2-sol", async (req) => {
      observedRunLogExists = await stat(req.runLogFile).then(
        (s) => s.isFile(),
        () => false,
      );
      observedCacheExists = await stat(req.packageCacheFolder).then(
        (s) => s.isDirectory(),
        () => false,
      );
      observedPythonsExists = await stat(req.pythonsFolder).then(
        (s) => s.isDirectory(),
        () => false,
      );

      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-live-intake.py"), CLEAN_CHECK_SCRIPT, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-live-intake",
              kind: "data",
              title: "Discriminating intake check",
              role: "primary",
              targetLinks: [
                { claimId: "hyp-consistent", role: "primary", direction: "opposite" },
                { claimId: "hyp-variable", role: "primary", direction: "same" },
              ],
              declaredInputs: ["messy.csv"],
              unitColumn: "sample_id",
              unitKind: "global",
              scriptFile: "scripts/chk-live-intake.py",
              params: { input_file: "messy.csv", min_diff: 5.0 },
            },
          ],
          changes: [
            {
              kind: "add-claim",
              claimId: "hyp-consistent",
              proposedText: "Consistent effect ({{chk-live-intake:mean_diff:.2f}}).",
              reason: "Rival A",
            },
            {
              kind: "add-claim",
              claimId: "hyp-variable",
              proposedText: "Variable effect ({{chk-live-intake:mean_diff:.2f}}).",
              reason: "Rival B",
            },
          ],
        }),
        "utf8",
      );
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: missingCacheDir,
      pythonsFolder: missingPythonsDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });

    const launched = await runner.startIntakeRun("proj-live-reg", projectDir);
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.equal(observedRunLogExists, true, "runLogFile must be created before startRun");
    assert.equal(observedCacheExists, true, "packageCacheFolder must be created before startRun");
    assert.equal(observedPythonsExists, true, "pythonsFolder must be created before startRun");

    const saved = await readProject(projectDir);
    const check = saved.checks["chk-live-intake"];
    assert.ok(check);
    assert.equal(check.verdict, "supports");
    // Blank cell in unitColumn falls back conservatively (no unitIds, hashes preserved).
    assert.deepEqual(check.dataUnit.unitIds, []);
    assert.equal(check.dataUnit.inputHashes.length, 1);

    // targetLinks pointing to newly proposed add-claims were forwarded into proposedEvidence with directions preserved.
    const hypConsistent = saved.trackedChanges.find((c) => c.claimId === "hyp-consistent");
    const hypVariable = saved.trackedChanges.find((c) => c.claimId === "hyp-variable");
    assert.deepEqual(hypConsistent?.proposedEvidence, [
      { checkId: "chk-live-intake", role: "primary", direction: "opposite" },
    ]);
    assert.deepEqual(hypVariable?.proposedEvidence, [
      { checkId: "chk-live-intake", role: "primary", direction: "same" },
    ]);

    await runner.close();
  } finally {
    await rm(missingParent, { recursive: true, force: true });
    await cleanup();
  }
});

test("Fable upgrades in agent-runner: rejects overlapping discriminating predicts before execution, grades non-overlapping rivals mechanically, and prompts for figures + details object", async () => {
  const rivalA: Claim = {
    id: "claim-pos",
    text: "Effect is positive.",
    competingGroupId: "grp-sign",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const rivalB: Claim = {
    id: "claim-neg",
    text: "Effect is non-positive.",
    competingGroupId: "grp-sign",
    evidence: [],
    authoredBy: { actor: "scientist" },
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
  const { projectDir, cleanup } = await createTempProject({ claims: [rivalA, rivalB], withPrimaryCheck: false });
  const cacheDir = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-fable-"));

  try {
    const markerFile = path.join(cacheDir, "should-not-run.txt");
    const canaryScript = `import argparse
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
parser.parse_args()
Path(${JSON.stringify(markerFile)}).write_text("RAN", encoding="utf-8")
`;
    const ciScript = `import argparse, json
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument("--params", required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
(out_dir / "figure.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'></svg>", encoding="utf-8")
payload = {
    "verdict": "inconclusive",
    "summary": "CI lies strictly above 0",
    "metrics": {"within_site_diff": 1.4},
    "intervals": {"within_site_diff": {"low": 0.6, "high": 2.2}},
    "figurePath": "figure.svg",
    "details": {"n_sites": 12},
}
(out_dir / "result.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
`;

    // 1. Overlapping predicted ranges across rival claims MUST be rejected BEFORE running the script.
    const overlapRunId = "run-overlap";
    const overlapStaging = path.join(projectDir, "work", "v2-runs", overlapRunId);
    await mkdir(path.join(overlapStaging, "scripts"), { recursive: true });
    await writeFile(path.join(overlapStaging, "scripts", "chk-overlap.py"), canaryScript, "utf8");
    await writeFile(
      path.join(overlapStaging, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-overlap",
            kind: "data",
            title: "Overlapping predictions",
            role: "primary",
            targetLinks: [
              { claimId: "claim-pos", predicts: { metric: "within_site_diff", low: -0.5, high: 3.0 } },
              { claimId: "claim-neg", predicts: { metric: "within_site_diff", low: -3.0, high: 0.5 } },
            ],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/chk-overlap.py",
            params: {},
          },
        ],
      }),
      "utf8",
    );
    await assert.rejects(
      () => ingestAgentProposal(projectDir, overlapRunId, { actor: "agent" }, { sandboxMode: "workspace-only" }),
      /overlapping predicted ranges on metric "within_site_diff"/i,
    );
    const ranCanary = await stat(markerFile).then(
      () => true,
      () => false,
    );
    assert.equal(ranCanary, false, "Script must NOT run when discriminating predictions overlap");

    // 2. Non-overlapping predictions run via V2AgentRunner, prompt instructs details object + figure.svg,
    // and evaluator grades claim-pos -> observed (supports) vs claim-neg -> contradicted despite script verdict="inconclusive"!
    let capturedInstruction = "";
    const provider = createFakeAgentProgram("Codex", "gpt-6.2-sol", async (req) => {
      capturedInstruction = req.instruction;
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "scripts", "chk-ci-disc.py"), ciScript, "utf8");
      await writeFile(
        path.join(stagingDir, "proposal.json"),
        JSON.stringify({
          checks: [
            {
              id: "chk-ci-disc",
              kind: "data",
              title: "Interval-graded discriminating check",
              role: "primary",
              targetLinks: [
                { claimId: "claim-pos", predicts: { metric: "within_site_diff", low: 0, high: null } },
                { claimId: "claim-neg", predicts: { metric: "within_site_diff", low: null, high: 0 } },
              ],
              declaredInputs: ["assay.csv"],
              scriptFile: "scripts/chk-ci-disc.py",
              params: {},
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
    });

    const launched = await runner.startAskRun("proj-fable", projectDir, "Test both rivals with intervals");
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.match(capturedInstruction, /result\.details` MUST be a JSON object/i);
    assert.match(capturedInstruction, /figure\.svg/i);
    assert.match(capturedInstruction, /deep_dive_plot_style\.mplstyle/i);
    assert.match(capturedInstruction, /proposedRefinedFrom/i);

    const evalPos = outcome.ingestion?.after.claims.find((c) => c.claim.id === "claim-pos");
    const evalNeg = outcome.ingestion?.after.claims.find((c) => c.claim.id === "claim-neg");
    assert.equal(evalPos?.primaryStatus, "observed");
    assert.equal(evalNeg?.primaryStatus, "contradicted");

    await runner.close();
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
    await cleanup();
  }
});

test("Antigravity compatibility: V2AgentRunner scratchRootFolder keeps disposableStagingDir outside os.tmpdir() so createAntigravitySettings succeeds", async () => {
  const { projectDir, cleanup } = await createTempProject();
  // Place simulated appDataFolder outside os.tmpdir() (mirroring ~/Library/Application Support/deep-dive).
  const fakeAppData = await mkdtemp(path.join(homedir(), ".deep-dive-v2-agy-test-"));
  const packageCache = path.join(fakeAppData, "package-cache");
  const pythonsDir = path.join(fakeAppData, "python");
  const scratchRoot = path.join(fakeAppData, "v2-agent-workspaces");

  try {
    await Promise.all([mkdir(packageCache, { recursive: true }), mkdir(pythonsDir, { recursive: true })]);
    let capturedRequest: RunRequest | undefined;
    const provider = createFakeAgentProgram("Antigravity", "gemini-4-neon", async (req) => {
      capturedRequest = req;
      // Must NOT throw Antigravity's tmpdir overlap error!
      const settings = createAntigravitySettings(req);
      assert.ok(settings.permissions.allow.some((rule) => rule.startsWith("write_file(")));
      const stagingDir = extractStagingDir(req);
      await writeFile(path.join(stagingDir, "proposal.json"), JSON.stringify({ checks: [], changes: [] }), "utf8");
    });

    const runner = new V2AgentRunner({
      agentPrograms: [provider.program],
      packageCacheFolder: packageCache,
      pythonsFolder: pythonsDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
      scratchRootFolder: scratchRoot,
    });

    const launched = await runner.startIntakeRun("proj-agy", projectDir);
    const outcome = await launched.done;
    assert.equal(outcome.error, undefined);
    assert.ok(capturedRequest !== undefined);
    assert.ok(capturedRequest.boardFolder.startsWith(scratchRoot));
    await runner.close();
  } finally {
    await rm(fakeAppData, { recursive: true, force: true });
    await cleanup();
  }
});

test("Duo R1 Builder C: MF #6 refutesClaimOnFailure scientist-only + max_control_abs, and SF Retries 3-attempt chain (stale -> failed -> passing)", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    const csvWithSham = [
      "sample_id,condition,value",
      "S1,vehicle,10.0",
      "S2,vehicle,10.4",
      "S3,treated,18.0",
      "S4,treated,18.5",
      "S5,sham,14.0",
      "S6,sham,14.2",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources", "assay.csv"), csvWithSham, "utf8");
    const initProj = await readProject(projectDir);
    const initNow = "2026-12-20T00:00:00Z";
    await writeProject(projectDir, {
      ...initProj,
      claims: [
        {
          id: "claim-1",
          text: "Treatment raises assay readout.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: initNow,
          updatedAt: initNow,
        },
      ],
    });

    // 1. MF #6: actor="agent" can NEVER set refutesClaimOnFailure: true even if requested;
    //    actor="scientist" sets both check.refutesClaimOnFailure=true and params.refutes_claim_on_failure=true,
    //    and preserves both max_control_abs and max_control_abs_effect!
    const agentAttempt = await runDeterministicBreakIt(
      projectDir,
      "claim-1",
      {
        mode: "deterministic",
        deterministicKind: "negative-control",
        sourceFile: "assay.csv",
        refutesClaimOnFailure: true,
        params: {
          input_csv: "assay.csv",
          condition_column: "condition",
          value_column: "value",
          baseline_label: "vehicle",
          active_label: "treated",
          control_label: "sham",
          max_control_abs: 0.5,
          refutes_claim_on_failure: true,
        },
      },
      { actor: "agent", sandboxMode: "workspace-only" },
    );
    assert.equal(agentAttempt.check.refutesClaimOnFailure, undefined, "Agent actor must NEVER set refutesClaimOnFailure=true");
    const agentParams = await readCheckParams(projectDir, agentAttempt.check.id);
    assert.equal(agentParams.refutes_claim_on_failure, undefined);
    assert.equal(agentParams.max_control_abs, undefined, "Legacy max_control_abs must be normalized away");
    assert.equal(agentParams.max_control_abs_effect, 0.5);

    const sciAttempt = await runDeterministicBreakIt(
      projectDir,
      "claim-1",
      {
        mode: "deterministic",
        deterministicKind: "negative-control",
        sourceFile: "assay.csv",
        refutesClaimOnFailure: true,
        params: {
          input_csv: "assay.csv",
          condition_column: "condition",
          value_column: "value",
          baseline_label: "vehicle",
          active_label: "treated",
          control_label: "sham",
          max_control_abs: 0.5,
        },
      },
      { actor: "scientist", sandboxMode: "workspace-only" },
    );
    assert.equal(sciAttempt.check.refutesClaimOnFailure, true, "Scientist actor must persist refutesClaimOnFailure=true");
    const sciParams = await readCheckParams(projectDir, sciAttempt.check.id);
    assert.equal(sciParams.refutes_claim_on_failure, true);
    assert.equal(sciParams.max_control_abs, undefined, "Legacy max_control_abs must be normalized away");
    assert.equal(sciParams.max_control_abs_effect, 0.5);

    // 2. SF Retries: 3-attempt sequence (stale chk1 -> failed chk2 pointing to chk1 -> passing chk3):
    //    chk3 must chain to chk2 (even when explicitly retrying chk1 or auto-selected by autopilot)!
    const now = "2026-12-20T00:00:00Z";
    const assayHash = createHash("sha256")
      .update(await readFile(path.join(projectDir, "sources", "assay.csv")))
      .digest("hex");
    const proj = await readProject(projectDir);
    const primaryTargetChk: Check = {
      id: "chk-primary-1",
      kind: "data",
      title: "Primary assay check",
      role: "primary",
      verdict: "supports",
      summary: "ok",
      declaredInputs: ["assay.csv"],
      dataUnit: { unitIds: ["S1", "S2", "S3", "S4"], inputHashes: [assayHash], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      result: { verdict: "supports", summary: "ok", metrics: { diff: 8.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: "s-primary",
        paramsHash: "p-primary",
        inputHashes: { "assay.csv": assayHash },
        resultHash: "r-primary",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const staleChk1: Check = {
      id: "breakit-duplicate-rows-1",
      kind: "data",
      title: "Duplicate rows attempt 1",
      role: "break-it",
      verdict: "stale",
      summary: "stale",
      declaredInputs: ["assay.csv"],
      targetCheckId: "chk-primary-1",
      dataUnit: { unitIds: [], inputHashes: ["old-hash"], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      result: { verdict: "supports", summary: "ok", metrics: {}, details: { break_it_kind: "duplicate-rows" } },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const failedChk2: Check = {
      id: "breakit-duplicate-rows-2",
      kind: "data",
      title: "Duplicate rows attempt 2",
      role: "break-it",
      verdict: "failed",
      summary: "failed",
      declaredInputs: ["assay.csv"],
      targetCheckId: "chk-primary-1",
      supersedesCheckId: "breakit-duplicate-rows-1",
      supersedesMeta: { claimId: "claim-1", role: "break-it", kind: "duplicate-rows" },
      dataUnit: { unitIds: [], inputHashes: ["old-hash"], derivedFromHashes: [], cohortIds: [], rowFingerprintCounts: {} },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const updatedProj = {
      ...proj,
      checks: {
        ...proj.checks,
        "chk-primary-1": primaryTargetChk,
        "breakit-duplicate-rows-1": staleChk1,
        "breakit-duplicate-rows-2": failedChk2,
      },
      claims: proj.claims.map((c) =>
        c.id === "claim-1"
          ? {
              ...c,
              evidence: [
                ...c.evidence,
                { checkId: "chk-primary-1", role: "primary" as const },
                { checkId: "breakit-duplicate-rows-1", role: "break-it" as const },
                { checkId: "breakit-duplicate-rows-2", role: "break-it" as const },
              ],
            }
          : c,
      ),
    };
    await writeProject(projectDir, updatedProj);

    const evalMid = evaluateProject(updatedProj, await readOnDiskCheckHashes(projectDir, updatedProj));
    const claimMid = updatedProj.claims.find((c) => c.id === "claim-1")!;
    // Autopilot helper must pick chk2 (latest un-superseded failed retry chained to chk1).
    assert.equal(
      findSupersedableDeterministicCheckId(updatedProj, claimMid, evalMid.checkFreshness, {
        role: "break-it",
        kind: "duplicate-rows",
        targetCheckId: "chk-primary-1",
      }),
      "breakit-duplicate-rows-2",
    );

    // Passing attempt 3 (even when explicitly requesting supersedesCheckId: "breakit-duplicate-rows-1")
    // advances to the chain head "breakit-duplicate-rows-2" so chk3 -> chk2 -> chk1 forms a clean chain!
    const attempt3 = await runDeterministicBreakIt(
      projectDir,
      "claim-1",
      {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        sourceFile: "assay.csv",
        targetCheckId: "chk-primary-1",
        supersedesCheckId: "breakit-duplicate-rows-1",
        params: {
          input_csv: "assay.csv",
          id_column: "sample_id",
          value_columns: ["value"],
        },
      },
      { actor: "scientist", sandboxMode: "workspace-only" },
    );
    assert.equal(attempt3.check.verdict, "supports");
    assert.equal(
      attempt3.check.supersedesCheckId,
      "breakit-duplicate-rows-2",
      "Attempt 3 must chain onto failed chk2 so transitive superseding clears both chk2 and stale chk1",
    );
  } finally {
    await cleanup();
  }
});

test("Duo R2 Builder C: MF #8 multi-claim supersedesMeta.claimIds + targetCheckId inheritance + Ask failedOrStaleChecks + valid low_operator example, SF planning race, SF symlink guard, SF saves cleanup", async () => {
  const { projectDir, cleanup } = await createTempProject();
  const rootDir = await mkdtemp(path.join(tmpdir(), "deep-dive-r2-builder-c-"));
  try {
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    await writeFile(csvPath, SAMPLE_CSV, "utf8");
    const dataUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
    const now = "2026-12-29T00:00:00Z";

    const primaryCheck: Check = {
      id: "chk-primary-r2",
      kind: "data",
      title: "Primary treatment check",
      role: "primary",
      verdict: "supports",
      summary: "Treated exceeds vehicle.",
      dataUnit,
      declaredInputs: ["assay.csv"],
      evidenceSourceKind: "measured",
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
      scriptPath: "checks/chk-primary-r2/script.py",
      paramsPath: "checks/chk-primary-r2/params.json",
      outDir: "checks/chk-primary-r2/out",
      result: { verdict: "supports", summary: "Treated exceeds vehicle.", metrics: { diff: 8.0 } },
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: "a".repeat(64),
        paramsHash: "b".repeat(64),
        inputHashes: { "assay.csv": dataUnit.inputHashes[0]! },
        resultHash: "c".repeat(64),
        exitCode: 0,
        durationMs: 5,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const sharedFailedCheck: Check = {
      id: "chk-shared-failed",
      kind: "data",
      title: "Shared failed check",
      role: "primary",
      verdict: "failed",
      summary: "Crashed on missing import.",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-shared-failed/script.py",
      paramsPath: "checks/chk-shared-failed/params.json",
      outDir: "checks/chk-shared-failed/out",
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const staleBreakIt: Check = {
      id: "breakit-duplicate-rows-stale",
      kind: "data",
      title: "Stale duplicate rows",
      role: "break-it",
      verdict: "stale",
      summary: "Stale duplicate rows audit.",
      targetCheckId: "chk-primary-r2",
      targetCheckRunHash: "old-hash",
      dataUnit,
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/breakit-duplicate-rows-stale/script.py",
      paramsPath: "checks/breakit-duplicate-rows-stale/params.json",
      outDir: "checks/breakit-duplicate-rows-stale/out",
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };

    await writeCheckFiles(projectDir, primaryCheck, { script: CLEAN_CHECK_SCRIPT, params: { alpha: 0.05 } });
    await writeCheckFiles(projectDir, sharedFailedCheck, { script: CLEAN_CHECK_SCRIPT, params: {} });
    await writeCheckFiles(projectDir, staleBreakIt, {
      script: CLEAN_CHECK_SCRIPT,
      params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
    });

    const baseProj = await readProject(projectDir);
    const seededProj = {
      ...baseProj,
      checks: {
        ...baseProj.checks,
        [primaryCheck.id]: primaryCheck,
        [sharedFailedCheck.id]: sharedFailedCheck,
        [staleBreakIt.id]: staleBreakIt,
      },
      claims: [
        {
          id: "claim-x",
          text: "Treatment raises assay values in Cohort X.",
          evidence: [
            { checkId: "chk-primary-r2", role: "primary" as const },
            { checkId: "chk-shared-failed", role: "primary" as const },
            { checkId: "breakit-duplicate-rows-stale", role: "break-it" as const },
          ],
          authoredBy: { actor: "scientist" as const },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-y",
          text: "Treatment raises assay values in Cohort Y.",
          evidence: [{ checkId: "chk-shared-failed", role: "primary" as const }],
          authoredBy: { actor: "scientist" as const },
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    await writeProject(projectDir, seededProj);

    // 1. MF #8 prompt context: createAskPrompt surfaces failedOrStaleChecks with IDs, claimIds, and roles!
    const evalSeeded = evaluateProject(seededProj, await readOnDiskCheckHashes(projectDir, seededProj));
    const askPrompt = createAskPrompt("Retry the failed checks.", "ask", seededProj, evalSeeded, []);
    assert.match(askPrompt, /"failedOrStaleChecks"/);
    assert.match(askPrompt, /"chk-shared-failed"/);
    assert.match(askPrompt, /"breakit-duplicate-rows-stale"/);
    assert.match(askPrompt, /"claim-x"/);
    assert.match(askPrompt, /"claim-y"/);

    // 2. MF #8 ingestion: agent check superseding a shared failed check on Claim X AND Claim Y records claimIds: ["claim-x", "claim-y"],
    //    and agent check superseding a deterministic break-it check inherits targetCheckId + targetCheckRunHash!
    const stagingDir = path.join(projectDir, "work", "v2-runs", "run-r2-mf8");
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    await writeFile(path.join(stagingDir, "scripts", "fix_shared.py"), CLEAN_CHECK_SCRIPT, "utf8");
    const DUP_ROWS_FIX_SCRIPT = [
      "import argparse, json, pathlib",
      "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True)",
      "args = p.parse_args(); out = pathlib.Path(args.out); out.mkdir(parents=True, exist_ok=True)",
      "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'diff': 8.0}, 'details': {'break_it_kind': 'duplicate-rows'}}))",
    ].join("\n");
    await writeFile(path.join(stagingDir, "scripts", "fix_breakit.py"), DUP_ROWS_FIX_SCRIPT, "utf8");
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-shared-fixed",
            kind: "data",
            title: "Fixed shared check",
            role: "primary",
            targetClaimIds: ["claim-x", "claim-y"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/fix_shared.py",
            params: {},
            supersedesCheckId: "chk-shared-failed",
          },
          {
            id: "chk-breakit-fixed",
            kind: "data",
            title: "Fixed duplicate rows audit",
            role: "break-it",
            targetClaimIds: ["claim-x"],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/fix_breakit.py",
            params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
            supersedesCheckId: "breakit-duplicate-rows-stale",
          },
        ],
        changes: [],
      }),
      "utf8",
    );

    const ingested = await ingestAgentProposal(
      projectDir,
      "run-r2-mf8",
      {
        actor: "agent",
        agentProgram: "claude-code",
        model: "claude-sonnet-4-6",
      },
      {
        sandboxMode: "workspace-only",
      },
    );
    assert.deepEqual(ingested.rejectedItems, []);
    const projAfterIngest = await readProject(projectDir);
    const sharedFixed = projAfterIngest.checks["chk-shared-fixed"];
    assert.ok(sharedFixed);
    assert.equal(sharedFixed.supersedesCheckId, "chk-shared-failed");
    assert.deepEqual(sharedFixed.supersedesMeta?.claimIds, ["claim-x", "claim-y"]);

    const breakItFixed = projAfterIngest.checks["chk-breakit-fixed"];
    assert.ok(breakItFixed);
    assert.equal(breakItFixed.supersedesCheckId, "breakit-duplicate-rows-stale");
    assert.equal(breakItFixed.targetCheckId, "chk-primary-r2", "Replacement of break-it check must inherit targetCheckId");
    assert.ok(breakItFixed.targetCheckRunHash, "Replacement of break-it check must stamp targetCheckRunHash");
    assert.equal(breakItFixed.supersedesMeta?.kind, "duplicate-rows");

    // 3. MF #8 protocol example check: low_operator example is valid "le" (never invalid "lt | le")
    const pkgDir = path.join(rootDir, "pkg");
    const pyDir = path.join(rootDir, "py");
    await Promise.all([mkdir(pkgDir, { recursive: true }), mkdir(pyDir, { recursive: true })]);
    let capturedAskInstruction = "";
    const { program: fakeProg } = createFakeAgentProgram(
      "claude-code",
      "claude-sonnet-4-6",
      async (req) => {
        capturedAskInstruction = req.instruction;
      },
    );
    const runner = new V2AgentRunner({
      agentPrograms: [fakeProg],
      packageCacheFolder: pkgDir,
      pythonsFolder: pyDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
    });
    const askRun = await runner.startAskRun("proj-r2", projectDir, "Check design example");
    await askRun.done;
    assert.equal(capturedAskInstruction.includes('"lt | le"'), false, 'Protocol example must never contain invalid "lt | le"');
    assert.match(capturedAskInstruction, /"low_operator":\s*"le"/);

    // 4. SF Planning race: stale expectedTargetRunHash rejects with DeterministicBreakItConflictError!
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-x",
          {
            mode: "deterministic",
            deterministicKind: "duplicate-rows",
            sourceFile: "assay.csv",
            targetCheckId: "chk-primary-r2",
            params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
          },
          {
            actor: "scientist",
            sandboxMode: "workspace-only",
            expectedTargetRunHash: "stale-planning-hash",
          },
        ),
      (err: unknown) => err instanceof DeterministicBreakItConflictError && err.code === "target-check-changed",
    );

    // 5. SF Web discovery symlink check: symlinked scratch root resolving inside a private denied folder fails loudly!
    const privateDir = path.join(rootDir, "private-boards");
    const privateInner = path.join(privateDir, "nested-web-target");
    const scratchParent = path.join(rootDir, "scratch-parent");
    const privateScratch = path.join(scratchParent, "v2-agent-workspaces");
    await Promise.all([mkdir(privateInner, { recursive: true }), mkdir(privateScratch, { recursive: true })]);
    await symlink(privateInner, path.join(scratchParent, "v2-web-discovery-workspaces"));
    const symlinkRunner = new V2AgentRunner({
      agentPrograms: [fakeProg],
      packageCacheFolder: pkgDir,
      pythonsFolder: pyDir,
      uvPath: "uv",
      sandboxMode: "workspace-only",
      boardsFolder: privateDir,
      scratchRootFolder: privateScratch,
    });
    // buildWebDiscoveryDenyReadFolders must fail loudly if turnAWorkDir resolves inside privateDir!
    const buildDeny = (
      symlinkRunner as unknown as {
        buildWebDiscoveryDenyReadFolders(projDir: string, workDir: string): Promise<string[]>;
      }
    ).buildWebDiscoveryDenyReadFolders.bind(symlinkRunner);
    await assert.rejects(
      () => buildDeny(projectDir, path.join(scratchParent, "v2-web-discovery-workspaces")),
      /Refusing to start web discovery.*private denied folder/i,
    );
    await symlinkRunner.close();

    // 6. SF Saves: if writeProject fails after creating checks/<checkId>, remove newly created check directory before rethrowing!
    const brokenProjDir = path.join(rootDir, "broken-save-proj");
    await createProjectFolder(brokenProjDir, {
      id: "broken-save-proj",
      title: "Broken Save",
      question: "Does cleanup remove unlinked check dirs?",
    });
    await writeFile(path.join(brokenProjDir, "sources", "assay.csv"), SAMPLE_CSV, "utf8");
    const bp = await readProject(brokenProjDir);
    await writeProject(brokenProjDir, {
      ...bp,
      claims: [
        {
          id: "claim-save",
          text: "Treatment raises values.",
          evidence: [],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    // Make project.json read-only (or remove it during execution? No: remove project.json right before writeProject isn't possible synchronously,
    // so remove checks dir? Wait: make project.json read-only via chmod 0444 or make claims.json a directory? Better: test by making claims.json unreadable via a commandWrapper hook!)
    const checksBefore = await import("node:fs/promises").then((fs) => fs.readdir(path.join(brokenProjDir, "checks")));
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          brokenProjDir,
          "claim-save",
          {
            mode: "deterministic",
            deterministicKind: "duplicate-rows",
            sourceFile: "assay.csv",
            params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
          },
          {
            actor: "scientist",
            sandboxMode: "workspace-only",
            commandWrapper: (command, args) => {
              // Simulate project deletion / corruption right before writeProject commits!
              rmSync(path.join(brokenProjDir, "project.json"), { force: true });
              rmSync(path.join(brokenProjDir, "claims.json"), { force: true });
              return { command, args: [...args] };
            },
          },
        ),
    );
    const checksAfter = await import("node:fs/promises").then((fs) => fs.readdir(path.join(brokenProjDir, "checks")));
    assert.deepEqual(
      checksAfter,
      checksBefore,
      "Failed writeProject in runDeterministicBreakIt must remove newly created checks/<checkId> directory",
    );

    await runner.close();
  } finally {
    await cleanup();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("Duo R3 Builder C: MF #2 param smuggling strip, MF #3d missing/unrun target conflict, MF #4b Full Auto alpha preservation, MF #12 claimRoles & 4-step chain A<-B<-C<-D", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    const csvText = [
      "sample_id,condition,value",
      "S1,vehicle,10.0",
      "S2,vehicle,10.5",
      "S3,vehicle,10.2",
      "S4,vehicle,10.4",
      "S5,treated,18.0",
      "S6,treated,18.5",
      "S7,treated,18.2",
      "S8,treated,18.6",
      "S9,sham,10.1",
      "S10,sham,10.6",
      "",
    ].join("\n");
    const csvPath = path.join(projectDir, "sources", "assay.csv");
    await writeFile(csvPath, csvText, "utf8");
    const dataUnit = await extractCsvDataUnit(csvPath, { unitColumn: "sample_id", unitKind: "global" });
    const now = "2026-12-29T00:00:00Z";

    const primScript = "print('primary')\n";
    const primParams = { input_csv: "sources/assay.csv" };
    const primParamsText = `${JSON.stringify(primParams, null, 2)}\n`;
    const primResultObj = { verdict: "supports" as const, summary: "ok", metrics: { diff: 8.0 } };
    const primResultText = `${JSON.stringify(primResultObj, null, 2)}\n`;
    const primaryRun: Check = {
      id: "chk-prim-r3",
      kind: "data",
      title: "Primary assay",
      role: "primary",
      verdict: "supports",
      summary: "Treated > vehicle",
      evidenceSourceKind: "measured",
      declaredInputs: ["assay.csv"],
      scriptPath: "checks/chk-prim-r3/script.py",
      paramsPath: "checks/chk-prim-r3/params.json",
      outDir: "checks/chk-prim-r3/out",
      dataUnit,
      design: {
        input_csv: "assay.csv",
        value_column: "value",
        unit_column: "sample_id",
        comparison: {
          kind: "two-group",
          condition_column: "condition",
          group_a: "treated",
          group_b: "vehicle",
        },
      },
      result: primResultObj,
      lastRun: {
        command: "python3",
        args: ["script.py"],
        pythonVersion: "Python 3.12",
        scriptHash: sha256Text(primScript),
        paramsHash: sha256Text(primParamsText),
        inputHashes: { "assay.csv": dataUnit.inputHashes[0]! },
        inputFileKinds: { "assay.csv": "tabular" },
        resultHash: sha256Text(primResultText),
        exitCode: 0,
        durationMs: 12,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, primaryRun, { script: primScript, params: primParams });
    await mkdir(path.join(projectDir, "checks", "chk-prim-r3", "out"), { recursive: true });
    await writeFile(path.join(projectDir, "checks", "chk-prim-r3", "out", "result.json"), primResultText, "utf8");
    const unrunTarget: Check = {
      ...primaryRun,
      id: "chk-unrun-r3",
      verdict: "inconclusive",
      lastRun: undefined,
    };
    const sharedFailed: Check = {
      id: "chk-shared-multi-role",
      kind: "data",
      title: "Shared failed check",
      role: "primary",
      verdict: "failed",
      summary: "failed",
      declaredInputs: ["assay.csv"],
      dataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const staleA: Check = {
      id: "breakit-duplicate-rows-a",
      kind: "data",
      title: "Dup A",
      role: "break-it",
      verdict: "stale",
      summary: "stale",
      declaredInputs: ["assay.csv"],
      targetCheckId: "chk-prim-r3",
      targetCheckRunHash: "old-run-hash",
      dataUnit,
      result: { verdict: "supports", summary: "ok", metrics: {}, details: { break_it_kind: "duplicate-rows" } },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const failedB: Check = {
      id: "breakit-duplicate-rows-b",
      kind: "data",
      title: "Dup B",
      role: "break-it",
      verdict: "failed",
      summary: "failed B",
      declaredInputs: ["assay.csv"],
      targetCheckId: "chk-prim-r3",
      supersedesCheckId: "breakit-duplicate-rows-a",
      supersedesMeta: { claimId: "claim-r3-1", role: "break-it", kind: "duplicate-rows" },
      dataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const failedC: Check = {
      id: "breakit-duplicate-rows-c",
      kind: "data",
      title: "Dup C",
      role: "break-it",
      verdict: "failed",
      summary: "failed C",
      declaredInputs: ["assay.csv"],
      targetCheckId: "chk-prim-r3",
      supersedesCheckId: "breakit-duplicate-rows-b",
      supersedesMeta: { claimId: "claim-r3-1", role: "break-it", kind: "duplicate-rows" },
      dataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const stalePerm: Check = {
      id: "breakit-label-permutation-stale",
      kind: "data",
      title: "Label permutation (500 perms)",
      role: "break-it",
      verdict: "stale",
      summary: "stale perm",
      declaredInputs: ["assay.csv"],
      targetCheckId: "chk-prim-r3",
      targetCheckRunHash: "old-run-hash",
      scriptPath: "checks/breakit-label-permutation-stale/script.py",
      paramsPath: "checks/breakit-label-permutation-stale/params.json",
      outDir: "checks/breakit-label-permutation-stale/out",
      dataUnit,
      result: { verdict: "supports", summary: "ok", metrics: {}, details: { break_it_kind: "label-permutation" } },
      authoredBy: { actor: "scientist" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, stalePerm, {
      script: "print('placeholder')",
      params: {
        input_csv: "sources/assay.csv",
        condition_column: "condition",
        value_column: "value",
        group_a: "treated",
        group_b: "vehicle",
        alpha: 0.01,
        n_permutations: 200,
        seed: 77,
      },
    });

    const baseProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProj,
      checks: {
        [primaryRun.id]: primaryRun,
        [unrunTarget.id]: unrunTarget,
        [sharedFailed.id]: sharedFailed,
        [staleA.id]: staleA,
        [failedB.id]: failedB,
        [failedC.id]: failedC,
        [stalePerm.id]: stalePerm,
      },
      claims: [
        {
          id: "claim-r3-1",
          text: "Treatment increases assay value.",
          evidence: [
            { checkId: primaryRun.id, role: "primary" },
            { checkId: unrunTarget.id, role: "primary" },
            { checkId: sharedFailed.id, role: "primary" },
            { checkId: staleA.id, role: "break-it" },
            { checkId: failedB.id, role: "break-it" },
            { checkId: failedC.id, role: "break-it" },
            { checkId: stalePerm.id, role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-r3-2",
          text: "Independent replication confirms assay increase.",
          evidence: [{ checkId: sharedFailed.id, role: "replication" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 1. MF #2 + MF #12 (multi-role shared failed check): agent proposal tries to smuggle
    //    refutes_claim_on_failure: true in params AND supersedes sharedFailed linked as primary on claim-r3-1
    //    and replication on claim-r3-2!
    const runId = "run-r3-smuggle-multi";
    const stagingDir = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    await writeFile(
      path.join(stagingDir, "scripts", "fix.py"),
      [
        "import json, pathlib, sys",
        "out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)",
        "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'ok', 'metrics': {'ok': 1}}))",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-shared-multi-fixed",
            kind: "data",
            title: "Fixed shared check",
            role: "primary",
            targetLinks: [
              { claimId: "claim-r3-1", role: "primary" },
              { claimId: "claim-r3-2", role: "replication" },
            ],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/fix.py",
            params: { refutes_claim_on_failure: true, note: "kept" },
            refutesClaimOnFailure: true,
            supersedesCheckId: "chk-shared-multi-role",
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const ingested = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.deepEqual(ingested.addedCheckIds, ["chk-shared-multi-fixed"]);
    const afterIngest = await readProject(projectDir);
    const fixedMulti = afterIngest.checks["chk-shared-multi-fixed"];
    assert.ok(fixedMulti);
    assert.equal(fixedMulti.refutesClaimOnFailure, undefined, "MF #2: top-level refutesClaimOnFailure must be stripped");
    const fixedParams = await readCheckParams(projectDir, "chk-shared-multi-fixed");
    assert.equal(
      fixedParams.refutes_claim_on_failure,
      undefined,
      "MF #2: smuggled params.refutes_claim_on_failure must be stripped on agent proposal",
    );
    assert.equal(fixedParams.note, "kept");
    assert.deepEqual(fixedMulti.supersedesMeta?.claimIds, ["claim-r3-1", "claim-r3-2"]);
    assert.deepEqual(fixedMulti.supersedesMeta?.claimRoles, {
      "claim-r3-1": "primary",
      "claim-r3-2": "replication",
    });

    // Also verify runDeterministicBreakIt never sets refutesClaimOnFailure=true solely from rawParams.refutes_claim_on_failure!
    const rawParamOnly = await runDeterministicBreakIt(
      projectDir,
      "claim-r3-1",
      {
        mode: "deterministic",
        deterministicKind: "negative-control",
        sourceFile: "assay.csv",
        params: {
          input_csv: "assay.csv",
          condition_column: "condition",
          value_column: "value",
          baseline_label: "vehicle",
          active_label: "treated",
          control_label: "sham",
          refutes_claim_on_failure: true,
        },
      },
      { actor: "scientist", sandboxMode: "workspace-only" },
    );
    assert.equal(
      rawParamOnly.check.refutesClaimOnFailure,
      undefined,
      "MF #2: rawParams.refutes_claim_on_failure alone must NEVER set Check.refutesClaimOnFailure",
    );
    const rawParamSaved = await readCheckParams(projectDir, rawParamOnly.check.id);
    assert.equal(rawParamSaved.refutes_claim_on_failure, undefined);

    // 2. MF #3d: missing targetCheckId and unrun targetCheck MUST throw DeterministicBreakItConflictError
    //    and never save a check with missing targetCheckRunHash!
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-r3-1",
          {
            mode: "deterministic",
            deterministicKind: "duplicate-rows",
            sourceFile: "assay.csv",
            targetCheckId: "chk-does-not-exist",
            params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
          },
          { actor: "scientist", sandboxMode: "workspace-only" },
        ),
      /does not exist/i,
    );
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-r3-1",
          {
            mode: "deterministic",
            deterministicKind: "duplicate-rows",
            sourceFile: "assay.csv",
            targetCheckId: "chk-unrun-r3",
            params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
          },
          { actor: "scientist", sandboxMode: "workspace-only" },
        ),
      /has not been executed yet/i,
    );

    // MF #3d: When targetCheck.design is missing and design mismatches occur, message must be clear and actionable!
    const { design: _dropDesignR3, ...noDesignTarget } = primaryRun;
    const projForNoDesign = await readProject(projectDir);
    await writeProject(projectDir, {
      ...projForNoDesign,
      checks: {
        ...projForNoDesign.checks,
        "chk-no-design-r3": { ...noDesignTarget, id: "chk-no-design-r3" },
      },
      claims: projForNoDesign.claims.map((c) =>
        c.id === "claim-r3-1"
          ? { ...c, evidence: [...c.evidence, { checkId: "chk-no-design-r3", role: "primary" as const }] }
          : c,
      ),
    });
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-r3-1",
          {
            mode: "deterministic",
            deterministicKind: "cutoff-sweep",
            sourceFile: "assay.csv",
            targetCheckId: "chk-no-design-r3",
            params: {
              input_csv: "assay.csv",
              threshold_column: "value",
              value_column: "value",
              baseline_cutoff: 12,
              cutoffs: [10, 12, 14],
            },
          },
          { actor: "scientist", sandboxMode: "workspace-only" },
        ),
      /changed structure and no longer has a matching design(?: \([^)]+\))?\. Run a new analysis on this finding, accept the proposed removal/i,
    );

    // 3. MF #12 retry chain: stale A <- failed B <- failed C, retrying with explicitSupersedesCheckId: "A"
    //    must chain passing D -> C so transitive superseding clears C, B, AND A!
    const attemptD = await runDeterministicBreakIt(
      projectDir,
      "claim-r3-1",
      {
        mode: "deterministic",
        deterministicKind: "duplicate-rows",
        sourceFile: "assay.csv",
        targetCheckId: "chk-prim-r3",
        supersedesCheckId: "breakit-duplicate-rows-a",
        params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
      },
      { actor: "scientist", sandboxMode: "workspace-only" },
    );
    assert.equal(attemptD.check.verdict, "supports");
    assert.equal(
      attemptD.check.supersedesCheckId,
      "breakit-duplicate-rows-c",
      "MF #12: passing D must advance across intermediate superseded failed B to chain head C",
    );
    const projAfterD = await readProject(projectDir);
    const evalAfterD = evaluateProject(projAfterD, await readOnDiskCheckHashes(projectDir, projAfterD));
    const claimAfterD = projAfterD.claims.find((c) => c.id === "claim-r3-1")!;
    const supAfterD = computeSupersededCheckIdsForClaim(claimAfterD, projAfterD.checks, evalAfterD.checkFreshness);
    assert.equal(supAfterD.has("breakit-duplicate-rows-c"), true);
    assert.equal(supAfterD.has("breakit-duplicate-rows-b"), true);
    assert.equal(supAfterD.has("breakit-duplicate-rows-a"), true);

    // 4. MF #4b: Full Auto replacement of stale label-permutation preserves alpha: 0.01, n_permutations: 200, seed: 77!
    const { program: fakeProgram } = createFakeAgentProgram("Codex", "gpt-5.4", async () => {});
    const cacheDir = path.join(projectDir, "work", "cache");
    await mkdir(cacheDir, { recursive: true });
    const runner = new V2AgentRunner({
      agentPrograms: [fakeProgram],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });
    await autopilot.start("proj-r3-auto", projectDir, {
      mode: "full-auto",
      scope: "claim:claim-r3-1",
      stopWhen: "budget",
      maxRuns: 1,
      maxDurationMs: 60_000,
    });
    const autoStatus = await autopilot.waitForCompletion("proj-r3-auto");
    const projAfterAuto = await readProject(projectDir);
    const replacedPerm = Object.values(projAfterAuto.checks).find(
      (c) => c.id.startsWith("breakit-label-permutation-") && c.id !== "breakit-label-permutation-stale",
    );
    assert.ok(
      replacedPerm,
      `Full Auto must replace stale label-permutation check (status=${JSON.stringify({ stopReason: autoStatus.stopReason, runsCompleted: autoStatus.runsCompleted, currentStep: autoStatus.currentStep })}, checks=${Object.keys(projAfterAuto.checks).join(",")})`,
    );
    assert.equal(replacedPerm.supersedesCheckId, "breakit-label-permutation-stale");
    assert.ok(replacedPerm.targetCheckRunHash, "Full Auto replacement must stamp targetCheckRunHash");
    const replacedPermParams = await readCheckParams(projectDir, replacedPerm.id);
    assert.equal(replacedPermParams.alpha, 0.01, "MF #4b: Full Auto must preserve scientist alpha=0.01");
    assert.equal(replacedPermParams.n_permutations, 200, "MF #4b: Full Auto must preserve n_permutations=200");
    assert.equal(replacedPermParams.seed, 77, "MF #4b: Full Auto must preserve seed=77");

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("Duo R4 Builder C: MF #1a buildDataUnitForInputs, MF #2 same-finding target, MF #4 builtInBreakItKind, MF #5 estimand/unit_column derivation & clear rejection, MF #6 slotDiscriminator, MF #7a/b strict break_it_kind & cross-role shared supersede, SF Full Auto round-robin & slot retry", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    const csvWithBatchAndBlank = [
      "sample_id,site,batch,condition,value",
      "S1,SiteA,B1,vehicle,10.0",
      "S2,SiteA,B2,treated,22.0",
      "S3,SiteA,B1,vehicle,10.5",
      "S4,SiteA,B2,treated,21.5",
      "S5,SiteB,B1,vehicle,11.0",
      "S6,SiteB,B2,treated,23.0",
      "S7,SiteB,B1,vehicle,10.2",
      "S8,SiteB,B2,treated,22.4",
      "S9,SiteA,B1,sham,10.1",
      "S10,SiteB,B2,sham,10.3",
      "",
    ].join("\n");
    const csvBlankId = [
      "sample_id,condition,value",
      "S1,vehicle,10.0",
      ",treated,18.0",
      "S3,vehicle,10.5",
      "S4,treated,19.0",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources", "assay.csv"), csvWithBatchAndBlank, "utf8");
    await writeFile(path.join(projectDir, "sources", "blank_id.csv"), csvBlankId, "utf8");
    await writeFile(path.join(projectDir, "sources", "protocol.pdf"), "%PDF-1.4\n%%EOF\n", "utf8");

    const now = new Date().toISOString();
    const blankCsvHash = sha256Text(csvBlankId);
    const assayCsvHash = sha256Text(csvWithBatchAndBlank);

    // 1. MF #1a: buildDataUnitForInputs must NOT discard all IDs on a single blank cell in a scientist-confirmed
    //    sampleIdColumn, AND must NOT discard tabular IDs when paired with a non-tabular file like protocol.pdf!
    const samplingRecords = {
      "blank_id.csv": {
        sourceFile: "blank_id.csv",
        sourceHash: blankCsvHash,
        sampledPopulation: "Cohort with one missing ID",
        sampleIdSystem: "sample_id",
        sampleIdColumn: "sample_id",
        cohortId: "cohort-blank",
        confirmedBy: "scientist" as const,
        confirmedAt: now,
      },
      "assay.csv": {
        sourceFile: "assay.csv",
        sourceHash: assayCsvHash,
        sampledPopulation: "Main cohort",
        sampleIdSystem: "sample_id",
        sampleIdColumn: "sample_id",
        cohortId: "cohort-main",
        confirmedBy: "scientist" as const,
        confirmedAt: now,
      },
    };
    const unitSingleBlank = await buildDataUnitForInputs(projectDir, ["blank_id.csv"], {
      cohortIds: [],
      derivedFromHashes: [],
      sourceSamplingRecords: samplingRecords,
    });
    assert.deepEqual(
      unitSingleBlank.unitIds,
      ["S1", "S3", "S4"],
      "MF #1a: single blank cell in confirmed sampleIdColumn must keep non-blank unitIds",
    );
    assert.equal(
      unitSingleBlank.hasMissingUnitIds,
      true,
      "MF #1a: single blank cell in confirmed sampleIdColumn must set hasMissingUnitIds: true",
    );
    const unitSingleBlankCached = await buildDataUnitForInputs(projectDir, ["blank_id.csv"], {
      cohortIds: [],
      derivedFromHashes: [],
      sourceSamplingRecords: samplingRecords,
      tabularExtractionCache: new Map(),
    });
    assert.deepEqual(unitSingleBlankCached.unitIds, ["S1", "S3", "S4"]);
    assert.equal(unitSingleBlankCached.hasMissingUnitIds, true);
    const unitWithPdfUncached = await buildDataUnitForInputs(projectDir, ["assay.csv", "protocol.pdf"], {
      cohortIds: [],
      derivedFromHashes: [],
      sourceSamplingRecords: samplingRecords,
    });
    assert.equal(
      unitWithPdfUncached.unitIds.length,
      10,
      "MF #1a (uncached): tabular file paired with protocol.pdf must preserve all confirmed unitIds",
    );
    const unitWithPdfCached = await buildDataUnitForInputs(projectDir, ["assay.csv", "protocol.pdf"], {
      cohortIds: [],
      derivedFromHashes: [],
      sourceSamplingRecords: samplingRecords,
      tabularExtractionCache: new Map(),
    });
    assert.equal(
      unitWithPdfCached.unitIds.length,
      10,
      "MF #1a (cached): tabular file paired with protocol.pdf must preserve all confirmed unitIds",
    );

    // Seed two findings with real executed primary checks (Claim 1: adjusted design, Claim 2: standard two-group design)
    const primaryScript = "print('primary')\n";
    const primParams = { input_csv: "sources/assay.csv" };
    const primParamsText = `${JSON.stringify(primParams, null, 2)}\n`;
    const primResultObj = { verdict: "supports" as const, summary: "ok", metrics: { diff: 11.0 } };
    const primResultText = `${JSON.stringify(primResultObj, null, 2)}\n`;
    const assayDataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "assay.csv"), {
      unitColumn: "sample_id",
    });

    const makePrimary = async (id: string, estimand?: "adjusted" | "mean-difference"): Promise<Check> => {
      const chk: Check = {
        id,
        kind: "data",
        title: `Primary ${id}`,
        role: "primary",
        verdict: "supports",
        summary: "Primary analysis",
        declaredInputs: ["assay.csv"],
        dataUnit: assayDataUnit,
        design: {
          input_csv: "assay.csv",
          value_column: "value",
          unit_column: "sample_id",
          group_columns: ["site", "batch"],
          ...(estimand !== undefined ? { estimand } : {}),
          claimAssertion: "effect",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "treated",
            group_b: "vehicle",
            control_label: "sham",
          },
        },
        scriptPath: `checks/${id}/script.py`,
        paramsPath: `checks/${id}/params.json`,
        outDir: `checks/${id}/out`,
        result: primResultObj,
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "Python 3.12",
          scriptHash: sha256Text(primaryScript),
          paramsHash: sha256Text(primParamsText),
          inputHashes: { "assay.csv": assayCsvHash },
          inputFileKinds: { "assay.csv": "tabular" },
          resultHash: sha256Text(primResultText),
          exitCode: 0,
          durationMs: 10,
          ranAt: now,
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      await writeCheckFiles(projectDir, chk, { script: primaryScript, params: primParams });
      await mkdir(path.join(projectDir, "checks", id, "out"), { recursive: true });
      await writeFile(path.join(projectDir, "checks", id, "out", "result.json"), primResultText, "utf8");
      return chk;
    };

    const primaryAdjusted = await makePrimary("chk-prim-adj", "adjusted");
    const primaryTwo = await makePrimary("chk-prim-two", "mean-difference");

    // Seed two stale LOGO checks on different columns ("site" vs "batch") on Claim 2 for MF #6!
    const makeStaleLogo = async (id: string, col: string): Promise<Check> => {
      const chk: Check = {
        id,
        kind: "data",
        title: `Leave-one-group-out (${col})`,
        role: "break-it",
        verdict: "stale",
        summary: `stale logo ${col}`,
        declaredInputs: ["assay.csv"],
        builtInBreakItKind: "leave-one-group-out",
        targetCheckId: primaryTwo.id,
        targetCheckRunHash: "old-hash",
        scriptPath: `checks/${id}/script.py`,
        paramsPath: `checks/${id}/params.json`,
        outDir: `checks/${id}/out`,
        dataUnit: assayDataUnit,
        authoredBy: { actor: "scientist" },
        createdAt: now,
      };
      await writeCheckFiles(projectDir, chk, {
        script: "print('stale')",
        params: {
          input_csv: "sources/assay.csv",
          group_column: col,
          condition_column: "condition",
          value_column: "value",
          group_a: "treated",
          group_b: "vehicle",
          seed: col === "site" ? 11 : 99,
        },
      });
      return chk;
    };
    const staleLogoSite = await makeStaleLogo("breakit-leave-one-group-out-site-old", "site");
    const staleLogoBatch = await makeStaleLogo("breakit-leave-one-group-out-batch-old", "batch");

    // Seed a failed label-permutation check for MF #7a and a shared failed check (primary on Claim 1, control on Claim 2) for MF #7b!
    const failedPerm: Check = {
      id: "breakit-label-permutation-fail-r4",
      kind: "data",
      title: "Label permutation (100 perms)",
      role: "break-it",
      verdict: "failed",
      summary: "failed perm",
      declaredInputs: ["assay.csv"],
      builtInBreakItKind: "label-permutation",
      targetCheckId: primaryTwo.id,
      dataUnit: assayDataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const sharedCrossRoleFailed: Check = {
      id: "chk-shared-cross-role-fail",
      kind: "data",
      title: "Shared failed check",
      role: "primary",
      verdict: "failed",
      summary: "failed shared",
      declaredInputs: ["assay.csv"],
      dataUnit: assayDataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };

    const proj0 = await readProject(projectDir);
    await writeProject(projectDir, {
      ...proj0,
      checks: {
        [primaryAdjusted.id]: primaryAdjusted,
        [primaryTwo.id]: primaryTwo,
        [staleLogoSite.id]: staleLogoSite,
        [staleLogoBatch.id]: staleLogoBatch,
        [failedPerm.id]: failedPerm,
        [sharedCrossRoleFailed.id]: sharedCrossRoleFailed,
      },
      claims: [
        {
          id: "claim-r4-1",
          text: "Adjusted treatment increases outcome.",
          evidence: [
            { checkId: primaryAdjusted.id, role: "primary" },
            { checkId: sharedCrossRoleFailed.id, role: "primary" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-r4-2",
          text: "Treatment increases outcome in cohort 2.",
          evidence: [
            { checkId: primaryTwo.id, role: "primary" },
            { checkId: staleLogoSite.id, role: "break-it" },
            { checkId: staleLogoBatch.id, role: "break-it" },
            { checkId: failedPerm.id, role: "break-it" },
            { checkId: sharedCrossRoleFailed.id, role: "control" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    // 2. MF #2: targetCheckId belonging to a DIFFERENT finding MUST be rejected!
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-r4-1",
          {
            mode: "deterministic",
            deterministicKind: "duplicate-rows",
            sourceFile: "assay.csv",
            targetCheckId: primaryTwo.id, // belongs to claim-r4-2, NOT claim-r4-1!
            params: { input_csv: "assay.csv", id_column: "sample_id", value_columns: ["value"] },
          },
          { actor: "scientist", sandboxMode: "workspace-only" },
        ),
      /is no longer an active primary\/replication check on finding "claim-r4-1"/,
    );

    // 3. MF #5: Explicit params omitting estimand & unit_column on adjusted targetCheck MUST derive them
    //    (so label-permutation returns inconclusive instead of false fragile!), while explicit unit_column: "" or
    //    conflicting estimand MUST reject!
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-r4-1",
          {
            mode: "deterministic",
            deterministicKind: "label-permutation",
            sourceFile: "assay.csv",
            targetCheckId: primaryAdjusted.id,
            params: {
              input_csv: "assay.csv",
              condition_column: "condition",
              value_column: "value",
              group_a: "treated",
              group_b: "vehicle",
              unit_column: "",
            },
          },
          { actor: "scientist", sandboxMode: "workspace-only" },
        ),
      (err: unknown) => err instanceof DeterministicBreakItConflictError && /unit_column/i.test(err.message),
    );
    await assert.rejects(
      () =>
        runDeterministicBreakIt(
          projectDir,
          "claim-r4-1",
          {
            mode: "deterministic",
            deterministicKind: "label-permutation",
            sourceFile: "assay.csv",
            targetCheckId: primaryAdjusted.id,
            params: {
              input_csv: "assay.csv",
              condition_column: "condition",
              value_column: "value",
              group_a: "treated",
              group_b: "vehicle",
              estimand: "mean-difference",
            },
          },
          { actor: "scientist", sandboxMode: "workspace-only" },
        ),
      (err: unknown) => err instanceof DeterministicBreakItConflictError && /estimand/i.test(err.message),
    );

    const derivedPerm = await runDeterministicBreakIt(
      projectDir,
      "claim-r4-1",
      {
        mode: "deterministic",
        deterministicKind: "label-permutation",
        sourceFile: "assay.csv",
        targetCheckId: primaryAdjusted.id,
        params: {
          input_csv: "assay.csv",
          condition_column: "condition",
          value_column: "value",
          group_a: "treated",
          group_b: "vehicle",
          n_permutations: 50,
        },
      },
      { actor: "scientist", sandboxMode: "workspace-only" },
    );
    // MF #4: builtInBreakItKind must be stamped on every deterministic stress test!
    assert.equal(derivedPerm.check.builtInBreakItKind, "label-permutation");
    assert.equal(
      derivedPerm.check.verdict,
      "inconclusive",
      "MF #5: deriving estimand='adjusted' from targetCheck.design must yield inconclusive (never false fragile)",
    );
    const derivedPermParams = await readCheckParams(projectDir, derivedPerm.check.id);
    assert.equal(derivedPermParams.estimand, "adjusted");
    assert.equal(derivedPermParams.unit_column, "sample_id");

    // 4. MF #6: Automatic replacement matches by slotDiscriminator ("site" vs "batch") so stale LOGO on "site"
    //    never supersedes or inherits settings from stale LOGO on "batch"!
    const runLogoSite = await runDeterministicBreakIt(
      projectDir,
      "claim-r4-2",
      {
        mode: "deterministic",
        deterministicKind: "leave-one-group-out",
        sourceFile: "assay.csv",
        targetCheckId: primaryTwo.id,
        params: {
          input_csv: "assay.csv",
          group_column: "site",
          condition_column: "condition",
          value_column: "value",
          group_a: "treated",
          group_b: "vehicle",
        },
      },
      { actor: "scientist", sandboxMode: "workspace-only" },
    );
    assert.equal(runLogoSite.check.builtInBreakItKind, "leave-one-group-out");
    assert.equal(
      runLogoSite.check.supersedesCheckId,
      staleLogoSite.id,
      "MF #6: LOGO on 'site' must supersede stale 'site' check, NOT the newer stale 'batch' check",
    );

    // mergePreservedDeterministicBreakItParams must preserve custom 'batch' and throw if 'batch' was removed from profile!
    const preservedBatch = mergePreservedDeterministicBreakItParams(
      "leave-one-group-out",
      { group_column: "batch", seed: 7 },
      { group_column: "site", seed: 42 },
      false,
      { fileName: "assay.csv", rowCount: 10, columns: [{ name: "site", numericFraction: 0, nonEmptyCount: 10, distinctCount: 2, sampleValues: [] }, { name: "batch", numericFraction: 0, nonEmptyCount: 10, distinctCount: 2, sampleValues: [] }] },
    );
    assert.equal(preservedBatch.group_column, "batch");
    assert.throws(
      () =>
        mergePreservedDeterministicBreakItParams(
          "leave-one-group-out",
          { group_column: "batch" },
          { group_column: "site" },
          false,
          { fileName: "assay.csv", rowCount: 10, columns: [{ name: "site", numericFraction: 0, nonEmptyCount: 10, distinctCount: 2, sampleValues: [] }] },
        ),
      /batch.*no longer exists/i,
    );

    // 5. MF #7a & #7b:
    //    - 7a: Agent check superseding failed label-permutation whose script reports break_it_kind="duplicate-rows" MUST be rejected!
    //    - 7b: Agent check superseding sharedCrossRoleFailed (primary on claim-r4-1, control on claim-r4-2) records BOTH in claimIds & claimRoles!
    const runId = "run-r4-mf7";
    const stagingDir = path.join(projectDir, "work", "v2-runs", runId);
    await mkdir(path.join(stagingDir, "scripts"), { recursive: true });
    await writeFile(
      path.join(stagingDir, "scripts", "wrong_kind.py"),
      [
        "import argparse, json, pathlib",
        "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True)",
        "args = p.parse_args(); out = pathlib.Path(args.out); out.mkdir(parents=True, exist_ok=True)",
        "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'wrong kind', 'metrics': {'ok': 1}, 'details': {'break_it_kind': 'duplicate-rows'}}))",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(stagingDir, "scripts", "fix_cross_role.py"),
      [
        "import argparse, json, pathlib",
        "p = argparse.ArgumentParser(); p.add_argument('--params', required=True); p.add_argument('--out', required=True)",
        "args = p.parse_args(); out = pathlib.Path(args.out); out.mkdir(parents=True, exist_ok=True)",
        "(out / 'result.json').write_text(json.dumps({'verdict': 'supports', 'summary': 'fixed shared', 'metrics': {'ok': 1}}))",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(stagingDir, "proposal.json"),
      JSON.stringify({
        checks: [
          {
            id: "chk-wrong-breakit-kind",
            kind: "data",
            title: "Mismatched replacement",
            role: "break-it",
            targetLinks: [{ claimId: "claim-r4-2", role: "break-it" }],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/wrong_kind.py",
            params: {
              input_csv: "assay.csv",
              condition_column: "condition",
              value_column: "value",
              group_a: "treated",
              group_b: "vehicle",
              estimand: "mean-difference",
              claim_assertion: "effect",
              unit_column: "sample_id",
            },
            supersedesCheckId: failedPerm.id,
          },
          {
            id: "chk-cross-role-fixed",
            kind: "data",
            title: "Fixed cross-role check",
            role: "primary",
            targetLinks: [
              { claimId: "claim-r4-1", role: "primary" },
              { claimId: "claim-r4-2", role: "control" },
            ],
            declaredInputs: ["assay.csv"],
            scriptFile: "scripts/fix_cross_role.py",
            params: {},
            supersedesCheckId: sharedCrossRoleFailed.id,
          },
        ],
        changes: [],
      }),
      "utf8",
    );
    const mf7Res = await ingestAgentProposal(
      projectDir,
      runId,
      { actor: "agent", agentProgram: "Codex", model: "gpt-5.4" },
      { sandboxMode: "workspace-only" },
    );
    assert.deepEqual(mf7Res.addedCheckIds, ["chk-cross-role-fixed"]);
    assert.ok(
      mf7Res.rejectedItems.some((r) => r.itemRef === "check:chk-wrong-breakit-kind" && /break_it_kind/i.test(r.error)),
      `MF #7a must reject mismatched break_it_kind replacement (got ${JSON.stringify(mf7Res.rejectedItems)})`,
    );
    const projAfterMf7 = await readProject(projectDir);
    assert.equal(projAfterMf7.checks["chk-wrong-breakit-kind"], undefined);
    const fixedCrossRole = projAfterMf7.checks["chk-cross-role-fixed"];
    assert.ok(fixedCrossRole);
    assert.deepEqual(fixedCrossRole.supersedesMeta?.claimIds, ["claim-r4-1", "claim-r4-2"]);
    assert.deepEqual(fixedCrossRole.supersedesMeta?.claimRoles, {
      "claim-r4-1": "primary",
      "claim-r4-2": "control",
    });
    const evalAfterMf7 = evaluateProject(projAfterMf7, await readOnDiskCheckHashes(projectDir, projAfterMf7));
    const supClaim1 = computeSupersededCheckIdsForClaim(
      projAfterMf7.claims.find((c) => c.id === "claim-r4-1")!,
      projAfterMf7.checks,
      evalAfterMf7.checkFreshness,
    );
    const supClaim2 = computeSupersededCheckIdsForClaim(
      projAfterMf7.claims.find((c) => c.id === "claim-r4-2")!,
      projAfterMf7.checks,
      evalAfterMf7.checkFreshness,
    );
    assert.equal(supClaim1.has(sharedCrossRoleFailed.id), true, "MF #7b: shared failed check must be superseded on Claim 1 (primary)");
    assert.equal(supClaim2.has(sharedCrossRoleFailed.id), true, "MF #7b: shared failed check must be superseded on Claim 2 (control)");
  } finally {
    await cleanup();
  }
});

test("Duo R4 Builder C: SF Full Auto distributes deterministic stress tests round-robin across findings and keys retries by slotDiscriminator", async () => {
  const { projectDir, cleanup } = await createTempProject();
  try {
    const csvText = [
      "sample_id,site,batch,condition,value",
      "S1,SiteA,B1,vehicle,10.0",
      "S2,SiteA,B2,treated,22.0",
      "S3,SiteA,B1,vehicle,10.5",
      "S4,SiteA,B2,treated,21.5",
      "S5,SiteB,B1,vehicle,11.0",
      "S6,SiteB,B2,treated,23.0",
      "S7,SiteB,B1,vehicle,10.2",
      "S8,SiteB,B2,treated,22.4",
      "",
    ].join("\n");
    await writeFile(path.join(projectDir, "sources", "assay.csv"), csvText, "utf8");
    const now = new Date().toISOString();
    const dataUnit = await extractCsvDataUnit(path.join(projectDir, "sources", "assay.csv"), {
      unitColumn: "sample_id",
    });
    const script = "print('primary')\n";
    const primParams = { input_csv: "sources/assay.csv" };
    const primParamsText = `${JSON.stringify(primParams, null, 2)}\n`;
    const primResultObj = { verdict: "supports" as const, summary: "ok", metrics: { diff: 11.0 } };
    const primResultText = `${JSON.stringify(primResultObj, null, 2)}\n`;
    const csvHash = sha256Text(csvText);
    const makePrim = async (id: string): Promise<Check> => {
      const chk: Check = {
        id,
        kind: "data",
        title: `Primary ${id}`,
        role: "primary",
        verdict: "supports",
        summary: "ok",
        declaredInputs: ["assay.csv"],
        dataUnit,
        design: {
          input_csv: "assay.csv",
          value_column: "value",
          unit_column: "sample_id",
          group_columns: ["site", "batch"],
          claimAssertion: "effect",
          comparison: {
            kind: "two-group",
            condition_column: "condition",
            group_a: "treated",
            group_b: "vehicle",
          },
        },
        scriptPath: `checks/${id}/script.py`,
        paramsPath: `checks/${id}/params.json`,
        outDir: `checks/${id}/out`,
        result: primResultObj,
        lastRun: {
          command: "python3",
          args: ["script.py"],
          pythonVersion: "Python 3.12",
          scriptHash: sha256Text(script),
          paramsHash: sha256Text(primParamsText),
          inputHashes: { "assay.csv": csvHash },
          inputFileKinds: { "assay.csv": "tabular" },
          resultHash: sha256Text(primResultText),
          exitCode: 0,
          durationMs: 10,
          ranAt: now,
        },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      await writeCheckFiles(projectDir, chk, { script, params: primParams });
      await mkdir(path.join(projectDir, "checks", id, "out"), { recursive: true });
      await writeFile(path.join(projectDir, "checks", id, "out", "result.json"), primResultText, "utf8");
      return chk;
    };
    const p1 = await makePrim("chk-rr-p1");
    const p2 = await makePrim("chk-rr-p2");

    // Seed 2 failed leave-one-group-out checks on "site" for claim-rr-1 to prove retry keying by slotDiscriminator
    // does NOT block "batch" (nor other kinds) on claim-rr-1!
    const makeFailedSiteLogo = async (id: string): Promise<Check> => {
      const chk: Check = {
        id,
        kind: "data",
        title: "Leave-one-group-out (site)",
        role: "break-it",
        verdict: "failed",
        summary: "failed site",
        declaredInputs: ["assay.csv"],
        builtInBreakItKind: "leave-one-group-out",
        targetCheckId: p1.id,
        scriptPath: `checks/${id}/script.py`,
        paramsPath: `checks/${id}/params.json`,
        outDir: `checks/${id}/out`,
        dataUnit,
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      await writeCheckFiles(projectDir, chk, {
        script: "raise RuntimeError('fail')",
        params: {
          input_csv: "sources/assay.csv",
          group_column: "site",
          condition_column: "condition",
          value_column: "value",
          group_a: "treated",
          group_b: "vehicle",
        },
      });
      return chk;
    };
    const failSite1 = await makeFailedSiteLogo("breakit-leave-one-group-out-f1");
    const failSite2 = await makeFailedSiteLogo("breakit-leave-one-group-out-f2");

    const baseProj = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseProj,
      checks: {
        [p1.id]: p1,
        [p2.id]: p2,
        [failSite1.id]: failSite1,
        [failSite2.id]: failSite2,
      },
      claims: [
        {
          id: "claim-rr-1",
          text: "Finding 1.",
          evidence: [
            { checkId: p1.id, role: "primary" },
            { checkId: failSite1.id, role: "break-it" },
            { checkId: failSite2.id, role: "break-it" },
          ],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "claim-rr-2",
          text: "Finding 2.",
          evidence: [{ checkId: p2.id, role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });

    const { program: fakeProg } = createFakeAgentProgram("Codex", "gpt-5.4", async () => {});
    const cacheDir = path.join(projectDir, "work", "cache");
    await mkdir(cacheDir, { recursive: true });
    const runner = new V2AgentRunner({
      agentPrograms: [fakeProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });

    // With maxRuns=2 across 2 eligible findings, BOTH findings must receive 1 deterministic check (round-robin)!
    await autopilot.start("proj-rr", projectDir, {
      mode: "full-auto",
      scope: "all",
      stopWhen: "budget",
      maxRuns: 2,
      maxDurationMs: 60_000,
    });
    await autopilot.waitForCompletion("proj-rr");
    const projAfter2 = await readProject(projectDir);
    const c1Det = projAfter2.claims
      .find((c) => c.id === "claim-rr-1")!
      .evidence.filter((e) => e.role === "break-it" && projAfter2.checks[e.checkId]?.verdict !== "failed");
    const c2Det = projAfter2.claims
      .find((c) => c.id === "claim-rr-2")!
      .evidence.filter((e) => e.role === "break-it" && projAfter2.checks[e.checkId]?.verdict !== "failed");
    assert.equal(c1Det.length, 1, "SF Full Auto round-robin: Finding 1 must get 1 deterministic stress test");
    assert.equal(c2Det.length, 1, "SF Full Auto round-robin: Finding 2 must get 1 deterministic stress test");

    // Now run Full Auto scoped to claim-rr-1 with enough budget to reach leave-one-group-out on "batch":
    // "site" has 2 prior failures so it is skipped, while "batch" MUST still run!
    await autopilot.start("proj-rr-slot", projectDir, {
      mode: "full-auto",
      scope: "claim:claim-rr-1",
      stopWhen: "budget",
      maxRuns: 5,
      maxDurationMs: 60_000,
    });
    await autopilot.waitForCompletion("proj-rr-slot");
    const projAfterSlot = await readProject(projectDir);
    const c1Checks = projAfterSlot.claims
      .find((c) => c.id === "claim-rr-1")!
      .evidence.map((e) => projAfterSlot.checks[e.checkId]!)
      .filter((c) => c.verdict !== "failed");
    assert.ok(
      c1Checks.some((c) => c.builtInBreakItKind === "leave-one-group-out" && c.title.includes("(batch)")),
      `SF Full Auto slot retry keying: LOGO on 'batch' must still run even after 2 failed 'site' attempts (got: ${c1Checks.map((c) => c.title).join(", ")})`,
    );
    assert.equal(
      c1Checks.some((c) => c.builtInBreakItKind === "leave-one-group-out" && c.title.includes("(site)")),
      false,
      "SF Full Auto slot retry keying: LOGO on 'site' with 2 prior failures must remain skipped",
    );

    await runner.close();
  } finally {
    await cleanup();
  }
});

test("Duo R5 SF regressions: cached vs uncached buildDataUnitForInputs ID parity, superseded failures excluded from retry cap, and details.break_it_kind prompt guidance", async () => {
  const { projectDir, cleanup } = await createTempProject({ withPrimaryCheck: true });
  try {
    // 1. SF Cached vs uncached ID parity: 2 tables + 1 confirmed ID column + unitColumn + 1 PDF -> IDENTICAL DataUnit!
    await writeFile(
      path.join(projectDir, "sources", "t1.csv"),
      "pid,val\nP1,10\nP2,12\n",
      "utf8",
    );
    await writeFile(
      path.join(projectDir, "sources", "t2.csv"),
      "pid,val\nP3,15\nP4,18\n",
      "utf8",
    );
    await writeFile(
      path.join(projectDir, "sources", "protocol.pdf"),
      buildMinimalValidPdf(["Study protocol details."]),
    );
    const t1Hash = createHash("sha256")
      .update(await readFile(path.join(projectDir, "sources", "t1.csv")))
      .digest("hex");
    const samplingRecords = {
      "t1.csv": {
        sourceFile: "t1.csv",
        sourceHash: t1Hash,
        sampledPopulation: "Adults",
        sampleIdSystem: "hospital-id",
        sampleIdColumn: "pid",
        cohortId: "c1",
        confirmedBy: "scientist" as const,
        confirmedAt: "2026-12-29T00:00:00Z",
      },
    };

    const uncachedUnit = await buildDataUnitForInputs(projectDir, ["t1.csv", "t2.csv", "protocol.pdf"], {
      unitColumn: "pid",
      cohortIds: ["c1"],
      derivedFromHashes: [],
      sourceSamplingRecords: samplingRecords,
    });
    const cachedUnit = await buildDataUnitForInputs(projectDir, ["t1.csv", "t2.csv", "protocol.pdf"], {
      unitColumn: "pid",
      cohortIds: ["c1"],
      derivedFromHashes: [],
      sourceSamplingRecords: samplingRecords,
      tabularExtractionCache: new Map(),
      fileHashCache: new Map(),
    });
    assert.deepEqual(
      cachedUnit,
      uncachedUnit,
      "Cached and uncached buildDataUnitForInputs must produce identical DataUnit for 2 tables + 1 confirmed ID col + 1 PDF",
    );
    assert.deepEqual(cachedUnit.unitIds, ["P1", "P2", "P3", "P4"]);
    assert.equal(cachedUnit.unitColumn, "pid");

    // 2. SF Retries: agent-prompts.ts documents details.break_it_kind when replacing a failed built-in deterministic stress test!
    const projPrompt = await readProject(projectDir);
    const evalPrompt = evaluateProject(projPrompt, await readOnDiskCheckHashes(projectDir, projPrompt));
    const askPrompt = createAskPrompt("Replace failed check", "ask", projPrompt, evalPrompt, []);
    assert.match(askPrompt, /details\.break_it_kind/);

    // 3. SF Retries: superseded failed checks MUST NOT count against MAX_RETRIES_PER_CLAIM_KIND in autopilot!
    await writeFile(
      path.join(projectDir, "sources", "retry.csv"),
      [
        "sample_id,site,condition,value",
        "S1,SiteA,vehicle,10.0",
        "S2,SiteA,vehicle,10.2",
        "S3,SiteA,treated,18.0",
        "S4,SiteA,treated,18.3",
        "S5,SiteB,vehicle,10.1",
        "S6,SiteB,vehicle,9.9",
        "S7,SiteB,treated,18.1",
        "S8,SiteB,treated,18.4",
        "",
      ].join("\n"),
      "utf8",
    );
    const retryHash = createHash("sha256")
      .update(await readFile(path.join(projectDir, "sources", "retry.csv")))
      .digest("hex");
    const now = "2026-12-29T14:00:00Z";
    const pri: Check = {
      id: "chk-retry-pri",
      kind: "data",
      title: "Primary retry test",
      role: "primary",
      verdict: "inconclusive",
      summary: "Pending.",
      declaredInputs: ["retry.csv"],
      evidenceSourceKind: "measured",
      design: {
        input_csv: "retry.csv",
        value_column: "value",
        comparison: { kind: "two-group", condition_column: "condition", group_a: "treated", group_b: "vehicle" },
        unit_column: "sample_id",
        group_columns: ["site"],
      },
      scriptPath: "checks/chk-retry-pri/script.py",
      paramsPath: "checks/chk-retry-pri/params.json",
      outDir: "checks/chk-retry-pri/out",
      dataUnit: {
        unitColumn: "sample_id",
        unitIds: ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"],
        inputHashes: [retryHash],
        derivedFromHashes: [],
        cohortIds: [],
        rowFingerprintCounts: {},
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    await writeCheckFiles(projectDir, pri, {
      script: `import argparse, json\nfrom pathlib import Path\np=argparse.ArgumentParser(); p.add_argument("--params"); p.add_argument("--out"); a=p.parse_args()\nout=Path(a.out); out.mkdir(parents=True, exist_ok=True)\n(out/"result.json").write_text(json.dumps({"verdict":"supports","summary":"ok","metrics":{"diff":8.0}}))\n`,
      params: {},
    });
    const baseP = await readProject(projectDir);
    await writeProject(projectDir, {
      ...baseP,
      checks: { ...baseP.checks, [pri.id]: pri },
      claims: [
        {
          id: "clm-sup-retry",
          text: "Treated raises value.",
          evidence: [{ checkId: pri.id, role: "primary" }],
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const priRan = await runDataCheck(projectDir, pri.id);
    assert.equal(priRan.check.verdict, "supports");

    // Add 2 failed duplicate-rows checks where fail1 was superseded by a previously-passing (now stale)
    // check `staleOk`, followed by an active failure `fail2` (`fail2 -> staleOk -> fail1`):
    // fail1 is superseded, leaving only 1 active unsuperseded failure (< MAX_RETRIES_PER_CLAIM_KIND=2),
    // so autopilot MUST retry duplicate-rows!
    const fail1: Check = {
      id: "breakit-duplicate-rows-f1",
      kind: "data",
      title: "Duplicate rows (sample_id)",
      role: "break-it",
      verdict: "failed",
      summary: "Failed 1",
      targetCheckId: pri.id,
      builtInBreakItKind: "duplicate-rows",
      declaredInputs: ["retry.csv"],
      evidenceSourceKind: "measured",
      dataUnit: pri.dataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const staleOk: Check = {
      id: "breakit-duplicate-rows-ok-stale",
      kind: "data",
      title: "Duplicate rows (sample_id)",
      role: "break-it",
      verdict: "stale",
      summary: "Previously passed, now stale",
      targetCheckId: pri.id,
      builtInBreakItKind: "duplicate-rows",
      supersedesCheckId: fail1.id,
      supersedesMeta: { claimId: "clm-sup-retry", role: "break-it", kind: "duplicate-rows" },
      declaredInputs: ["retry.csv"],
      evidenceSourceKind: "measured",
      dataUnit: pri.dataUnit,
      result: { verdict: "supports", summary: "ok", metrics: {}, details: { break_it_kind: "duplicate-rows" } },
      lastRun: {
        command: "python3",
        args: [],
        pythonVersion: "3.12",
        scriptHash: "old-s",
        paramsHash: "old-p",
        inputHashes: { "retry.csv": retryHash },
        resultHash: "old-r",
        exitCode: 0,
        durationMs: 10,
        ranAt: now,
      },
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const fail2: Check = {
      id: "breakit-duplicate-rows-f2",
      kind: "data",
      title: "Duplicate rows (sample_id)",
      role: "break-it",
      verdict: "failed",
      summary: "Failed 2",
      targetCheckId: pri.id,
      builtInBreakItKind: "duplicate-rows",
      supersedesCheckId: staleOk.id,
      supersedesMeta: { claimId: "clm-sup-retry", role: "break-it", kind: "duplicate-rows" },
      declaredInputs: ["retry.csv"],
      evidenceSourceKind: "measured",
      dataUnit: pri.dataUnit,
      authoredBy: { actor: "agent" },
      createdAt: now,
    };
    const pWithFails = await readProject(projectDir);
    await writeProject(projectDir, {
      ...pWithFails,
      checks: { ...pWithFails.checks, [fail1.id]: fail1, [staleOk.id]: staleOk, [fail2.id]: fail2 },
      claims: pWithFails.claims.map((c) =>
        c.id === "clm-sup-retry"
          ? {
              ...c,
              evidence: [
                ...c.evidence,
                { checkId: fail1.id, role: "break-it" as const },
                { checkId: staleOk.id, role: "break-it" as const },
                { checkId: fail2.id, role: "break-it" as const },
              ],
            }
          : c,
      ),
    });

    const { program: dummyProg } = createFakeAgentProgram("Codex", "gpt-5.4", async () => {});
    const cacheDir = path.join(projectDir, "work", "cache-r5");
    await mkdir(cacheDir, { recursive: true });
    const runner = new V2AgentRunner({
      agentPrograms: [dummyProg],
      packageCacheFolder: cacheDir,
      pythonsFolder: cacheDir,
      uvPath: "/usr/bin/env",
      sandboxMode: "workspace-only",
    });
    const autopilot = new V2AutopilotController({ agentRunner: runner });
    await autopilot.start("proj-sup-retry", projectDir, {
      mode: "full-auto",
      scope: "claim:clm-sup-retry",
      stopWhen: "budget",
      maxRuns: 1,
      maxDurationMs: 60_000,
    });
    await autopilot.waitForCompletion("proj-sup-retry");
    const afterAuto = await readProject(projectDir);
    const dupRetried = Object.values(afterAuto.checks).find(
      (c) =>
        c.builtInBreakItKind === "duplicate-rows" &&
        c.id !== fail1.id &&
        c.id !== fail2.id &&
        c.verdict === "supports",
    );
    assert.ok(
      dupRetried,
      `Expected autopilot to retry duplicate-rows because fail1 is superseded by fail2 (only 1 active failure < cap 2)`,
    );
    assert.equal(dupRetried.supersedesCheckId, fail2.id);
    await runner.close();
  } finally {
    await cleanup();
  }
});
