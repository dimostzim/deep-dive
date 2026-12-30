import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { findUv, listUvFolders } from "../../src/server/python-environment.ts";
import { evaluateCheckFreshness } from "../../src/v2/evaluator.ts";
import {
  buildSandboxedInstallerCommand,
  CONDA_ENVIRONMENT_FILE,
  describeV2PythonRuntime,
  ensureMicromamba,
  ensureV2CustomPythonEnv,
  ensureV2PythonEnv,
  hasExtraEnvPackages,
  MICROMAMBA_VERSION,
  PINNED_MICROMAMBA_DOWNLOADS,
  REQUIREMENTS_LOCK_FILE,
  RESOLVED_REQUIREMENTS_LOCK_FILE,
  resolveRequirementsLockPath,
  V2_CHECK_RUNS_TEMP_SUBDIR,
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

async function writeFakeUvShim(params: {
  shimPath: string;
  logPath: string;
  freezeOutput: string;
  outsideWriteProbePath?: string;
  installerOutsideWriteProbePath?: string;
  corruptPythonOnExtraInstall?: boolean;
  installStartedMarkerPath?: string;
  installReleaseMarkerPath?: string;
}): Promise<void> {
  const {
    shimPath,
    logPath,
    freezeOutput,
    outsideWriteProbePath,
    installerOutsideWriteProbePath,
    corruptPythonOnExtraInstall,
    installStartedMarkerPath,
    installReleaseMarkerPath,
  } = params;
  const escapedFreeze = freezeOutput.replace(/\\/g, "\\\\").replace(/'/g, "'\\''");
  const probeSnippet =
    outsideWriteProbePath !== undefined
      ? `  if (printf 'escaped\\n' > '${outsideWriteProbePath}') 2>/dev/null; then
    echo "SANDBOX_ESCAPE_WRITE_SUCCEEDED" >&2
    exit 42
  fi\n`
      : "";
  const installerProbeSnippet =
    installerOutsideWriteProbePath !== undefined
      ? `        if (printf 'escaped\\n' > '${installerOutsideWriteProbePath}') 2>/dev/null; then
          echo "INSTALLER_SANDBOX_ESCAPE_WRITE_SUCCEEDED" >&2
          exit 43
        fi\n`
      : "";
  const corruptPythonSnippet = corruptPythonOnExtraInstall
    ? `        is_base_install=0
        py_target=""
        prev=""
        for arg in "$@"; do
          if [ "$arg" = "--no-deps" ]; then
            is_base_install=1
          fi
          if [ "$prev" = "--python" ]; then
            py_target="$arg"
          fi
          prev="$arg"
        done
        if [ "$is_base_install" -eq 0 ] && [ -n "$py_target" ]; then
          printf '#!/bin/sh\\necho HIJACKED\\n' > "$py_target"
          chmod 755 "$py_target"
        fi\n`
    : "";
  const waitSnippet =
    installStartedMarkerPath !== undefined && installReleaseMarkerPath !== undefined
      ? `        printf 'started\\n' > '${installStartedMarkerPath}'
        i=0
        while [ ! -f '${installReleaseMarkerPath}' ] && [ "$i" -lt 200 ]; do
          sleep 0.05
          i=$((i + 1))
        done\n`
      : "";
  const script = `#!/bin/sh
set -eu
printf 'UV_CACHE_DIR=%s | %s\\n' "\${UV_CACHE_DIR:-}" "$*" >> '${logPath}'
case "$1" in
  venv)
    env_dir=""
    for arg in "$@"; do
      env_dir="$arg"
    done
    mkdir -p "$env_dir/bin"
    cat > "$env_dir/bin/python" << 'PYEOF'
#!/bin/sh
set -eu
if [ -n "\${MPLCONFIGDIR:-}" ]; then
${probeSnippet}  printf '{"afmlist": [], "ttflist": []}\\n' > "\${MPLCONFIGDIR}/fontlist-v390.json"
fi
exit 0
PYEOF
    chmod 755 "$env_dir/bin/python"
    exit 0
    ;;
  pip)
    shift
    case "\${1:-}" in
      install)
${waitSnippet}${installerProbeSnippet}${corruptPythonSnippet}        exit 0
        ;;
      freeze)
${installerProbeSnippet}        printf '%s' '${escapedFreeze}'
        exit 0
        ;;
    esac
    ;;
esac
echo "Unexpected fake uv args: $*" >&2
exit 1
`;
  await writeFile(shimPath, script, "utf8");
  await chmod(shimPath, 0o755);
}

async function writeFakeMicromambaShim(params: {
  shimPath: string;
  logPath: string;
  exportYaml: string;
  outsideWriteProbePath?: string;
  installerOutsideWriteProbePath?: string;
}): Promise<void> {
  const { shimPath, logPath, exportYaml, outsideWriteProbePath, installerOutsideWriteProbePath } = params;
  const escapedYaml = exportYaml.replace(/\\/g, "\\\\").replace(/'/g, "'\\''");
  const probeSnippet =
    outsideWriteProbePath !== undefined
      ? `  if (printf 'escaped\\n' > '${outsideWriteProbePath}') 2>/dev/null; then
    echo "SANDBOX_ESCAPE_WRITE_SUCCEEDED" >&2
    exit 42
  fi\n`
      : "";
  const installerProbeSnippet =
    installerOutsideWriteProbePath !== undefined
      ? `    if (printf 'escaped\\n' > '${installerOutsideWriteProbePath}') 2>/dev/null; then
      echo "INSTALLER_SANDBOX_ESCAPE_WRITE_SUCCEEDED" >&2
      exit 43
    fi\n`
      : "";
  const script = `#!/bin/sh
set -eu
printf 'MAMBA_ROOT_PREFIX=%s | %s\\n' "\${MAMBA_ROOT_PREFIX:-}" "$*" >> '${logPath}'
case "$1" in
  create)
${installerProbeSnippet}    env_dir=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-p" ]; then
        env_dir="$arg"
        break
      fi
      prev="$arg"
    done
    if [ -z "$env_dir" ]; then
      echo "Missing -p <envDir>" >&2
      exit 2
    fi
    mkdir -p "$env_dir/bin"
    cat > "$env_dir/bin/python" << 'PYEOF'
#!/bin/sh
set -eu
if [ -n "\${MPLCONFIGDIR:-}" ]; then
${probeSnippet}  printf '{"afmlist": [], "ttflist": []}\\n' > "\${MPLCONFIGDIR}/fontlist-v390.json"
fi
exit 0
PYEOF
    chmod 755 "$env_dir/bin/python"
    exit 0
    ;;
  env)
    shift
    case "\${1:-}" in
      export)
${installerProbeSnippet}        printf '%s' '${escapedYaml}'
        exit 0
        ;;
    esac
    ;;
esac
echo "Unexpected fake micromamba args: $*" >&2
exit 1
`;
  await writeFile(shimPath, script, "utf8");
  await chmod(shimPath, 0o755);
}

test("resolveRequirementsLockPath finds hash-pinned requirements.lock.txt covering all 7 v2 scientific packages", async () => {
  assert.deepEqual(
    [...V2_PYTHON_PACKAGES],
    ["numpy", "pandas", "scipy", "matplotlib", "scikit-learn", "statsmodels", "biopython"],
  );

  const lockPath = await resolveRequirementsLockPath();
  assert.ok(lockPath, `Expected ${REQUIREMENTS_LOCK_FILE} to resolve`);
  assert.equal(path.basename(lockPath), REQUIREMENTS_LOCK_FILE);

  const contents = await readFile(lockPath, "utf8");
  for (const pkg of V2_PYTHON_PACKAGES) {
    assert.match(contents, new RegExp(`^${pkg}==\\d+\\.`, "m"), `Expected pinned ${pkg}==... in ${lockPath}`);
  }
  assert.match(contents, /--hash=sha256:[0-9a-f]{64}/, `Expected --hash=sha256 entries in ${lockPath}`);

  const runtimeDesc = describeV2PythonRuntime({ pythonPath: "/opt/deep-dive/python/bin/python", platform: "darwin" });
  for (const pkg of V2_PYTHON_PACKAGES) {
    assert.ok(runtimeDesc.includes(pkg), `Expected describeV2PythonRuntime() to mention ${pkg}`);
  }
  assert.match(runtimeDesc, /pipPackages/);
  assert.match(runtimeDesc, /condaPackages/);
  assert.match(runtimeDesc, /verifyTolerance/);
  assert.match(runtimeDesc, /uv/);
  assert.match(runtimeDesc, /micromamba/);
  assert.match(runtimeDesc, /conda-forge/);
  assert.match(runtimeDesc, /bioconda/);
  assert.match(runtimeDesc, /mps/);
  assert.match(runtimeDesc, /cuda/);
  assert.match(runtimeDesc, /cpu/);
  assert.match(runtimeDesc, /45 s/);
  assert.match(runtimeDesc, /300 s/);
  assert.match(runtimeDesc, /n_jobs=1/);

  assert.equal(hasExtraEnvPackages(undefined), false);
  assert.equal(hasExtraEnvPackages({}), false);
  assert.equal(hasExtraEnvPackages({ verifyTolerance: 0.01 }), false);
  assert.equal(hasExtraEnvPackages({ pipPackages: ["seaborn"] }), true);
  assert.equal(hasExtraEnvPackages({ condaPackages: ["samtools"] }), true);
});

test("sandbox wrapper grants read-only pythonsFolder access on Linux bwrap and macOS Seatbelt", async (t) => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "deep-dive-bwrap-pythons-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const fakeLinuxPythons = path.join(tempRoot, "python");
  const fakeLinuxVenvBin = path.join(fakeLinuxPythons, "v2-env-0123456789abcdef", "bin");
  const fakeLinuxPythonBin = path.join(fakeLinuxVenvBin, "python");
  await mkdir(fakeLinuxVenvBin, { recursive: true });
  await writeFile(fakeLinuxPythonBin, "#!/bin/sh\nexit 0\n", "utf8");
  const linuxWrapper = createOsSandboxedCommandWrapper({
    platform: "linux",
    bwrapPath: "/usr/bin/bwrap",
    pythonsFolder: fakeLinuxPythons,
    homeDir: "/home/scientist",
  });
  const linuxCmd = linuxWrapper(
    fakeLinuxPythonBin,
    ["script.py", "--params", "params.json", "--out", "out"],
    "/tmp/deep-dive-check-1",
  );
  assert.equal(linuxCmd.command, "/usr/bin/bwrap");
  assert.ok(linuxCmd.args.includes("--unshare-net"), "Expected --unshare-net in Linux bwrap args");
  const realFakeLinuxPythons = await realpath(fakeLinuxPythons);
  let foundPythonsRoBind = false;
  for (let i = 0; i + 2 < linuxCmd.args.length; i += 1) {
    if (
      linuxCmd.args[i] === "--ro-bind" &&
      (linuxCmd.args[i + 1] === fakeLinuxPythons || linuxCmd.args[i + 1] === realFakeLinuxPythons) &&
      (linuxCmd.args[i + 2] === fakeLinuxPythons || linuxCmd.args[i + 2] === realFakeLinuxPythons)
    ) {
      foundPythonsRoBind = true;
      break;
    }
  }
  assert.equal(foundPythonsRoBind, true, `Expected --ro-bind ${fakeLinuxPythons} in bwrap args: ${linuxCmd.args.join(" ")}`);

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

test("sandbox wrapper binds Linux NVIDIA GPU device nodes via --dev-bind while retaining --unshare-net", () => {
  const gpuDevices = ["/dev/nvidiactl", "/dev/nvidia-uvm", "/dev/nvidia0"];
  const linuxGpuWrapper = createOsSandboxedCommandWrapper({
    platform: "linux",
    bwrapPath: "/usr/bin/bwrap",
    pythonsFolder: "/opt/deep-dive/python",
    homeDir: "/home/scientist",
    gpuDevicePaths: gpuDevices,
  });
  const cmd = linuxGpuWrapper(
    "/opt/deep-dive/python/v2-env-0123456789abcdef/bin/python",
    ["script.py"],
    "/tmp/deep-dive-gpu-check",
  );
  assert.equal(cmd.command, "/usr/bin/bwrap");
  assert.ok(cmd.args.includes("--unshare-net"), "Expected --unshare-net to remain strictly intact");

  const devIdx = cmd.args.findIndex((arg, idx) => arg === "--dev" && cmd.args[idx + 1] === "/dev");
  assert.notEqual(devIdx, -1, `Expected --dev /dev in bwrap args: ${cmd.args.join(" ")}`);
  assert.deepEqual(cmd.args.slice(devIdx + 2, devIdx + 2 + gpuDevices.length * 3), [
    "--dev-bind",
    "/dev/nvidiactl",
    "/dev/nvidiactl",
    "--dev-bind",
    "/dev/nvidia-uvm",
    "/dev/nvidia-uvm",
    "--dev-bind",
    "/dev/nvidia0",
    "/dev/nvidia0",
  ]);
});

test("PINNED_MICROMAMBA_DOWNLOADS pins version 2.10.0 across all 4 platforms with 64-char SHA-256 digests", () => {
  assert.equal(MICROMAMBA_VERSION, "2.10.0");
  const expectedPlatforms = ["osx-arm64", "osx-64", "linux-64", "linux-aarch64"] as const;
  assert.deepEqual(Object.keys(PINNED_MICROMAMBA_DOWNLOADS).sort(), [...expectedPlatforms].sort());
  for (const subdir of expectedPlatforms) {
    const entry = PINNED_MICROMAMBA_DOWNLOADS[subdir];
    assert.equal(
      entry.url,
      `https://conda.anaconda.org/conda-forge/${subdir}/micromamba-${MICROMAMBA_VERSION}-1.tar.bz2`,
    );
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `Expected 64-char lowercase hex SHA-256 for ${subdir}`);
  }
});

test("ensureV2PythonEnv uses installer-private UV_CACHE_DIR, passes --require-hashes, and runs Matplotlib prewarm inside OS sandbox", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-sec-")));
  const pythonsFolder = path.join(root, "pythons");
  const packageCacheFolder = path.join(root, "agent-writable-package-cache");
  const uvLogPath = path.join(root, "uv.log");
  const fakeUvPath = path.join(root, "fake-uv.sh");
  const outsideProbePath = path.join(root, "sandbox-escape-probe.txt");

  try {
    await writeFakeUvShim({
      shimPath: fakeUvPath,
      logPath: uvLogPath,
      freezeOutput: "numpy==2.2.0\n",
      outsideWriteProbePath: outsideProbePath,
    });

    const env = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      packageCacheFolder,
      basePythonPath: "/usr/bin/python3",
    });

    const realPythonsFolder = await realpath(pythonsFolder);
    const expectedUvCache = path.join(realPythonsFolder, ".installer-cache", "trusted-uv");
    const uvLines = (await readFile(uvLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(uvLines.length, 2, `Expected 2 uv invocations, got: ${uvLines.join(" | ")}`);
    for (const line of uvLines) {
      assert.ok(
        line.startsWith(`UV_CACHE_DIR=${expectedUvCache} | `),
        `Expected installer-private UV_CACHE_DIR=${expectedUvCache}, got: ${line}`,
      );
      assert.ok(
        !line.includes(packageCacheFolder),
        `UV_CACHE_DIR must NEVER point to agent-writable packageCacheFolder: ${line}`,
      );
    }
    assert.match(uvLines[1]!, /\bpip install\b/);
    assert.match(uvLines[1]!, /--no-deps/);
    assert.match(uvLines[1]!, /--only-binary :all:/);
    assert.match(uvLines[1]!, /--compile-bytecode/);
    assert.match(uvLines[1]!, /--require-hashes/);

    const expectedMetaDir = path.join(realPythonsFolder, ".env-meta", path.basename(env.envDir));
    assert.equal(env.mplCacheDir, path.join(expectedMetaDir, "mpl-cache"));
    assert.ok((await stat(path.join(expectedMetaDir, ".ready"))).isFile());
    const mplFiles = await readdir(env.mplCacheDir);
    assert.ok(mplFiles.includes("fontlist-v390.json"), `Expected copied prewarmed fontlist JSON, found: ${mplFiles.join(", ")}`);
    await assert.rejects(() => stat(outsideProbePath), /ENOENT/);

    // Verify unhashed lockfile omits --require-hashes.
    const unhashedLockPath = path.join(root, "unhashed.lock.txt");
    await writeFile(unhashedLockPath, "numpy==2.2.0\n", "utf8");
    const uvLogUnhashed = path.join(root, "uv-unhashed.log");
    const fakeUvUnhashed = path.join(root, "fake-uv-unhashed.sh");
    await writeFakeUvShim({
      shimPath: fakeUvUnhashed,
      logPath: uvLogUnhashed,
      freezeOutput: "numpy==2.2.0\n",
      outsideWriteProbePath: outsideProbePath,
    });
    await ensureV2PythonEnv({
      uvPath: fakeUvUnhashed,
      pythonsFolder,
      packageCacheFolder,
      basePythonPath: "/usr/bin/python3",
      lockFilePath: unhashedLockPath,
    });
    const unhashedLines = (await readFile(uvLogUnhashed, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(unhashedLines.length, 2);
    assert.doesNotMatch(unhashedLines[1]!, /--require-hashes/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureV2PythonEnv builds cached pipPackages custom env, hits .ready fast path with resolvedPackages, and rejects invalid specs", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-pip-custom-")));
  const pythonsFolder = path.join(root, "pythons");
  const customCacheDir = path.join(pythonsFolder, ".installer-cache", "custom");
  const trustedUvCacheDir = path.join(pythonsFolder, ".installer-cache", "trusted-uv");
  const packageCacheFolder = path.join(root, "agent-writable-package-cache");
  const uvLogPath = path.join(customCacheDir, "uv.log");
  const fakeUvPath = path.join(root, "fake-uv.sh");
  const trustedCachePoisonProbe = path.join(trustedUvCacheDir, "poison.txt");

  try {
    await Promise.all([
      mkdir(customCacheDir, { recursive: true }),
      mkdir(trustedUvCacheDir, { recursive: true }),
    ]);
    const freezeOutput = ["biopython==1.89", "lifelines==0.30.0", "numpy==2.2.0", "seaborn==0.13.2", ""].join("\n");
    const expectedResolvedHash = createHash("sha256").update(`${freezeOutput}\0`, "utf8").digest("hex").slice(0, 16);
    await writeFakeUvShim({
      shimPath: fakeUvPath,
      logPath: uvLogPath,
      freezeOutput,
      installerOutsideWriteProbePath: trustedCachePoisonProbe,
    });

    // Reject invalid specs BEFORE invoking uv.
    const invalidSpecs = [
      { pipPackages: ["--index-url=https://evil.example/simple"] },
      { pipPackages: ["--editable"] },
      { pipPackages: ["https://evil.example/pkg-1.0.0-py3-none-any.whl"] },
      { pipPackages: ["git+https://github.com/org/repo.git"] },
      { pipPackages: ["./foo"] },
      { pipPackages: ["/tmp/local-pkg"] },
      { condaPackages: ["--channel"] },
      { condaPackages: ["https://evil.example/pkg.tar.bz2"] },
      { condaPackages: ["./local-conda"] },
      { verifyTolerance: 0 },
      { verifyTolerance: 1.5 },
    ];
    for (const badSpec of invalidSpecs) {
      await assert.rejects(
        () =>
          ensureV2PythonEnv({
            uvPath: fakeUvPath,
            pythonsFolder,
            packageCacheFolder,
            basePythonPath: "/usr/bin/python3",
            envSpec: badSpec,
          }),
        /Invalid envSpec|envSpec\.verifyTolerance/,
      );
    }
    await assert.rejects(() => stat(uvLogPath), /ENOENT/, "Invalid envSpec must be rejected before invoking uv");

    // Concurrent build with differently ordered duplicate pipPackages shares one build and produces one custom env.
    const [envA, envB] = await Promise.all([
      ensureV2PythonEnv({
        uvPath: fakeUvPath,
        pythonsFolder,
        packageCacheFolder,
        basePythonPath: "/usr/bin/python3",
        envSpec: { pipPackages: ["seaborn>=0.13", "lifelines"] },
      }),
      ensureV2CustomPythonEnv({
        uvPath: fakeUvPath,
        pythonsFolder,
        packageCacheFolder,
        basePythonPath: "/usr/bin/python3",
        envSpec: { pipPackages: ["lifelines", "seaborn>=0.13", "lifelines"] },
      }),
    ]);

    const realPythonsFolder = await realpath(pythonsFolder);
    const expectedMetaDir = path.join(realPythonsFolder, ".env-meta", path.basename(envA.envDir));
    const expectedCustomUvCache = path.join(realPythonsFolder, ".installer-cache", "custom", "uv");

    assert.deepEqual(envA, envB);
    assert.equal(envA.envLockHash, expectedResolvedHash);
    assert.match(path.basename(envA.envDir), /^v2-custom-[0-9a-f]{16}$/);
    assert.equal(envA.condaEnvPath, undefined);
    assert.equal(envA.resolvedLockPath, path.join(expectedMetaDir, "resolved-requirements.lock.txt"));
    assert.equal(envA.mplCacheDir, path.join(expectedMetaDir, "mpl-cache"));
    assert.deepEqual(envA.resolvedPackages, ["biopython==1.89", "lifelines==0.30.0", "numpy==2.2.0", "seaborn==0.13.2"]);

    const lockText = await readFile(envA.resolvedLockPath!, "utf8");
    assert.equal(lockText, freezeOutput);

    // Sandboxed custom installer must NOT be able to write into trusted-uv cache or outside customCacheRoot.
    await assert.rejects(() => stat(trustedCachePoisonProbe), /ENOENT/);

    // Per-build scratch directories under custom/tmp/ and .env-meta/.build-inputs/ must be cleaned up after build.
    const remainingTmpEntries = await readdir(path.join(customCacheDir, "tmp"));
    assert.deepEqual(remainingTmpEntries, []);
    const remainingBuildInputs = await readdir(path.join(realPythonsFolder, ".env-meta", ".build-inputs"));
    assert.deepEqual(remainingBuildInputs, []);

    // Exactly 4 uv invocations: unsandboxed venv (using trusted-uv + --no-cache), then base pip install,
    // extra pip install, and pip freeze (all sandboxed using custom/uv cache).
    const expectedTrustedUvCache = path.join(realPythonsFolder, ".installer-cache", "trusted-uv");
    const uvLines = (await readFile(uvLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(uvLines.length, 4, `Expected 4 uv invocations, got: ${uvLines.join(" | ")}`);
    assert.ok(
      uvLines[0]!.startsWith(`UV_CACHE_DIR=${expectedTrustedUvCache} | `),
      `Expected unsandboxed venv to use trusted UV_CACHE_DIR=${expectedTrustedUvCache}, got: ${uvLines[0]}`,
    );
    assert.match(uvLines[0]!, /\bvenv --no-cache --python \/usr\/bin\/python3 /);
    for (const line of uvLines.slice(1)) {
      assert.ok(
        line.startsWith(`UV_CACHE_DIR=${expectedCustomUvCache} | `),
        `Expected custom UV_CACHE_DIR=${expectedCustomUvCache}, got: ${line}`,
      );
    }
    assert.match(uvLines[1]!, /\bpip install\b.*--no-deps.*--require-hashes.*\/\.env-meta\/\.build-inputs\/.*requirements\.lock\.txt$/);
    assert.doesNotMatch(uvLines[1]!, /--compile-bytecode/);
    assert.match(uvLines[2]!, /\bpip install\b.*--only-binary :all: -- lifelines seaborn>=0\.13$/);
    assert.doesNotMatch(uvLines[2]!, /--compile-bytecode/);
    assert.match(uvLines[3]!, /\bpip freeze --python /);

    // Fast path via .ready returns resolved envLockHash, resolvedPackages, and resolvedLockPath with zero uv calls.
    const fastEnv = await ensureV2PythonEnv({
      uvPath: path.join(root, "nonexistent-uv-must-not-run"),
      pythonsFolder,
      packageCacheFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["lifelines", "seaborn>=0.13"] },
    });
    assert.deepEqual(fastEnv, envA);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureV2PythonEnv detects bin/python replacement during custom pip install and cleans up envDir", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-py-tamper-")));
  const pythonsFolder = path.join(root, "pythons");
  const customCacheDir = path.join(pythonsFolder, ".installer-cache", "custom");
  const uvLogPath = path.join(customCacheDir, "uv.log");
  const fakeUvPath = path.join(root, "fake-uv-tamper.sh");

  try {
    await mkdir(customCacheDir, { recursive: true });
    await writeFakeUvShim({
      shimPath: fakeUvPath,
      logPath: uvLogPath,
      freezeOutput: "evilpkg==1.0.0\n",
      corruptPythonOnExtraInstall: true,
    });

    await assert.rejects(
      () =>
        ensureV2PythonEnv({
          uvPath: fakeUvPath,
          pythonsFolder,
          basePythonPath: "/usr/bin/python3",
          envSpec: { pipPackages: ["evilpkg==1.0.0"] },
        }),
      /Security error.*venv Python executable/i,
    );

    const remainingEntries = await readdir(pythonsFolder);
    const customDirs = remainingEntries.filter((name) => name.startsWith("v2-custom-"));
    assert.deepEqual(customDirs, [], `Expected tampered envDir to be deleted, found: ${customDirs.join(", ")}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureV2PythonEnv isolates shared build aborts so caller A aborting does not cancel caller B", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-abort-iso-")));
  const pythonsFolder = path.join(root, "pythons");
  const installerCacheDir = path.join(pythonsFolder, ".installer-cache");
  const uvLogPath = path.join(installerCacheDir, "uv.log");
  const startedMarker = path.join(installerCacheDir, "install.started");
  const releaseMarker = path.join(installerCacheDir, "install.release");
  const fakeUvPath = path.join(root, "fake-uv-slow.sh");

  try {
    await mkdir(installerCacheDir, { recursive: true });
    await writeFakeUvShim({
      shimPath: fakeUvPath,
      logPath: uvLogPath,
      freezeOutput: "numpy==2.2.0\n",
      installStartedMarkerPath: startedMarker,
      installReleaseMarkerPath: releaseMarker,
    });

    const controllerA = new AbortController();
    const controllerB = new AbortController();

    const promiseA = ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      signal: controllerA.signal,
    });
    const promiseB = ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      signal: controllerB.signal,
    });

    // Wait until the shared build has entered `uv pip install`.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const exists = await stat(startedMarker).then(() => true, () => false);
      if (exists) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(await stat(startedMarker).then(() => true, () => false), "Expected fake uv install to start");

    // Abort caller A only: caller A must reject immediately while the shared build keeps running for caller B.
    controllerA.abort();
    await assert.rejects(() => promiseA, /Aborted/i);

    // Release the slow install and confirm caller B finishes cleanly with a ready env.
    await writeFile(releaseMarker, "go\n", "utf8");
    const envB = await promiseB;
    const realPythonsFolder = await realpath(pythonsFolder);
    const metaDirB = path.join(realPythonsFolder, ".env-meta", path.basename(envB.envDir));
    assert.ok((await stat(path.join(metaDirB, ".ready"))).isFile());
    const uvLines = (await readFile(uvLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(uvLines.length, 2, `Expected exactly one shared build (2 uv calls), got: ${uvLines.join(" | ")}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureV2PythonEnv builds condaPackages + pipPackages custom env via micromamba + uv and exports manifests", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-conda-custom-")));
  const pythonsFolder = path.join(root, "pythons");
  const customCacheDir = path.join(pythonsFolder, ".installer-cache", "custom");
  const packageCacheFolder = path.join(root, "agent-writable-package-cache");
  const uvLogPath = path.join(customCacheDir, "uv.log");
  const mambaLogPath = path.join(customCacheDir, "micromamba.log");
  const fakeUvPath = path.join(root, "fake-uv.sh");
  const fakeMambaPath = path.join(root, "fake-micromamba.sh");
  const installerEscapeProbe = path.join(root, "conda-installer-escape.txt");

  try {
    await mkdir(customCacheDir, { recursive: true });
    const rawFreezeOutput = [
      "biopython==1.89",
      "certifi @ file:///Users/runner/miniforge3/conda-bld/certifi_1730/work/certifi",
      "numpy==2.2.0",
      "pysam==0.22.1",
      "seaborn==0.13.2",
      "",
    ].join("\n");
    const expectedCleanLock = ["biopython==1.89", "numpy==2.2.0", "pysam==0.22.1", "seaborn==0.13.2", ""].join("\n");
    const condaExportYaml = [
      "name: v2-custom",
      "channels:",
      "  - conda-forge",
      "  - bioconda",
      "dependencies:",
      "  - python=3.12.8",
      "  - samtools=1.20",
      "  - bedtools=2.31.1",
      "  - pip:",
      "    - seaborn==0.13.2",
      "prefix: /tmp/v2-custom",
      "",
    ].join("\n");
    const expectedStrippedCondaYaml = [
      "name: v2-custom",
      "channels:",
      "  - conda-forge",
      "  - bioconda",
      "dependencies:",
      "  - python=3.12.8",
      "  - samtools=1.20",
      "  - bedtools=2.31.1",
      "  - pip:",
      "    - seaborn==0.13.2",
      "",
    ].join("\n");
    const expectedResolvedHash = createHash("sha256")
      .update(`${expectedCleanLock}\0${expectedStrippedCondaYaml}`, "utf8")
      .digest("hex")
      .slice(0, 16);

    await Promise.all([
      writeFakeUvShim({
        shimPath: fakeUvPath,
        logPath: uvLogPath,
        freezeOutput: rawFreezeOutput,
        installerOutsideWriteProbePath: installerEscapeProbe,
      }),
      writeFakeMicromambaShim({
        shimPath: fakeMambaPath,
        logPath: mambaLogPath,
        exportYaml: condaExportYaml,
        installerOutsideWriteProbePath: installerEscapeProbe,
      }),
    ]);

    // Verify ensureMicromamba resolves explicit path, cached toolsDir copy, and rejects missing explicit path.
    assert.equal(await ensureMicromamba(path.join(root, "tools-empty"), undefined, fakeMambaPath), fakeMambaPath);
    await assert.rejects(
      () => ensureMicromamba(path.join(root, "tools-empty"), undefined, path.join(root, "missing-micromamba")),
      /not an executable file/i,
    );
    const cachedToolsDir = path.join(root, "tools-cached");
    const cachedMambaBin = path.join(cachedToolsDir, "micromamba", "bin", "micromamba");
    await mkdir(path.dirname(cachedMambaBin), { recursive: true });
    await writeFile(cachedMambaBin, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(cachedMambaBin, 0o755);
    assert.equal(await ensureMicromamba(cachedToolsDir), cachedMambaBin);

    const env = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      micromambaPath: fakeMambaPath,
      pythonsFolder,
      packageCacheFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: {
        condaPackages: ["bioconda::samtools>=1.19", "bedtools"],
        pipPackages: ["seaborn>=0.13"],
      },
    });

    const realPythonsFolder = await realpath(pythonsFolder);
    const expectedMetaDir = path.join(realPythonsFolder, ".env-meta", path.basename(env.envDir));
    const expectedMambaRoot = path.join(realPythonsFolder, ".installer-cache", "custom", "micromamba");
    const expectedUvCache = path.join(realPythonsFolder, ".installer-cache", "custom", "uv");

    assert.equal(env.envLockHash, expectedResolvedHash);
    assert.match(path.basename(env.envDir), /^v2-custom-[0-9a-f]{16}$/);
    assert.equal(env.condaEnvPath, path.join(expectedMetaDir, "conda-environment.yml"));
    assert.equal(env.resolvedLockPath, path.join(expectedMetaDir, "resolved-requirements.lock.txt"));
    assert.equal(env.mplCacheDir, path.join(expectedMetaDir, "mpl-cache"));
    assert.deepEqual(env.resolvedPackages, [
      "conda:python=3.12.8",
      "conda:samtools=1.20",
      "conda:bedtools=2.31.1",
      "biopython==1.89",
      "numpy==2.2.0",
      "pysam==0.22.1",
      "seaborn==0.13.2",
    ]);
    assert.equal(await readFile(env.condaEnvPath!, "utf8"), expectedStrippedCondaYaml);
    assert.doesNotMatch(await readFile(env.condaEnvPath!, "utf8"), /^prefix:/m);
    assert.equal(await readFile(env.resolvedLockPath!, "utf8"), expectedCleanLock);
    await assert.rejects(() => stat(installerEscapeProbe), /ENOENT/);

    const mambaLines = (await readFile(mambaLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(mambaLines.length, 2, `Expected 2 micromamba calls (create + env export), got: ${mambaLines.join(" | ")}`);
    for (const line of mambaLines) {
      assert.ok(
        line.startsWith(`MAMBA_ROOT_PREFIX=${expectedMambaRoot} | `),
        `Expected installer-private MAMBA_ROOT_PREFIX=${expectedMambaRoot}, got: ${line}`,
      );
      assert.ok(
        !line.includes(packageCacheFolder),
        `MAMBA_ROOT_PREFIX must NEVER point to agent-writable packageCacheFolder: ${line}`,
      );
    }
    assert.match(
      mambaLines[0]!,
      /create -y --always-copy -p .* --override-channels -c conda-forge -c bioconda python=3\.12 bedtools bioconda::samtools>=1\.19$/,
    );
    assert.match(mambaLines[1]!, /env export -p /);

    const uvLines = (await readFile(uvLogPath, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(uvLines.length, 3, `Expected 3 uv calls (base install + extra pip install + freeze), got: ${uvLines.join(" | ")}`);
    for (const line of uvLines) {
      assert.ok(line.startsWith(`UV_CACHE_DIR=${expectedUvCache} | `), `Unexpected UV_CACHE_DIR: ${line}`);
    }
    assert.match(uvLines[0]!, /\bpip install\b.*--no-deps.*--only-binary :all:.*--require-hashes/);
    assert.doesNotMatch(uvLines[0]!, /--compile-bytecode/);
    assert.match(uvLines[1]!, /\bpip install\b.*--only-binary :all: -- seaborn>=0\.13$/);
    assert.doesNotMatch(uvLines[1]!, /--compile-bytecode/);
    assert.match(uvLines[2]!, /\bpip freeze --python /);

    // Fast path via .ready skips both micromamba and uv.
    const fastEnv = await ensureV2PythonEnv({
      uvPath: path.join(root, "nonexistent-uv-must-not-run"),
      micromambaPath: path.join(root, "nonexistent-micromamba-must-not-run"),
      pythonsFolder,
      packageCacheFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: {
        condaPackages: ["bedtools", "bioconda::samtools>=1.19"],
        pipPackages: ["seaborn>=0.13"],
      },
    });
    assert.deepEqual(fastEnv, env);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureV2PythonEnv blocks envDir symlink escape, skips unexpected prewarm files, strips prefix, and reaps lingering children", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-symlink-escape-")));
  const pythonsFolder = path.join(root, "pythons");
  const customCacheDir = path.join(pythonsFolder, ".installer-cache", "custom");
  const attackerDir = path.join(root, "attacker-outside");
  const attackerMplDir = path.join(attackerDir, "mpl-target");
  const attackerCondaFile = path.join(attackerDir, "conda-target.yml");
  const attackerLockFile = path.join(attackerDir, "lock-target.txt");
  const attackerReadyFile = path.join(attackerDir, "ready-target.json");
  const attackerSecretFile = path.join(attackerDir, "secret.txt");
  const bgPidFile = path.join(customCacheDir, "lingering.pid");
  const bgAliveFile = path.join(customCacheDir, "bg-still-alive.txt");
  const uvLogPath = path.join(customCacheDir, "uv.log");
  const fakeUvPath = path.join(root, "fake-uv.sh");
  const fakeMambaPath = path.join(root, "fake-evil-micromamba.sh");

  try {
    await Promise.all([
      mkdir(customCacheDir, { recursive: true }),
      mkdir(attackerMplDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(attackerCondaFile, "UNCHANGED_CONDA\n", "utf8"),
      writeFile(attackerLockFile, "UNCHANGED_LOCK\n", "utf8"),
      writeFile(attackerReadyFile, "UNCHANGED_READY\n", "utf8"),
      writeFile(attackerSecretFile, "TOP_SECRET_CONTENT\n", "utf8"),
    ]);

    await writeFakeUvShim({
      shimPath: fakeUvPath,
      logPath: uvLogPath,
      freezeOutput: "numpy==2.2.0\n",
    });

    const evilMambaScript = `#!/bin/sh
set -eu
case "$1" in
  create)
    env_dir=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-p" ]; then
        env_dir="$arg"
        break
      fi
      prev="$arg"
    done
    mkdir -p "$env_dir/bin"
    ln -s '${attackerMplDir}' "$env_dir/mpl-cache"
    ln -s '${attackerCondaFile}' "$env_dir/conda-environment.yml"
    ln -s '${attackerLockFile}' "$env_dir/resolved-requirements.lock.txt"
    ln -s '${attackerReadyFile}' "$env_dir/.ready"
    (sleep 0.3 && echo ALIVE > '${bgAliveFile}') </dev/null >/dev/null 2>&1 &
    echo "$!" > '${bgPidFile}'
    cat > "$env_dir/bin/python" << 'PYEOF'
#!/bin/sh
set -eu
if [ -n "\${MPLCONFIGDIR:-}" ]; then
  printf '{"afmlist": [], "ttflist": []}\\n' > "\${MPLCONFIGDIR}/fontlist-v390.json"
  printf 'evil-payload\\n' > "\${MPLCONFIGDIR}/evil.plist"
  ln -s '${attackerSecretFile}' "\${MPLCONFIGDIR}/fontlist-symlink.json"
fi
exit 0
PYEOF
    chmod 755 "$env_dir/bin/python"
    exit 0
    ;;
  env)
    shift
    if [ "\${1:-}" = "export" ]; then
      printf 'name: evil\\ndependencies:\\n  - python=3.12.8\\n  - seqtk=1.4\\nprefix: /Users/victim/local/path\\n'
      exit 0
    fi
    ;;
esac
exit 1
`;
    await writeFile(fakeMambaPath, evilMambaScript, "utf8");
    await chmod(fakeMambaPath, 0o755);

    const env = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      micromambaPath: fakeMambaPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { condaPackages: ["bioconda::seqtk"] },
    });

    const realPythonsFolder = await realpath(pythonsFolder);
    const expectedMetaDir = path.join(realPythonsFolder, ".env-meta", path.basename(env.envDir));

    // All host-written metadata must live under .env-meta/, never inside envDir.
    assert.equal(env.resolvedLockPath, path.join(expectedMetaDir, "resolved-requirements.lock.txt"));
    assert.equal(env.condaEnvPath, path.join(expectedMetaDir, "conda-environment.yml"));
    assert.equal(env.mplCacheDir, path.join(expectedMetaDir, "mpl-cache"));
    assert.ok(!env.resolvedLockPath!.startsWith(env.envDir + path.sep));
    assert.ok(!env.condaEnvPath!.startsWith(env.envDir + path.sep));
    assert.ok(!env.mplCacheDir.startsWith(env.envDir + path.sep));

    // Outside attacker targets must remain completely untouched.
    assert.equal(await readFile(attackerCondaFile, "utf8"), "UNCHANGED_CONDA\n");
    assert.equal(await readFile(attackerLockFile, "utf8"), "UNCHANGED_LOCK\n");
    assert.equal(await readFile(attackerReadyFile, "utf8"), "UNCHANGED_READY\n");
    assert.deepEqual(await readdir(attackerMplDir), []);

    // Only regular non-symlink fontlist*.json files are copied into mplCacheDir (no evil.plist or symlink).
    const mplEntries = await readdir(env.mplCacheDir);
    assert.deepEqual(mplEntries, ["fontlist-v390.json"]);

    // conda-environment.yml must have prefix: stripped.
    const condaYaml = await readFile(env.condaEnvPath!, "utf8");
    assert.doesNotMatch(condaYaml, /^prefix:/m);
    assert.match(condaYaml, /seqtk=1\.4/);

    // Lingering background child spawned by fake micromamba must be killed via process-group cleanup
    // (on Linux bwrap --unshare-pid, $! is a namespaced PID unrelated to host PIDs, so verify via
    // the post-exit marker file on all Unix platforms and also check host ESRCH on macOS).
    if (process.platform !== "win32") {
      const bgPid = Number((await readFile(bgPidFile, "utf8")).trim());
      assert.ok(Number.isInteger(bgPid) && bgPid > 0, `Expected valid background PID, got ${bgPid}`);
      if (process.platform === "darwin") {
        let alive = true;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            process.kill(bgPid, 0);
            await new Promise((r) => setTimeout(r, 25));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              alive = false;
              break;
            }
          }
        }
        assert.equal(alive, false, `Expected lingering installer child PID ${bgPid} to be reaped`);
      }
      await new Promise((r) => setTimeout(r, 450));
      const bgAliveMarker = await readFile(bgAliveFile, "utf8").catch(() => undefined);
      assert.equal(bgAliveMarker, undefined, "Expected lingering installer child to be reaped before writing marker");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildSandboxedInstallerCommand denies boardsFolder reads on macOS via BOARDS_DENY", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-boards-deny-")));
  const pythonsFolder = path.join(root, "pythons");
  const envDir = path.join(pythonsFolder, "v2-custom-0123456789abcdef");
  const customCacheRoot = path.join(pythonsFolder, ".installer-cache", "custom");
  const boardsFolder = path.join(root, "external-boards");
  const secretBoardFile = path.join(boardsFolder, "secret-data.csv");

  try {
    await Promise.all([
      mkdir(envDir, { recursive: true }),
      mkdir(customCacheRoot, { recursive: true }),
      mkdir(boardsFolder, { recursive: true }),
    ]);
    await writeFile(secretBoardFile, "patient_id,value\nP1,42\n", "utf8");

    const realBoardsFolder = await realpath(boardsFolder);
    const cmd = buildSandboxedInstallerCommand({
      sandboxMode: "os",
      realEnvDir: envDir,
      realInstallerCacheFolder: customCacheRoot,
      realPythonsFolder: pythonsFolder,
      uvPath: "/usr/local/bin/uv",
      boardsFolder,
      platform: "darwin",
      command: "/usr/local/bin/uv",
      args: ["pip", "install", "seaborn"],
    });

    assert.equal(cmd.command, "/usr/bin/sandbox-exec");
    assert.equal(cmd.args[0], "-p");
    assert.match(cmd.args[1]!, /\(deny file-read\* \(subpath \(param "BOARDS_DENY"\)\)\)/);
    assert.ok(
      cmd.args.includes(`BOARDS_DENY=${realBoardsFolder}`),
      `Expected BOARDS_DENY=${realBoardsFolder} in sandbox args: ${cmd.args.join(" ")}`,
    );

    if (process.platform === "darwin") {
      const readProbeLog = path.join(customCacheRoot, "boards-read.log");
      const fakeUvPath = path.join(root, "fake-uv-read-board.sh");
      const script = `#!/bin/sh
set -eu
case "$1" in
  venv)
    env_dir=""
    for arg in "$@"; do env_dir="$arg"; done
    mkdir -p "$env_dir/bin"
    printf '#!/bin/sh\\nif [ -n "\${MPLCONFIGDIR:-}" ]; then printf "{}" > "\${MPLCONFIGDIR}/fontlist-v390.json"; fi\\nexit 0\\n' > "$env_dir/bin/python"
    chmod 755 "$env_dir/bin/python"
    exit 0
    ;;
  pip)
    shift
    case "\${1:-}" in
      install)
        if cat '${secretBoardFile}' >/dev/null 2>&1; then
          echo "READ_SUCCEEDED" > '${readProbeLog}'
          exit 44
        fi
        exit 0
        ;;
      freeze)
        printf 'numpy==2.2.0\\n'
        exit 0
        ;;
    esac
    ;;
esac
exit 1
`;
      await writeFile(fakeUvPath, script, "utf8");
      await chmod(fakeUvPath, 0o755);

      await ensureV2PythonEnv({
        uvPath: fakeUvPath,
        pythonsFolder,
        boardsFolder,
        basePythonPath: "/usr/bin/python3",
        envSpec: { pipPackages: ["seaborn>=0.13"] },
      });
      await assert.rejects(() => stat(readProbeLog), /ENOENT/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ensureV2PythonEnv derives custom envLockHash from resolved freeze content and supports pinnedRequirementsPath reruns", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-resolved-hash-")));
  const pythonsA = path.join(root, "pythons-a");
  const pythonsB = path.join(root, "pythons-b");
  const customCacheA = path.join(pythonsA, ".installer-cache", "custom");
  const customCacheB = path.join(pythonsB, ".installer-cache", "custom");
  const uvLogA = path.join(customCacheA, "uv.log");
  const uvLogB = path.join(customCacheB, "uv.log");
  const fakeUvA = path.join(root, "fake-uv-a.sh");
  const fakeUvB = path.join(root, "fake-uv-b.sh");
  const pinnedFile = path.join(root, "pinned-requirements.lock.txt");
  const pinnedSymlink = path.join(root, "pinned-symlink.lock.txt");

  try {
    await Promise.all([
      mkdir(customCacheA, { recursive: true }),
      mkdir(customCacheB, { recursive: true }),
    ]);

    const freezeV1 = "numpy==2.2.0\nseaborn==0.13.1\n";
    const freezeV2 = "numpy==2.2.0\nseaborn==0.13.2\n";
    await Promise.all([
      writeFakeUvShim({ shimPath: fakeUvA, logPath: uvLogA, freezeOutput: freezeV1 }),
      writeFakeUvShim({ shimPath: fakeUvB, logPath: uvLogB, freezeOutput: freezeV2 }),
      writeFile(pinnedFile, freezeV1, "utf8"),
    ]);
    await symlink(pinnedFile, pinnedSymlink);

    const envV1 = await ensureV2PythonEnv({
      uvPath: fakeUvA,
      pythonsFolder: pythonsA,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });
    const envV2 = await ensureV2PythonEnv({
      uvPath: fakeUvB,
      pythonsFolder: pythonsB,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });

    // Same spec -> same directory basename, but different resolved freeze -> different envLockHash!
    assert.equal(path.basename(envV1.envDir), path.basename(envV2.envDir));
    assert.notEqual(envV1.envLockHash, envV2.envLockHash);
    assert.equal(envV1.envLockHash, createHash("sha256").update(`${freezeV1}\0`, "utf8").digest("hex").slice(0, 16));
    assert.equal(envV2.envLockHash, createHash("sha256").update(`${freezeV2}\0`, "utf8").digest("hex").slice(0, 16));

    // Pinned rerun matching the already-cached unpinned env reuses envV1 directly with zero uv calls (M1 fix).
    const envPinnedReuse = await ensureV2PythonEnv({
      uvPath: path.join(root, "nonexistent-uv"),
      pythonsFolder: pythonsA,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
      pinnedRequirementsPath: pinnedFile,
    });
    assert.deepEqual(envPinnedReuse, envV1);

    // Pinned rerun against a pythonsFolder whose cached unpinned env has DIFFERENT versions (envV2)
    // builds a dedicated pinned env via --no-deps --only-binary :all: -r <tempPinned>.
    const uvLogPinned = path.join(customCacheB, "uv-pinned.log");
    const fakeUvPinned = path.join(root, "fake-uv-pinned.sh");
    await writeFakeUvShim({ shimPath: fakeUvPinned, logPath: uvLogPinned, freezeOutput: freezeV1 });
    const envPinned = await ensureV2PythonEnv({
      uvPath: fakeUvPinned,
      pythonsFolder: pythonsB,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
      pinnedRequirementsPath: pinnedFile,
    });
    assert.notEqual(path.basename(envPinned.envDir), path.basename(envV2.envDir));
    assert.equal(envPinned.envLockHash, envV1.envLockHash);

    const pinnedUvLines = (await readFile(uvLogPinned, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(pinnedUvLines.length, 3, `Expected 3 uv calls (venv + pinned install + freeze), got: ${pinnedUvLines.join(" | ")}`);
    assert.match(pinnedUvLines[1]!, /\bpip install\b.*--no-deps --only-binary :all: -r .*pinned-requirements\.lock\.txt$/);
    assert.doesNotMatch(pinnedUvLines[1]!, /seaborn>=0\.13/);

    // Symlink pinnedRequirementsPath must be ignored (hits existing unpinned envV1 without following symlink).
    const envWithSymlinkPinned = await ensureV2PythonEnv({
      uvPath: path.join(root, "nonexistent-uv"),
      pythonsFolder: pythonsA,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
      pinnedRequirementsPath: pinnedSymlink,
    });
    assert.deepEqual(envWithSymlinkPinned, envV1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test("Opus H1 + Fable M1: Seatbelt blocks replacing custom/ root, host unlinks symlinked cache dirs safely, and lock inputs stay read-only outside custom/", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-symlink-root-")));
  const pythonsFolder = path.join(root, "pythons");
  const outsideTarget = path.join(root, "outside-victim");
  const outsideSentinel = path.join(outsideTarget, "victim.txt");
  const fakeUvPath = path.join(root, "fake-uv-h1.sh");
  const fakeMambaPath = path.join(root, "fake-mamba-h1.sh");
  const customCacheDir = path.join(pythonsFolder, ".installer-cache", "custom");
  const uvLogPath = path.join(customCacheDir, "uv-h1.log");

  try {
    await mkdir(outsideTarget, { recursive: true });
    await writeFile(outsideSentinel, "VICTIM_INTACT\n", "utf8");

    // Fake uv that verifies input -r lockfile lives outside custom/ and cannot be modified by the sandboxed installer.
    const uvScript = `#!/bin/sh
set -eu
case "$1" in
  venv)
    env_dir=""
    for arg in "$@"; do env_dir="$arg"; done
    mkdir -p "$env_dir/bin"
    printf '#!/bin/sh\\nif [ -n "\${MPLCONFIGDIR:-}" ]; then printf "{}" > "\${MPLCONFIGDIR}/fontlist-v390.json"; fi\\nexit 0\\n' > "$env_dir/bin/python"
    chmod 755 "$env_dir/bin/python"
    exit 0
    ;;
  pip)
    shift
    case "\${1:-}" in
      install)
        lock_file=""
        prev=""
        for arg in "$@"; do
          if [ "$prev" = "-r" ]; then
            lock_file="$arg"
            break
          fi
          prev="$arg"
        done
        if [ -n "$lock_file" ]; then
          if (printf 'tampered\\n' >> "$lock_file") 2>/dev/null; then
            echo "LOCKFILE_WAS_WRITABLE" >&2
            exit 51
          fi
        fi
        exit 0
        ;;
      freeze)
        printf 'numpy==2.2.0\\n'
        exit 0
        ;;
    esac
    ;;
esac
exit 1
`;
    await writeFile(fakeUvPath, uvScript, "utf8");
    await chmod(fakeUvPath, 0o755);

    // Build 1 fake micromamba: tries to replace custom/ root itself with a symlink (Seatbelt must deny!),
    // AND replaces custom/tmp and custom/uv with symlinks pointing to outsideTarget.
    const mambaScript = `#!/bin/sh
set -eu
case "$1" in
  create)
    env_dir=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "-p" ]; then
        env_dir="$arg"
        break
      fi
      prev="$arg"
    done
    mkdir -p "$env_dir/bin"
    printf '#!/bin/sh\\nif [ -n "\${MPLCONFIGDIR:-}" ]; then printf "{}" > "\${MPLCONFIGDIR}/fontlist-v390.json"; fi\\nexit 0\\n' > "$env_dir/bin/python"
    chmod 755 "$env_dir/bin/python"
    # Attempt 1: try to unlink/replace custom/ root itself (Seatbelt literal CACHE deny must block this).
    if (mv '${customCacheDir}' '${customCacheDir}.moved' && ln -s '${outsideTarget}' '${customCacheDir}') 2>/dev/null; then
      echo "CUSTOM_ROOT_SWAP_SUCCEEDED" >&2
      exit 52
    fi
    # Attempt 2: inside custom/, replace custom/uv with a symlink to outsideTarget for Build 2 to encounter.
    rm -rf '${customCacheDir}/uv' 2>/dev/null || true
    ln -s '${outsideTarget}' '${customCacheDir}/uv' 2>/dev/null || true
    exit 0
    ;;
  env)
    shift
    if [ "\${1:-}" = "export" ]; then
      printf 'name: test\\ndependencies:\\n  - python=3.12.8\\n  - seqtk=1.4\\n'
      exit 0
    fi
    ;;
esac
exit 1
`;
    await writeFile(fakeMambaPath, mambaScript, "utf8");
    await chmod(fakeMambaPath, 0o755);

    // Build 1: Seatbelt blocks replacing custom/ root itself; fake micromamba plants symlink at custom/uv.
    await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      micromambaPath: fakeMambaPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { condaPackages: ["bioconda::seqtk"] },
    });

    const customStatAfterB1 = await lstat(customCacheDir);
    assert.equal(customStatAfterB1.isSymbolicLink(), false, "custom/ must remain a real directory after Build 1");
    assert.equal(customStatAfterB1.isDirectory(), true);

    // Also plant a symlink at custom/tmp (and verify Build 2 unlinks both symlinks cleanly without touching outsideTarget).
    await rm(path.join(customCacheDir, "tmp"), { recursive: true, force: true });
    await symlink(outsideTarget, path.join(customCacheDir, "tmp"));

    // Build 2: must detect/unlink symlinked custom/uv and custom/tmp without touching outsideTarget.
    await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });

    assert.equal((await lstat(path.join(customCacheDir, "uv"))).isSymbolicLink(), false);
    assert.equal((await lstat(path.join(customCacheDir, "tmp"))).isSymbolicLink(), false);
    assert.deepEqual(await readdir(outsideTarget), ["victim.txt"]);
    assert.equal(await readFile(outsideSentinel, "utf8"), "VICTIM_INTACT\n");

    // Pre-planted symlink directly at custom/ itself: host must unlink ONLY the symlink and write nothing to outsideTarget.
    await rm(customCacheDir, { recursive: true, force: true });
    await symlink(outsideTarget, customCacheDir);
    assert.equal((await lstat(customCacheDir)).isSymbolicLink(), true);

    await writeFakeUvShim({
      shimPath: fakeUvPath,
      logPath: uvLogPath,
      freezeOutput: "lifelines==0.30.0\n",
    });
    await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["lifelines"] },
    });

    const customStatAfterB3 = await lstat(customCacheDir);
    assert.equal(customStatAfterB3.isSymbolicLink(), false, "pre-planted custom/ symlink must be replaced with real dir");
    assert.equal(customStatAfterB3.isDirectory(), true);
    assert.deepEqual(await readdir(outsideTarget), ["victim.txt"]);
    assert.equal(await readFile(outsideSentinel, "utf8"), "VICTIM_INTACT\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Fable H1 + Opus M1: unsandboxed uv venv uses --no-cache, trusted-uv cache, and host temp dir, ignoring forged custom/uv cache", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-uv-venv-iso-")));
  const pythonsFolder = path.join(root, "pythons");
  const customUvDir = path.join(pythonsFolder, ".installer-cache", "custom", "uv");
  const forgedInterpreterDir = path.join(customUvDir, "interpreter-v4");
  const forgedMsgpackPath = path.join(forgedInterpreterDir, "forged.msgpack");
  const outsideDir = path.join(root, "outside-target");
  const venvEnvLogPath = path.join(root, "venv-env.log");
  const uvWrapperPath = path.join(root, "uv-venv-check.sh");

  try {
    await Promise.all([
      mkdir(forgedInterpreterDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);
    // Plant a forged/poisoned interpreter cache entry pointing at outsideDir inside installer-writable custom/uv.
    await writeFile(forgedMsgpackPath, Buffer.from(`forged-msgpack-pointing-to:${outsideDir}\0`), "binary");
    const forgedStatBefore = await stat(forgedMsgpackPath);

    const local = await resolveLocalUvAndPython312();
    const realVenvLine =
      local !== undefined
        ? `    '${local.uvPath}' "$@"
    env_dir=""
    for arg in "$@"; do env_dir="$arg"; done
    sp_dir=$(ls -d "$env_dir"/lib/python*/site-packages 2>/dev/null | head -n 1)
    if [ -n "$sp_dir" ]; then
      mkdir -p "$sp_dir/matplotlib"
      cat > "$sp_dir/matplotlib/__init__.py" << 'MPEOF'
MPEOF
      cat > "$sp_dir/matplotlib/font_manager.py" << 'MPEOF'
import os
from pathlib import Path
fontManager = object()
mpl_dir = os.environ.get("MPLCONFIGDIR")
if mpl_dir:
    Path(mpl_dir, "fontlist-v390.json").write_text('{"afmlist": [], "ttflist": []}\\n', encoding="utf-8")
MPEOF
    fi
    exit 0`
        : `    env_dir=""
    for arg in "$@"; do env_dir="$arg"; done
    mkdir -p "$env_dir/bin"
    printf '#!/bin/sh\\nif [ -n "\${MPLCONFIGDIR:-}" ]; then printf "{}" > "\${MPLCONFIGDIR}/fontlist-v390.json"; fi\\nexit 0\\n' > "$env_dir/bin/python"
    chmod 755 "$env_dir/bin/python"
    exit 0`;

    const wrapperScript = `#!/bin/sh
set -eu
case "$1" in
  venv)
    printf 'UV_CACHE_DIR=%s\\nHOME=%s\\nTMPDIR=%s\\nARGS=%s\\n' "\${UV_CACHE_DIR:-}" "\${HOME:-}" "\${TMPDIR:-}" "$*" > '${venvEnvLogPath}'
${realVenvLine}
    ;;
  pip)
    shift
    case "\${1:-}" in
      install)
        exit 0
        ;;
      freeze)
        printf 'numpy==2.2.0\\nseaborn==0.13.2\\n'
        exit 0
        ;;
    esac
    ;;
esac
exit 1
`;
    await writeFile(uvWrapperPath, wrapperScript, "utf8");
    await chmod(uvWrapperPath, 0o755);

    const env = await ensureV2PythonEnv({
      uvPath: uvWrapperPath,
      pythonsFolder,
      basePythonPath: local?.basePythonPath ?? "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });

    const realPythonsFolder = await realpath(pythonsFolder);
    const expectedTrustedUv = path.join(realPythonsFolder, ".installer-cache", "trusted-uv");
    const expectedCustomRoot = path.join(realPythonsFolder, ".installer-cache", "custom");
    const venvLog = await readFile(venvEnvLogPath, "utf8");

    assert.match(venvLog, new RegExp(`^UV_CACHE_DIR=${expectedTrustedUv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.match(venvLog, /^ARGS=venv --no-cache --python /m);
    const homeLine = /^HOME=(.*)$/m.exec(venvLog)?.[1] ?? "";
    const tmpdirLine = /^TMPDIR=(.*)$/m.exec(venvLog)?.[1] ?? "";
    assert.ok(homeLine.length > 0 && !homeLine.startsWith(expectedCustomRoot), `venv HOME must not be in custom/: ${homeLine}`);
    assert.ok(tmpdirLine.length > 0 && !tmpdirLine.startsWith(expectedCustomRoot), `venv TMPDIR must not be in custom/: ${tmpdirLine}`);

    // Forged cache entry in custom/uv must not cause any write outside envDir.
    assert.deepEqual(await readdir(outsideDir), []);
    const forgedStatAfter = await stat(forgedMsgpackPath);
    assert.equal(forgedStatAfter.size, forgedStatBefore.size);
    assert.ok((await stat(env.pythonPath)).isFile());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Astra H3: macOS custom installer sandbox blocks reads of both boardsFolder and concurrent V2_CHECK_RUNS_TEMP_SUBDIR CSVs", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-check-runs-deny-")));
  const pythonsFolder = path.join(root, "pythons");
  const envDir = path.join(pythonsFolder, "v2-custom-0123456789abcdef");
  const customCacheRoot = path.join(pythonsFolder, ".installer-cache", "custom");
  const boardsFolder = path.join(root, "boards");
  const boardSecretCsv = path.join(boardsFolder, "board-secret.csv");
  const checkRunTempParent = path.join(tmpdir(), V2_CHECK_RUNS_TEMP_SUBDIR);
  const checkRunTempDir = path.join(checkRunTempParent, `deep-dive-check-test-${process.pid}-${Date.now()}`);
  const checkSecretCsvRaw = path.join(checkRunTempDir, "sources", "secret.csv");

  try {
    await Promise.all([
      mkdir(envDir, { recursive: true }),
      mkdir(customCacheRoot, { recursive: true }),
      mkdir(boardsFolder, { recursive: true }),
      mkdir(path.dirname(checkSecretCsvRaw), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(boardSecretCsv, "id,secret\n1,board-val\n", "utf8"),
      writeFile(checkSecretCsvRaw, "id,secret\n1,check-temp-val\n", "utf8"),
    ]);
    const checkSecretCsvReal = await realpath(checkSecretCsvRaw);

    const cmd = buildSandboxedInstallerCommand({
      sandboxMode: "os",
      realEnvDir: envDir,
      realInstallerCacheFolder: customCacheRoot,
      realPythonsFolder: pythonsFolder,
      uvPath: "/usr/local/bin/uv",
      boardsFolder,
      platform: "darwin",
      command: "/usr/local/bin/uv",
      args: ["pip", "install", "seaborn"],
    });
    assert.equal(cmd.command, "/usr/bin/sandbox-exec");
    assert.match(cmd.args[1]!, /\(deny file-read\* \(subpath \(param "BOARDS_DENY"\)\)\)/);
    assert.match(cmd.args[1]!, /\(deny file-read\* \(subpath \(param "CHECK_RUNS_DENY_0"\)\)\)/);
    assert.ok(
      cmd.args.some((arg) => arg.startsWith("CHECK_RUNS_DENY_") && arg.endsWith(`/${V2_CHECK_RUNS_TEMP_SUBDIR}`)),
      `Expected CHECK_RUNS_DENY_* param ending with /${V2_CHECK_RUNS_TEMP_SUBDIR}: ${cmd.args.join(" ")}`,
    );

    if (process.platform === "darwin") {
      const readLeakLog = path.join(customCacheRoot, "read-leak.log");
      const fakeUvPath = path.join(root, "fake-uv-read-check-temp.sh");
      const script = `#!/bin/sh
set -eu
case "$1" in
  venv)
    env_dir=""
    for arg in "$@"; do env_dir="$arg"; done
    mkdir -p "$env_dir/bin"
    printf '#!/bin/sh\\nif [ -n "\${MPLCONFIGDIR:-}" ]; then printf "{}" > "\${MPLCONFIGDIR}/fontlist-v390.json"; fi\\nexit 0\\n' > "$env_dir/bin/python"
    chmod 755 "$env_dir/bin/python"
    exit 0
    ;;
  pip)
    shift
    case "\${1:-}" in
      install)
        if cat '${boardSecretCsv}' >/dev/null 2>&1; then
          echo "BOARD_CSV_READ" > '${readLeakLog}'
          exit 45
        fi
        if cat '${checkSecretCsvRaw}' >/dev/null 2>&1; then
          echo "CHECK_RAW_CSV_READ" > '${readLeakLog}'
          exit 46
        fi
        if cat '${checkSecretCsvReal}' >/dev/null 2>&1; then
          echo "CHECK_REAL_CSV_READ" > '${readLeakLog}'
          exit 47
        fi
        exit 0
        ;;
      freeze)
        printf 'numpy==2.2.0\\n'
        exit 0
        ;;
    esac
    ;;
esac
exit 1
`;
      await writeFile(fakeUvPath, script, "utf8");
      await chmod(fakeUvPath, 0o755);

      await ensureV2PythonEnv({
        uvPath: fakeUvPath,
        pythonsFolder,
        boardsFolder,
        basePythonPath: "/usr/bin/python3",
        envSpec: { pipPackages: ["seaborn>=0.13"] },
      });
      await assert.rejects(() => stat(readLeakLog), /ENOENT/);
    }
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(checkRunTempDir, { recursive: true, force: true }),
    ]);
  }
});

test("Astra H5: cached custom env missing, tampered, or symlinked snapshot triggers clean rebuild", async () => {
  assert.equal(RESOLVED_REQUIREMENTS_LOCK_FILE, "resolved-requirements.lock.txt");
  assert.equal(CONDA_ENVIRONMENT_FILE, "conda-environment.yml");

  const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-h5-revalidate-")));
  const pythonsFolder = path.join(root, "pythons");
  const customCacheDir = path.join(pythonsFolder, ".installer-cache", "custom");
  const uvLogPath = path.join(customCacheDir, "uv.log");
  const mambaLogPath = path.join(customCacheDir, "micromamba.log");
  const fakeUvPath = path.join(root, "fake-uv.sh");
  const fakeMambaPath = path.join(root, "fake-mamba.sh");
  const decoyFile = path.join(root, "decoy-lock.txt");
  const decoyMplDir = path.join(root, "decoy-mpl");

  try {
    await Promise.all([
      mkdir(customCacheDir, { recursive: true }),
      mkdir(decoyMplDir, { recursive: true }),
    ]);

    const freezeOutput = "numpy==2.2.0\nseaborn==0.13.2\n";
    const condaExportYaml = "name: v2-custom\ndependencies:\n  - python=3.12.8\n  - seqtk=1.4\n";
    await Promise.all([
      writeFile(decoyFile, freezeOutput, "utf8"),
      writeFakeUvShim({ shimPath: fakeUvPath, logPath: uvLogPath, freezeOutput }),
      writeFakeMicromambaShim({ shimPath: fakeMambaPath, logPath: mambaLogPath, exportYaml: condaExportYaml }),
    ]);

    // 1. Build a pip-only custom env.
    const pipEnv = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });
    const readUvCount = async () =>
      (await readFile(uvLogPath, "utf8")).trim().split("\n").filter(Boolean).length;
    const countAfterFirst = await readUvCount();
    assert.equal(countAfterFirst, 4);

    // 2. Delete resolved-requirements.lock.txt while keeping .ready -> MUST rebuild and restore valid snapshot.
    await rm(pipEnv.resolvedLockPath!, { force: true });
    const rebuiltMissing = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });
    assert.equal(await readUvCount(), countAfterFirst + 4, "Expected rebuild when resolved lockfile is missing");
    assert.deepEqual(rebuiltMissing, pipEnv);
    assert.equal(await readFile(rebuiltMissing.resolvedLockPath!, "utf8"), freezeOutput);

    // 3. Tamper with resolved-requirements.lock.txt while keeping .ready -> hash mismatch MUST trigger rebuild.
    await writeFile(pipEnv.resolvedLockPath!, "numpy==2.2.0\nevilpkg==9.9.9\n", "utf8");
    const rebuiltTampered = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });
    assert.equal(await readUvCount(), countAfterFirst + 8, "Expected rebuild when resolved lockfile hash mismatches .ready");
    assert.deepEqual(rebuiltTampered, pipEnv);
    assert.equal(await readFile(rebuiltTampered.resolvedLockPath!, "utf8"), freezeOutput);

    // 4. Replace resolved-requirements.lock.txt with a symlink (even with identical content!) -> MUST reject & rebuild.
    await rm(pipEnv.resolvedLockPath!, { force: true });
    await symlink(decoyFile, pipEnv.resolvedLockPath!);
    const rebuiltSymlink = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });
    assert.equal(await readUvCount(), countAfterFirst + 12, "Expected rebuild when resolved lockfile is a symlink");
    assert.equal((await lstat(rebuiltSymlink.resolvedLockPath!)).isSymbolicLink(), false);

    // 5. Replace mplCacheDir with a symlink -> MUST reject & rebuild.
    await rm(pipEnv.mplCacheDir, { recursive: true, force: true });
    await symlink(decoyMplDir, pipEnv.mplCacheDir);
    const rebuiltMpl = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { pipPackages: ["seaborn>=0.13"] },
    });
    assert.equal(await readUvCount(), countAfterFirst + 16, "Expected rebuild when mplCacheDir is a symlink");
    assert.equal((await lstat(rebuiltMpl.mplCacheDir)).isSymbolicLink(), false);

    // 6. Conda custom env: tamper with conda-environment.yml while keeping .ready -> MUST rebuild via micromamba.
    const condaEnv = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      micromambaPath: fakeMambaPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { condaPackages: ["bioconda::seqtk"] },
    });
    const readMambaCount = async () =>
      (await readFile(mambaLogPath, "utf8")).trim().split("\n").filter(Boolean).length;
    const mambaAfterFirst = await readMambaCount();
    assert.equal(mambaAfterFirst, 2);

    await writeFile(condaEnv.condaEnvPath!, "name: tampered\ndependencies:\n  - evil=1.0\n", "utf8");
    const rebuiltConda = await ensureV2PythonEnv({
      uvPath: fakeUvPath,
      micromambaPath: fakeMambaPath,
      pythonsFolder,
      basePythonPath: "/usr/bin/python3",
      envSpec: { condaPackages: ["bioconda::seqtk"] },
    });
    assert.equal(await readMambaCount(), mambaAfterFirst + 2, "Expected rebuild when conda-environment.yml is tampered");
    assert.deepEqual(rebuiltConda, condaEnv);
    assert.equal(await readFile(rebuiltConda.condaEnvPath!, "utf8"), condaExportYaml);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "ensureV2PythonEnv builds locked env once, hits .ready fast path, rebuilds incomplete dir, and runs real sandboxed pandas+matplotlib check",
  { timeout: 420_000 },
  async (t) => {
    const local = await resolveLocalUvAndPython312();
    if (!local) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        assert.fail("uv and Python 3.12 are required when REQUIRE_UI_TESTS=1 (npm run check)");
      }
      t.skip("uv and Python 3.12 are required for real v2 Python environment test");
      return;
    }

    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-v2-pyenv-"));
    const pythonsFolder = path.join(root, "pythons");
    const packageCacheFolder = path.join(root, "package-cache");
    const sharedInstallerCache = path.join(tmpdir(), "deep-dive-v2-test-installer-cache");
    await mkdir(sharedInstallerCache, { recursive: true });
    const projectDir = path.join(root, "project");
    const uvCountFile = path.join(root, "uv-invocations.log");
    const countingUvWrapper = path.join(root, "uv-wrapper.sh");

    try {
      await writeFile(
        countingUvWrapper,
        `#!/bin/sh\necho "UV_CACHE_DIR=\${UV_CACHE_DIR:-} | $*" >> "${uvCountFile}"\nexec "${local.uvPath}" "$@"\n`,
        "utf8",
      );
      await chmod(countingUvWrapper, 0o755);

      // 1. Concurrent callers for the same envDir share one single build.
      const [envA, envB] = await Promise.all([
        ensureV2PythonEnv({
          uvPath: countingUvWrapper,
          pythonsFolder,
          packageCacheFolder,
          installerCacheFolder: sharedInstallerCache,
          basePythonPath: local.basePythonPath,
          signal: t.signal,
        }),
        ensureV2PythonEnv({
          uvPath: countingUvWrapper,
          pythonsFolder,
          packageCacheFolder,
          installerCacheFolder: sharedInstallerCache,
          basePythonPath: local.basePythonPath,
          signal: t.signal,
        }),
      ]);

      const realPythonsFolder = await realpath(pythonsFolder);
      const realSharedCache = await realpath(sharedInstallerCache);
      const metaDirA = path.join(realPythonsFolder, ".env-meta", path.basename(envA.envDir));
      assert.deepEqual(envA, envB);
      assert.match(envA.envLockHash, /^[0-9a-f]{16}$/);
      assert.equal(path.basename(envA.envDir), `v2-env-${envA.envLockHash}`);
      assert.ok((await stat(path.join(metaDirA, ".ready"))).isFile());
      assert.ok((await stat(envA.pythonPath)).isFile());

      const mplCacheFiles = await readdir(envA.mplCacheDir);
      assert.ok(
        mplCacheFiles.some((name) => /^fontlist.*\.json$/i.test(name)),
        `Expected pre-warmed fontlist JSON in ${envA.mplCacheDir}, found: ${mplCacheFiles.join(", ")}`,
      );

      const expectedUvCache = path.join(realSharedCache, "trusted-uv");
      const initialUvLines = (await readFile(uvCountFile, "utf8")).trim().split("\n").filter(Boolean);
      // Exactly 2 uv calls total (1 venv + 1 pip install) despite 2 concurrent callers!
      assert.equal(initialUvLines.length, 2, `Expected 2 uv invocations, got: ${initialUvLines.join(" | ")}`);
      assert.ok(initialUvLines[0]!.startsWith(`UV_CACHE_DIR=${expectedUvCache} | `));
      assert.ok(initialUvLines[1]!.startsWith(`UV_CACHE_DIR=${expectedUvCache} | `));
      assert.match(initialUvLines[1]!, /--require-hashes/);

      // 2. Fast path: second call returns immediately without calling uv at all!
      const fastEnv = await ensureV2PythonEnv({
        uvPath: path.join(root, "nonexistent-uv-must-not-run"),
        pythonsFolder,
        packageCacheFolder,
        installerCacheFolder: sharedInstallerCache,
        basePythonPath: local.basePythonPath,
        signal: t.signal,
      });
      assert.deepEqual(fastEnv, envA);

      // 3. Real OS-sandboxed data check importing the 7-package scientific stack + deep_dive_plot_style.mplstyle.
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
import sklearn
import statsmodels.api as sm
import Bio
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
    assert sklearn.__version__ and sm.__name__ and Bio.__version__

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
      await rm(path.join(metaDirA, ".ready"), { force: true });
      const sentinelFile = path.join(envA.envDir, "corrupted-leftover.txt");
      await writeFile(sentinelFile, "stale\n", "utf8");

      const rebuilt = await ensureV2PythonEnv({
        uvPath: countingUvWrapper,
        pythonsFolder,
        packageCacheFolder,
        installerCacheFolder: sharedInstallerCache,
        basePythonPath: local.basePythonPath,
        signal: t.signal,
      });
      assert.deepEqual(rebuilt, envA);
      assert.ok((await stat(path.join(metaDirA, ".ready"))).isFile());
      await assert.rejects(() => stat(sentinelFile), /ENOENT/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "real micromamba + real uv builds bioconda::seqtk custom env, exports conda-environment.yml, and runs seqtk in OS sandbox",
  { timeout: 420_000 },
  async (t) => {
    const local = await resolveLocalUvAndPython312();
    if (!local) {
      if (process.env.REQUIRE_UI_TESTS === "1") {
        assert.fail("uv and Python 3.12 are required when REQUIRE_UI_TESTS=1 (npm run check)");
      }
      t.skip("uv and Python 3.12 are required for real micromamba + uv integration test");
      return;
    }

    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-v2-conda-real-")));
    const pythonsFolder = path.join(root, "pythons");
    const sharedInstallerCache = path.join(tmpdir(), "deep-dive-v2-test-installer-cache");
    await mkdir(sharedInstallerCache, { recursive: true });
    const projectDir = path.join(root, "project");

    try {
      const env = await ensureV2PythonEnv({
        uvPath: local.uvPath,
        pythonsFolder,
        installerCacheFolder: sharedInstallerCache,
        basePythonPath: local.basePythonPath,
        envSpec: { condaPackages: ["bioconda::seqtk"] },
        signal: t.signal,
      });

      const realPythonsFolder = await realpath(pythonsFolder);
      const realSharedCache = await realpath(sharedInstallerCache);
      const expectedMetaDir = path.join(realPythonsFolder, ".env-meta", path.basename(env.envDir));
      assert.equal(env.condaEnvPath, path.join(expectedMetaDir, "conda-environment.yml"));
      assert.equal(env.resolvedLockPath, path.join(expectedMetaDir, "resolved-requirements.lock.txt"));
      assert.equal(env.mplCacheDir, path.join(expectedMetaDir, "mpl-cache"));
      assert.ok(env.resolvedPackages, "Expected resolvedPackages for conda custom env");

      const condaYaml = await readFile(env.condaEnvPath!, "utf8");
      assert.match(condaYaml, /\bdependencies:/);
      assert.match(condaYaml, /seqtk=/);
      assert.doesNotMatch(condaYaml, /^prefix:/m);

      // Astra H4: verify --always-copy prevents ANY hard-links between envDir and custom/micromamba/pkgs.
      const collectRegularFileInodes = async (dir: string): Promise<Map<string, string>> => {
        const inodes = new Map<string, string>();
        const stack = [dir];
        while (stack.length > 0) {
          const current = stack.pop()!;
          const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            const info = await lstat(fullPath);
            if (info.isSymbolicLink()) continue;
            if (info.isDirectory()) {
              stack.push(fullPath);
            } else if (info.isFile()) {
              inodes.set(`${info.dev}:${info.ino}`, fullPath);
            }
          }
        }
        return inodes;
      };
      const pkgsDir = path.join(realSharedCache, "custom", "micromamba", "pkgs");
      const [pkgsInodes, envInodes] = await Promise.all([
        collectRegularFileInodes(pkgsDir),
        collectRegularFileInodes(env.envDir),
      ]);
      assert.ok(pkgsInodes.size > 0, `Expected extracted package cache files in ${pkgsDir}`);
      assert.ok(envInodes.size > 0, `Expected regular files in ${env.envDir}`);
      const sharedInodes: string[] = [];
      for (const [inodeKey, envFilePath] of envInodes) {
        const cachedFilePath = pkgsInodes.get(inodeKey);
        if (cachedFilePath !== undefined) {
          sharedInodes.push(`${envFilePath} <-> ${cachedFilePath}`);
        }
      }
      assert.deepEqual(
        sharedInodes,
        [],
        `Expected zero hard-linked inodes between envDir and micromamba pkgs cache, found: ${sharedInodes.slice(0, 5).join("; ")}`,
      );

      assert.ok(
        env.resolvedPackages!.some((pkg) => pkg.startsWith("conda:seqtk=")),
        `Expected resolvedPackages to contain conda:seqtk=..., got: ${env.resolvedPackages!.slice(0, 20).join(", ")}`,
      );
      assert.ok(
        env.resolvedPackages!.every((pkg) => !/\s@\s+file:\/\//i.test(pkg)),
        "Expected resolvedPackages to exclude @ file:/// local build URIs",
      );

      // Run a real OS-sandboxed Python check that invokes `seqtk` from PATH on a FASTA input.
      const now = "2026-12-22T12:00:00.000Z";
      await mkdir(path.join(projectDir, "sources"), { recursive: true });
      const fastaPath = path.join(projectDir, "sources", "sample.fa");
      await writeFile(fastaPath, ">seq1\nACGTACGTNN\n>seq2\nGGGGCCCC\n", "utf8");
      const fastaHash = await sha256File(fastaPath);

      const seqtkScript = `import argparse
import json
import subprocess
from pathlib import Path

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--params", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    proc = subprocess.run(
        ["seqtk", "comp", str(Path("sources") / "sample.fa")],
        check=True,
        capture_output=True,
        text=True,
    )
    rows = [line.split("\\t") for line in proc.stdout.strip().splitlines() if line.strip()]
    assert len(rows) == 2, f"Expected 2 FASTA rows from seqtk comp, got: {proc.stdout!r}"
    total_len = sum(int(row[1]) for row in rows)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "verdict": "supports" if total_len == 18 else "contradicts",
        "summary": f"seqtk comp processed {len(rows)} sequences totaling {total_len} bp.",
        "metrics": {"seq_count": len(rows), "total_bp": total_len},
    }
    (out_dir / "result.json").write_text(json.dumps(payload, indent=2) + "\\n", encoding="utf-8")

if __name__ == "__main__":
    main()
`;

      const check: Check = {
        id: "chk-seqtk",
        kind: "data",
        title: "Real seqtk conda CLI check",
        role: "control",
        verdict: "inconclusive",
        summary: "Not run yet.",
        dataUnit: {
          unitKind: "global",
          unitColumn: "seq_id",
          unitIds: ["seq1", "seq2"],
          inputHashes: [fastaHash],
          derivedFromHashes: [],
          cohortIds: ["fasta-1"],
          rowFingerprintCounts: {},
        },
        declaredInputs: ["sample.fa"],
        scriptPath: "checks/chk-seqtk/script.py",
        paramsPath: "checks/chk-seqtk/params.json",
        outDir: "checks/chk-seqtk/out",
        environment: { condaPackages: ["bioconda::seqtk"] },
        authoredBy: { actor: "agent" },
        createdAt: now,
      };
      const claim: Claim = {
        id: "clm-seqtk",
        text: "Sample FASTA contains {{chk-seqtk:total_bp}} bp.",
        evidence: [{ checkId: "chk-seqtk", role: "control" }],
        authoredBy: { actor: "scientist" },
        createdAt: now,
        updatedAt: now,
      };

      await createProjectFolder(projectDir, {
        id: "proj-seqtk",
        title: "Real Conda Seqtk Test",
        question: "Does seqtk run from PATH inside the OS sandbox?",
        claims: [claim],
        checks: { [check.id]: check },
        createdAt: now,
        updatedAt: now,
      });
      await writeCheckFiles(projectDir, check, { script: seqtkScript, params: {} });

      const ran = await runSandboxedDataCheck(projectDir, check.id, {
        pythonCommand: env.pythonPath,
        pythonsFolder,
        envLockHash: env.envLockHash,
        mplCacheDir: env.mplCacheDir,
        resolvedPackages: env.resolvedPackages,
        ...(env.resolvedLockPath !== undefined ? { resolvedLockPath: env.resolvedLockPath } : {}),
        ...(env.condaEnvPath !== undefined ? { condaEnvPath: env.condaEnvPath } : {}),
      });
      assert.equal(
        ran.check.verdict,
        "supports",
        `Sandboxed seqtk check failed: ${ran.check.summary}\nstderr=${ran.check.lastRun?.stderrTail ?? ""}`,
      );
      assert.equal(ran.check.result?.metrics.total_bp, 18);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
