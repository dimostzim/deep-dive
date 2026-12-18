import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { findUv, listUvFolders } from "../../src/server/python-environment.ts";
import { evaluateCheckFreshness } from "../../src/v2/evaluator.ts";
import {
  ensureV2PythonEnv,
  REQUIREMENTS_LOCK_FILE,
  resolveRequirementsLockPath,
  V2_PYTHON_PACKAGES,
} from "../../src/v2/python-env.ts";
import {
  createOsSandboxedCommandWrapper,
  executeSandboxedStagedDataCheck,
  runSandboxedDataCheck,
} from "../../src/v2/sandbox-runner.ts";
import { createProjectFolder, readOnDiskCheckHashes, sha256File, writeCheckFiles } from "../../src/v2/store.ts";
import type { Check, Claim } from "../../src/v2/types.ts";

const execFileAsync = promisify(execFile);

async function resolveLocalUvAndPython312(): Promise<{ uvPath: string; basePythonPath: string } | undefined> {
  const uvPath = await findUv(listUvFolders());
  if (!uvPath) return undefined;
  try {
    const { stdout } = await execFileAsync(uvPath, ["python", "find", "3.12"], {
      timeout: 15_000,
      encoding: "utf8",
    });
    const basePythonPath = stdout.trim();
    if (basePythonPath.length === 0) return undefined;
    return { uvPath, basePythonPath };
  } catch {
    return undefined;
  }
}

test("resolveRequirementsLockPath finds pinned requirements.lock.txt covering the v2 scientific stack", async () => {
  const lockPath = await resolveRequirementsLockPath();
  assert.ok(lockPath, `Expected ${REQUIREMENTS_LOCK_FILE} to resolve`);
  assert.equal(path.basename(lockPath), REQUIREMENTS_LOCK_FILE);

  const contents = await readFile(lockPath, "utf8");
  for (const pkg of V2_PYTHON_PACKAGES) {
    assert.match(contents, new RegExp(`^${pkg}==\\d+\\.`, "m"), `Expected pinned ${pkg}==... in ${lockPath}`);
  }
});

test("sandbox wrapper grants read-only pythonsFolder access on Linux bwrap and macOS Seatbelt", () => {
  const linuxWrapper = createOsSandboxedCommandWrapper({
    platform: "linux",
    bwrapPath: "/usr/bin/bwrap",
    pythonsFolder: "/opt/deep-dive/python",
    homeDir: "/home/scientist",
  });
  const linuxCmd = linuxWrapper(
    "/opt/deep-dive/python/v2-env-0123456789abcdef/bin/python",
    ["script.py", "--params", "params.json", "--out", "out"],
    "/tmp/deep-dive-check-1",
  );
  assert.equal(linuxCmd.command, "/usr/bin/bwrap");
  assert.ok(linuxCmd.args.includes("--unshare-net"), "Expected --unshare-net in Linux bwrap args");
  let foundPythonsRoBind = false;
  for (let i = 0; i + 2 < linuxCmd.args.length; i += 1) {
    if (
      linuxCmd.args[i] === "--ro-bind" &&
      linuxCmd.args[i + 1] === "/opt/deep-dive/python" &&
      linuxCmd.args[i + 2] === "/opt/deep-dive/python"
    ) {
      foundPythonsRoBind = true;
      break;
    }
  }
  assert.equal(foundPythonsRoBind, true, `Expected --ro-bind /opt/deep-dive/python in bwrap args: ${linuxCmd.args.join(" ")}`);

  const darwinHome = homedir();
  const darwinPythons = path.join(darwinHome, "Library", "Application Support", "Deep Dive", "python");
  const darwinWrapper = createOsSandboxedCommandWrapper({
    platform: "darwin",
    pythonsFolder: darwinPythons,
    homeDir: darwinHome,
  });
  const darwinCmd = darwinWrapper(
    path.join(darwinPythons, "v2-env-0123456789abcdef", "bin", "python"),
    ["script.py"],
    "/tmp/deep-dive-check-2",
  );
  assert.equal(darwinCmd.command, "/usr/bin/sandbox-exec");
  assert.equal(darwinCmd.args[0], "-p");
  assert.match(darwinCmd.args[1]!, /\(deny network\*\)/);
  assert.ok(
    darwinCmd.args.some((arg) => arg.includes(darwinPythons)),
    "Expected macOS Seatbelt params to grant read access to pythonsFolder",
  );
});

