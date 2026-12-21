import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentProgram, AgentRun, RunRequest } from "../../src/agent-programs/agent-program.ts";
import { createAntigravitySettings } from "../../src/agent-programs/antigravity.ts";
import {
  ingestAgentProposal,
  inspectSourcesQuick,
  runDeterministicBreakIt,
  V2AgentRunner,
} from "../../src/v2/agent-runner.ts";
import { V2AutopilotController } from "../../src/v2/autopilot.ts";
import { stat } from "node:fs/promises";
import {
  CheckAbortedError,
  runDataCheck,
  updateCheckParamsAndRerun,
} from "../../src/v2/check-runner.ts";
import { evaluateCheckFreshness, evaluateProject } from "../../src/v2/evaluator.ts";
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
                role: "break-it",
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
      const brokenStopProgram: AgentProgram = {
        name: "Codex",
        defaultChoice: { model: "gpt-5.4" },
        listModels: async () => [{ name: "gpt-5.4", displayName: "gpt-5.4", efforts: [] }],
        startRun(): AgentRun {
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
      await new Promise((r) => setTimeout(r, 80));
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