test("ensureV2PythonEnv throws loudly when uv fails and never falls back to system Python", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-pyfail-"));
  try {
    await assert.rejects(
      () =>
        ensureV2PythonEnv({
          uvPath: path.join(root, "nonexistent-uv-binary"),
          pythonsFolder: path.join(root, "pythons"),
          packageCacheFolder: path.join(root, "cache"),
          basePythonPath: "/usr/bin/python3",
        }),
      /Failed to create v2 Python virtualenv/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "ensureV2PythonEnv builds locked env once, hits .ready fast path, rebuilds incomplete dir, and runs real sandboxed pandas+matplotlib check",
  { timeout: 180_000 },
  async (t) => {
    const local = await resolveLocalUvAndPython312();
    if (!local) {
      t.skip("uv and Python 3.12 are required for real v2 Python environment test");
      return;
    }

    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-pyenv-"));
    const pythonsFolder = path.join(root, "pythons");
    const packageCacheFolder = path.join(root, "package-cache");
    const projectDir = path.join(root, "project");
    const uvCountFile = path.join(root, "uv-invocations.log");
    const countingUvWrapper = path.join(root, "uv-wrapper.sh");

    try {
      await writeFile(
        countingUvWrapper,
        `#!/bin/sh\necho "$*" >> "${uvCountFile}"\nexec "${local.uvPath}" "$@"\n`,
        "utf8",
      );
      await chmod(countingUvWrapper, 0o755);

      // 1. Concurrent callers for the same envDir share one single build.
      const [envA, envB] = await Promise.all([
        ensureV2PythonEnv({
          uvPath: countingUvWrapper,
          pythonsFolder,
          packageCacheFolder,
          basePythonPath: local.basePythonPath,
        }),
        ensureV2PythonEnv({
          uvPath: countingUvWrapper,
          pythonsFolder,
          packageCacheFolder,
          basePythonPath: local.basePythonPath,
        }),
      ]);

      assert.deepEqual(envA, envB);
      assert.match(envA.envLockHash, /^[0-9a-f]{16}$/);
      assert.equal(path.basename(envA.envDir), `v2-env-${envA.envLockHash}`);
      assert.ok((await stat(path.join(envA.envDir, ".ready"))).isFile());
      assert.ok((await stat(envA.pythonPath)).isFile());

      const mplCacheFiles = await readdir(envA.mplCacheDir);
      assert.ok(
        mplCacheFiles.some((name) => /^fontlist.*\.json$/i.test(name)),
        `Expected pre-warmed fontlist JSON in ${envA.mplCacheDir}, found: ${mplCacheFiles.join(", ")}`,
      );

      const initialUvLines = (await readFile(uvCountFile, "utf8")).trim().split("\n").filter(Boolean);
      // Exactly 2 uv calls total (1 venv + 1 pip install) despite 2 concurrent callers!
      assert.equal(initialUvLines.length, 2, `Expected 2 uv invocations, got: ${initialUvLines.join(" | ")}`);

      // 2. Fast path: second call returns immediately without calling uv at all!
      const fastEnv = await ensureV2PythonEnv({
        uvPath: path.join(root, "nonexistent-uv-must-not-run"),
        pythonsFolder,
        packageCacheFolder,
        basePythonPath: local.basePythonPath,
      });
      assert.deepEqual(fastEnv, envA);

      // 3. Real OS-sandboxed data check importing numpy, pandas, scipy, matplotlib + deep_dive_plot_style.mplstyle.
      const now = "2026-12-18T12:00:00.000Z";
      await mkdir(path.join(projectDir, "sources"), { recursive: true });
      const csvPath = path.join(projectDir, "sources", "assay.csv");
      await writeFile(
        csvPath,
        ["sample,group,value", "S1,control,1.0", "S2,control,1.1", "S3,control,0.9", "S4,treated,2.0", "S5,treated,2.2", "S6,treated,2.1", ""].join("\n"),
        "utf8",
      );
      const csvHash = await sha256File(csvPath);

      const scientificPlotScript = `import argparse
import json
import os
from pathlib import Path
import numpy as np
import pandas as pd
from scipy import stats
import matplotlib
import matplotlib.pyplot as plt

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    assert os.environ.get("MPLBACKEND") == "Agg", f"Unexpected MPLBACKEND={os.environ.get('MPLBACKEND')!r}"
    mpl_dir = Path(os.environ["MPLCONFIGDIR"])
    fontlists = list(mpl_dir.glob("fontlist*.json"))
    assert len(fontlists) >= 1, f"Expected copied fontlist JSON in {mpl_dir}"

    plt.style.use("deep_dive_plot_style.mplstyle")
    df = pd.read_csv(Path("sources") / "assay.csv")
    ctrl = df.loc[df["group"] == "control", "value"].to_numpy(dtype=float)
    trt = df.loc[df["group"] == "treated", "value"].to_numpy(dtype=float)
    diff = float(np.mean(trt) - np.mean(ctrl))
    t_res = stats.ttest_ind(trt, ctrl, equal_var=False)
    p_val = float(t_res.pvalue)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    fig, ax = plt.subplots(figsize=(4, 3))
    ax.bar(["control", "treated"], [float(np.mean(ctrl)), float(np.mean(trt))])
    ax.set_ylabel("Assay value")
    fig.savefig(out_dir / "figure.svg")
    plt.close(fig)

    payload = {
        "verdict": "supports" if diff > 0.5 and p_val < 0.05 else "contradicts",
        "summary": f"Treated exceeds control by {diff:.2f} (p={p_val:.4f}).",
        "metrics": {
            "mean_diff": round(diff, 4),
            "p_value": round(p_val, 6),
            "mpl_backend": matplotlib.get_backend().lower(),
        },
        "figurePath": "figure.svg",
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

      const check: Check = {
        id: "chk-sci-plot",
        kind: "data",
        title: "Scientific pandas+scipy+matplotlib check",
        role: "primary",
        verdict: "inconclusive",
        summary: "Not run yet.",
        dataUnit: {
          unitKind: "global",
          unitColumn: "sample",
          unitIds: ["S1", "S2", "S3", "S4", "S5", "S6"],
          inputHashes: [csvHash],
          derivedFromHashes: [],
          cohortIds: ["assay-1"],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["assay.csv"],
        scriptPath: "checks/chk-sci-plot/script.py",
        paramsPath: "checks/chk-sci-plot/params.json",
        outDir: "checks/chk-sci-plot/out",
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const claim: Claim = {
        id: "clm-sci",
        text: "Treated increases assay value by {{chk-sci-plot:mean_diff:.2f}}.",
        evidence: [{ checkId: "chk-sci-plot", role: "primary" }],
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      };

      await createProjectFolder(projectDir, {
        id: "proj-sci-env",
        title: "Scientific Env Test",
        question: "Does treatment raise assay value?",
        claims: [claim],
        checks: { [check.id]: check },
        createdAt: now,
        updatedAt: now,
      });
      await writeCheckFiles(projectDir, check, { script: scientificPlotScript, params: {} });

      const staged = await executeSandboxedStagedDataCheck(
        projectDir,
        check,
        { script: scientificPlotScript, params: {} },
        {
          pythonCommand: envA.pythonPath,
          pythonsFolder,
          envLockHash: envA.envLockHash,
          mplCacheDir: envA.mplCacheDir,
          requireFigure: true,
        },
      );
      assert.equal(
        staged.updatedCheck.verdict,
        "supports",
        `Staged sandboxed check failed: ${staged.updatedCheck.summary}\nstderr=${staged.updatedCheck.lastRun?.stderrTail ?? ""}`,
      );
      assert.equal(staged.updatedCheck.lastRun?.envLockHash, envA.envLockHash);
      assert.equal(staged.updatedCheck.result?.figurePath, "figure.svg");

      const ran = await runSandboxedDataCheck(projectDir, check.id, {
        pythonCommand: envA.pythonPath,
        pythonsFolder,
        envLockHash: envA.envLockHash,
        mplCacheDir: envA.mplCacheDir,
      });
      assert.equal(
        ran.check.verdict,
        "supports",
        `Sandboxed check failed: ${ran.check.summary}\nstderr=${ran.check.lastRun?.stderrTail ?? ""}`,
      );
      assert.equal(ran.check.lastRun?.envLockHash, envA.envLockHash);
      assert.equal(ran.check.result?.metrics.mpl_backend, "agg");
      const svgText = await readFile(path.join(projectDir, "checks/chk-sci-plot/out/figure.svg"), "utf8");
      assert.match(svgText, /<svg/);

      const onDiskHashes = await readOnDiskCheckHashes(projectDir, ran.project);
      const freshness = evaluateCheckFreshness(ran.check, onDiskHashes[check.id]);
      assert.equal(freshness.isStale, false, `Unexpected stale reasons: ${freshness.reasons.join("; ")}`);

      // 4. Incomplete directory (missing .ready) is cleanly deleted and rebuilt.
      await rm(path.join(envA.envDir, ".ready"), { force: true });
      const sentinelFile = path.join(envA.envDir, "corrupted-leftover.txt");
      await writeFile(sentinelFile, "stale\n", "utf8");

      const rebuilt = await ensureV2PythonEnv({
        uvPath: countingUvWrapper,
        pythonsFolder,
        packageCacheFolder,
        basePythonPath: local.basePythonPath,
      });
      assert.deepEqual(rebuilt, envA);
      assert.ok((await stat(path.join(rebuilt.envDir, ".ready"))).isFile());
      await assert.rejects(() => stat(sentinelFile), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
