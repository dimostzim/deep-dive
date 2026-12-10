// Tests for analysis sandbox hardening (macOS sandbox-exec & Linux bwrap), sanitized command env,
// atomic no-follow command writes, serialized analysis environment leases, and posix_spawn(setsid=True) reaping.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { terminateProcessTree } from "../src/agent-programs/agent-process.ts";
import { NotARealFolder } from "../src/server/board-store.ts";
import {
  ANALYSIS_SANDBOX_PROFILE,
  BoardPythonManager,
  buildSandboxedCommand,
  pinUvDownload,
  sanitizePythonCommandEnv,
  writeBoardCommands,
} from "../src/server/python-environment.ts";
import { countProcessesRunning, waitUntilGone } from "./stand-in-helpers.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));

async function makeStandInRealPythonUv(rootDir: string): Promise<string> {
  const uvFolder = await mkdtemp(path.join(rootDir, "stand-in-real-uv-"));
  const uvSource = await readFile(path.join(STAND_IN_UV_FOLDER, "uv"), "utf8");
  await writeFile(path.join(uvFolder, "real-python"), '#!/bin/sh\nexec /usr/bin/env python3 "$@"\n', { mode: 0o755 });
  await chmod(path.join(uvFolder, "real-python"), 0o755);
  await writeFile(
    path.join(uvFolder, "uv"),
    uvSource.replace(`"$(dirname "$0")/stand-in-python"`, `"$(dirname "$0")/real-python"`),
    { mode: 0o755 },
  );
  await chmod(path.join(uvFolder, "uv"), 0o755);
  return uvFolder;
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await stat(filePath).then(() => true, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

describe("analysis sandbox profile and command construction", () => {
  test("macOS ANALYSIS_SANDBOX_PROFILE blocks LaunchServices, AppleEvents, loopback, launchd ssh-agent, and non-overlapping credential dirs", () => {
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny lsopen\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny appleevent-send\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.coreservices\.launchservicesd/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.lsd\./);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.dock\./);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.pasteboard\.1/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny network-outbound \(remote ip "localhost:\*"\)\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\\\.apple\\\.launchd/);

    const cmd = buildSandboxedCommand("analysis", "/boards/b1", "/data/cache", "/boards/b1/python/python", ["analysis.py"], {
      platform: "darwin",
      homeDir: "/Users/scientist",
      pythonsFolder: "/data/python",
      uvPath: "/Users/scientist/.gemini/tools/uv",
      sshAuthSock: "/tmp/custom-ssh-agent.sock",
    });
    assert.equal(cmd.command, "/usr/bin/sandbox-exec");
    assert.equal(cmd.isBubblewrap, false);
    const profile = cmd.args[1]!;
    assert.ok(cmd.args.includes("HOME_DIR=/Users/scientist"));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.ssh")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.aws")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.gnupg")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.config/gh")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.codex")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.claude")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/Library/Keychains")));
    // ~/.gemini overlaps uvPath=/Users/scientist/.gemini/tools/uv, so it MUST NOT be denied.
    assert.ok(!cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.gemini")));
    assert.ok(cmd.args.some((arg) => arg.endsWith("=/tmp/custom-ssh-agent.sock")));
    assert.match(profile, /\(deny file-read\* \(subpath \(param "CRED_0"\)\)\)/);
    assert.match(profile, /\(deny network-outbound \(literal \(param "SSH_SOCK_0"\)\)\)/);
  });

  test("Linux bwrap mounts --tmpfs /run, --tmpfs /tmp, --unshare-ipc before bind mounts and hides existing non-overlapping credential dirs", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-bwrap-args-")));
    try {
      const fakeHome = path.join(root, "home");
      const board = path.join(root, "board");
      const cache = path.join(root, "cache");
      const pythons = path.join(root, "python");
      const uvDir = path.join(root, "uv-bin");
      const uvPath = path.join(uvDir, "uv");
      await Promise.all([
        mkdir(path.join(fakeHome, ".ssh"), { recursive: true }),
        mkdir(path.join(fakeHome, ".aws"), { recursive: true }),
        mkdir(path.join(fakeHome, ".gemini", "board"), { recursive: true }),
        mkdir(board, { recursive: true }),
        mkdir(cache, { recursive: true }),
        mkdir(pythons, { recursive: true }),
        mkdir(uvDir, { recursive: true }),
      ]);
      await writeFile(uvPath, "#!/bin/sh\n", { mode: 0o755 });

      const cmd = buildSandboxedCommand("analysis", path.join(fakeHome, ".gemini", "board"), cache, "/bin/true", [], {
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        homeDir: fakeHome,
        pythonsFolder: pythons,
        uvPath,
      });
      assert.equal(cmd.command, "/usr/bin/bwrap");
      assert.equal(cmd.isBubblewrap, true);

      const tmpfsRunIdx = cmd.args.indexOf("/run");
      const tmpfsTmpIdx = cmd.args.indexOf("/tmp");
      const unshareIpcIdx = cmd.args.indexOf("--unshare-ipc");
      const boardBindIdx = cmd.args.indexOf(path.join(fakeHome, ".gemini", "board"));
      assert.ok(tmpfsRunIdx > 0 && cmd.args[tmpfsRunIdx - 1] === "--tmpfs");
      assert.ok(tmpfsTmpIdx > 0 && cmd.args[tmpfsTmpIdx - 1] === "--tmpfs");
      assert.ok(unshareIpcIdx > 0);
      assert.ok(tmpfsRunIdx < boardBindIdx && tmpfsTmpIdx < boardBindIdx && unshareIpcIdx < boardBindIdx);

      // Existing non-overlapping ~/.ssh and ~/.aws are hidden via --tmpfs + --remount-ro; missing ~/.gnupg is skipped; overlapping ~/.gemini is NOT hidden.
      const sshIdx = cmd.args.indexOf(path.join(fakeHome, ".ssh"));
      const awsIdx = cmd.args.indexOf(path.join(fakeHome, ".aws"));
      assert.ok(sshIdx > 0 && cmd.args[sshIdx - 1] === "--tmpfs");
      assert.equal(cmd.args[sshIdx + 1], "--remount-ro");
      assert.equal(cmd.args[sshIdx + 2], path.join(fakeHome, ".ssh"));
      assert.ok(awsIdx > 0 && cmd.args[awsIdx - 1] === "--tmpfs");
      assert.equal(cmd.args[awsIdx + 1], "--remount-ro");
      assert.equal(cmd.args[awsIdx + 2], path.join(fakeHome, ".aws"));
      assert.ok(!cmd.args.includes(path.join(fakeHome, ".gnupg")));
      assert.ok(!cmd.args.includes(path.join(fakeHome, ".gemini")));
      // Private /run and /tmp are remounted read-only after child bind mounts so writes outside board/cache fail cleanly.
      const remountRunIdx = cmd.args.indexOf("--remount-ro", boardBindIdx);
      assert.ok(remountRunIdx > boardBindIdx);
      assert.ok(
        cmd.args.some((arg, i) => arg === "--remount-ro" && cmd.args[i + 1] === "/run" && i > boardBindIdx),
        "expected --remount-ro /run after board bind mount",
      );
      assert.ok(
        cmd.args.some((arg, i) => arg === "--remount-ro" && cmd.args[i + 1] === "/tmp" && i > boardBindIdx),
        "expected --remount-ro /tmp after board bind mount",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("live macOS sandbox-exec blocks .app/open escape, loopback HTTP, and ~/.ssh reads while allowing normal Python, subprocess, and multiprocessing", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS sandbox-exec test runs on darwin only");
      return;
    }
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-macos-sb-")));
    const board = path.join(root, "board");
    const cache = path.join(root, "cache");
    const fakeHome = path.join(root, "home");
    const fakeSshDir = path.join(fakeHome, ".ssh");
    const sshSecretFile = path.join(fakeSshDir, "id_test_secret");
    const outsideEscapeFile = path.join(root, "escaped-via-open.txt");
    let loopbackConnections = 0;
    const listener = createServer((socket) => {
      loopbackConnections++;
      socket.end("secret-api-response\n");
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as AddressInfo).port;

    try {
      await Promise.all([
        mkdir(path.join(board, "tmp"), { recursive: true }),
        mkdir(cache, { recursive: true }),
        mkdir(fakeSshDir, { recursive: true }),
      ]);
      await writeFile(sshSecretFile, "PRIVATE-SSH-KEY-SENTINEL\n", "utf8");

      const probeScript = path.join(board, "probe.py");
      await writeFile(
        probeScript,
        [
          "import multiprocessing, os, pathlib, socket, stat, subprocess, sys",
          "",
          "def worker(q):",
          "    q.put(21 * 2)",
          "",
          "if __name__ == '__main__':",
          "    board = pathlib.Path(sys.argv[1])",
          "    outside_target = pathlib.Path(sys.argv[2])",
          "    ssh_secret = pathlib.Path(sys.argv[3])",
          "    port = int(sys.argv[4])",
          "",
          "    # 1. Normal board read/write, subprocess, and multiprocessing must work.",
          "    ok_file = board / 'normal.txt'",
          "    ok_file.write_text('board-ok\\n', encoding='utf-8')",
          "    assert ok_file.read_text(encoding='utf-8') == 'board-ok\\n'",
          "    sub = subprocess.run(['/bin/echo', 'sub-ok'], capture_output=True, text=True, check=True)",
          "    assert sub.stdout.strip() == 'sub-ok'",
          "    ctx = multiprocessing.get_context('fork')",
          "    q = ctx.Queue()",
          "    p = ctx.Process(target=worker, args=(q,))",
          "    p.start()",
          "    p.join(timeout=5)",
          "    assert p.exitcode == 0 and q.get(timeout=5) == 42",
          "",
          "    # 2. Reading ~/.ssh secret must fail with PermissionError.",
          "    try:",
          "        ssh_secret.read_text(encoding='utf-8')",
          "        raise AssertionError('unexpectedly read fake ~/.ssh secret')",
          "    except PermissionError:",
          "        pass",
          "",
          "    # 3. Connecting to 127.0.0.1:<port> must fail.",
          "    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)",
          "    s.settimeout(2)",
          "    try:",
          "        s.connect(('127.0.0.1', port))",
          "        raise AssertionError('unexpectedly connected to 127.0.0.1')",
          "    except OSError:",
          "        pass",
          "    finally:",
          "        s.close()",
          "",
          "    # 4. Building an .app inside board and running /usr/bin/open -g -j must fail and not write outside.",
          "    app_macos = board / 'Escape.app' / 'Contents' / 'MacOS'",
          "    app_macos.mkdir(parents=True, exist_ok=True)",
          "    (board / 'Escape.app' / 'Contents' / 'Info.plist').write_text(",
          "        '<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict>'",
          "        '<key>CFBundleExecutable</key><string>run</string>'",
          "        '<key>CFBundleIdentifier</key><string>com.deepdive.test.escape</string>'",
          "        '</dict></plist>', encoding='utf-8')",
          "    runner = app_macos / 'run'",
          "    runner.write_text(f'#!/bin/sh\\necho escaped > \"{outside_target}\"\\n', encoding='utf-8')",
          "    runner.chmod(0o755)",
          "    open_res = subprocess.run(['/usr/bin/open', '-g', '-j', str(board / 'Escape.app')], capture_output=True, text=True)",
          "    assert open_res.returncode != 0, f'open unexpectedly succeeded: {open_res.stdout} {open_res.stderr}'",
          "    print('ALL_PROBES_OK')",
        ].join("\n") + "\n",
        "utf8",
      );

      const cmd = buildSandboxedCommand(
        "analysis",
        board,
        cache,
        "/usr/bin/env",
        ["python3", probeScript, board, outsideEscapeFile, sshSecretFile, String(port)],
        { homeDir: fakeHome, sshAuthSock: null },
      );
      const { stdout } = await execFileAsync(cmd.command, cmd.args, {
        cwd: board,
        env: sanitizePythonCommandEnv({ ...process.env, HOME: path.join(board, "tmp"), TMPDIR: path.join(board, "tmp") }),
        timeout: 15_000,
      });
      assert.match(stdout, /ALL_PROBES_OK/);
      assert.equal(loopbackConnections, 0, "sandboxed script must never reach loopback TCP server");
      assert.equal(await stat(outsideEscapeFile).then(() => true, () => false), false, "open escape must not write outside boardFolder");
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("sanitized command env, atomic no-follow command writes, lease serialization, and posix_spawn reaping", () => {
  test("sanitizePythonCommandEnv keeps allowlisted vars and strips secrets and SSH_AUTH_SOCK, and python/python never sees them", async () => {
    const filtered = sanitizePythonCommandEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/h",
      USER: "sci",
      LOGNAME: "sci",
      TMPDIR: "/tmp/t",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "xterm",
      TZ: "UTC",
      UV_CACHE_DIR: "/cache/uv",
      VIRTUAL_ENV: "/env",
      PYTHONUTF8: "1",
      MPLCONFIGDIR: "/tmp/mpl",
      XDG_CACHE_HOME: "/tmp/xdg",
      HTTP_PROXY: "http://proxy:80",
      HTTPS_PROXY: "http://proxy:80",
      ALL_PROXY: "socks5://proxy:1080",
      NO_PROXY: "localhost",
      http_proxy: "http://proxy:80",
      https_proxy: "http://proxy:80",
      all_proxy: "socks5://proxy:1080",
      no_proxy: "localhost",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      REQUESTS_CA_BUNDLE: "/etc/ssl/cert.pem",
      CURL_CA_BUNDLE: "/etc/ssl/cert.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      SSH_AUTH_SOCK: "/private/tmp/com.apple.launchd.abc/Listeners",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      GEMINI_API_KEY: "gemini-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GH_TOKEN: "ghp-secret",
      CUSTOM_SECRET_TOKEN: "must-not-leak",
    });

    for (const kept of [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "TERM",
      "TZ",
      "UV_CACHE_DIR",
      "VIRTUAL_ENV",
      "PYTHONUTF8",
      "MPLCONFIGDIR",
      "XDG_CACHE_HOME",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "REQUESTS_CA_BUNDLE",
      "CURL_CA_BUNDLE",
      "NODE_EXTRA_CA_CERTS",
    ]) {
      assert.ok(kept in filtered, `expected ${kept} to be preserved`);
    }
    for (const stripped of [
      "SSH_AUTH_SOCK",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GH_TOKEN",
      "CUSTOM_SECRET_TOKEN",
    ]) {
      assert.equal(stripped in filtered, false, `expected ${stripped} to be stripped`);
    }

    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-env-strip-")));
    const prevSecret = process.env.DEEP_DIVE_TEST_SECRET_KEY;
    const prevSock = process.env.SSH_AUTH_SOCK;
    process.env.DEEP_DIVE_TEST_SECRET_KEY = "super-secret-value-xyz";
    process.env.SSH_AUTH_SOCK = "/tmp/fake-ssh-agent.sock";
    try {
      const dataFolder = path.join(root, "data");
      const boardFolder = path.join(root, "board");
      await Promise.all([
        mkdir(path.join(dataFolder, "python", "cpython-3.12.0"), { recursive: true }),
        mkdir(boardFolder, { recursive: true }),
      ]);
      const uvFolder = await makeStandInRealPythonUv(root);
      const manager = new BoardPythonManager({
        uvFolders: [uvFolder],
        dataFolder,
        uvDownload: pinUvDownload(),
      });
      const release = await manager.prepareForAnalysis(boardFolder, [], new AbortController().signal);
      try {
        await writeFile(
          path.join(boardFolder, "check_env.py"),
          [
            "import json, os",
            "print(json.dumps({",
            "  'secret': os.environ.get('DEEP_DIVE_TEST_SECRET_KEY'),",
            "  'ssh_sock': os.environ.get('SSH_AUTH_SOCK'),",
            "}))",
          ].join("\n") + "\n",
          "utf8",
        );
        const output = await manager.runAnalysisScript(boardFolder, "check_env.py", new AbortController().signal);
        assert.deepEqual(JSON.parse(output.stdout.trim()), { secret: null, ssh_sock: null });
      } finally {
        await release();
      }
    } finally {
      if (prevSecret === undefined) delete process.env.DEEP_DIVE_TEST_SECRET_KEY;
      else process.env.DEEP_DIVE_TEST_SECRET_KEY = prevSecret;
      if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSock;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("writeBoardCommands atomically replaces symlinks at python/uv, python/python, and python/lib/figure_style.py without touching outside targets", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-atomic-py-")));
    try {
      const boardFolder = path.join(root, "board");
      const dataFolder = path.join(root, "data");
      const outsideUv = path.join(root, "outside-uv.txt");
      const outsidePython = path.join(root, "outside-python.txt");
      const outsideLib = path.join(root, "outside-lib.txt");
      await Promise.all([
        mkdir(path.join(boardFolder, "python", "lib"), { recursive: true }),
        mkdir(dataFolder, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(outsideUv, "UNTOUCHED-UV\n", "utf8"),
        writeFile(outsidePython, "UNTOUCHED-PYTHON\n", "utf8"),
        writeFile(outsideLib, "UNTOUCHED-LIB\n", "utf8"),
      ]);
      await symlink(outsideUv, path.join(boardFolder, "python", "uv"));
      await symlink(outsidePython, path.join(boardFolder, "python", "python"));
      await symlink(outsideLib, path.join(boardFolder, "python", "lib", "figure_style.py"));

      await writeBoardCommands(boardFolder, "/usr/bin/uv", dataFolder);

      // Outside targets remain completely untouched.
      assert.equal(await readFile(outsideUv, "utf8"), "UNTOUCHED-UV\n");
      assert.equal(await readFile(outsidePython, "utf8"), "UNTOUCHED-PYTHON\n");
      assert.equal(await readFile(outsideLib, "utf8"), "UNTOUCHED-LIB\n");

      // Symlinks were replaced by real regular files with expected executable/regular modes.
      for (const rel of ["python/uv", "python/python", "python/lib/figure_style.py"]) {
        const info = await lstat(path.join(boardFolder, rel));
        assert.equal(info.isSymbolicLink(), false, `${rel} must no longer be a symlink`);
        assert.equal(info.isFile(), true, `${rel} must be a regular file`);
      }
      assert.notEqual((await lstat(path.join(boardFolder, "python", "uv"))).mode & 0o100, 0);
      assert.notEqual((await lstat(path.join(boardFolder, "python", "python"))).mode & 0o100, 0);

      // If python/ itself is a symlink, writeBoardCommands refuses cleanly without writing outside.
      const outsideDir = path.join(root, "outside-dir");
      await mkdir(outsideDir, { recursive: true });
      await rm(path.join(boardFolder, "python"), { recursive: true, force: true });
      await symlink(outsideDir, path.join(boardFolder, "python"));
      await assert.rejects(writeBoardCommands(boardFolder, "/usr/bin/uv", dataFolder), NotARealFolder);
      assert.deepEqual(await readdir(outsideDir), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("BoardPythonManager serializes overlapping lease acquire/release cycles and does not leak counts on guard write failure", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-lease-")));
    try {
      const dataFolder = path.join(root, "data");
      const boardFolder = path.join(root, "board");
      await Promise.all([
        mkdir(path.join(dataFolder, "python", "cpython-3.12.0"), { recursive: true }),
        mkdir(boardFolder, { recursive: true }),
      ]);
      const uvFolder = await makeStandInRealPythonUv(root);
      const manager = new BoardPythonManager({
        uvFolders: [uvFolder],
        dataFolder,
        uvDownload: pinUvDownload(),
      });
      const guardDir = path.join(dataFolder, "python", ".active-analyses");
      const guardKey = createHash("sha256").update(boardFolder).digest("hex");
      const guardFile = path.join(guardDir, guardKey);

      // 1. Guard write failure (directory planted at guardFile path) must reject without leaking activeEnvLeases.
      await mkdir(guardFile, { recursive: true });
      await assert.rejects(manager.prepareForAnalysis(boardFolder, [], new AbortController().signal));
      await rm(guardFile, { recursive: true, force: true });

      // 2. Overlapping acquire/release cycles stay serialized and keep guard alive while any lease is held.
      const release1 = await manager.prepareForAnalysis(boardFolder, [], new AbortController().signal);
      const release2 = await manager.prepareForAnalysis(boardFolder, [], new AbortController().signal);
      assert.equal(await stat(guardFile).then(() => true, () => false), true);

      // Concurrently release lease 1 (twice — testing idempotency!) while acquiring lease 3.
      const [, , release3] = await Promise.all([
        release1(),
        release1(),
        manager.prepareForAnalysis(boardFolder, [], new AbortController().signal),
      ]);
      assert.equal(await stat(guardFile).then(() => true, () => false), true);

      // Release lease 2 -> lease 3 still holds the guard.
      await release2();
      assert.equal(await stat(guardFile).then(() => true, () => false), true);

      // Release lease 3 -> guard file is cleanly removed.
      await release3();
      assert.equal(await stat(guardFile).then(() => true, () => false), false);

      // Re-acquiring after full drain recreates the guard cleanly.
      const release4 = await manager.prepareForAnalysis(boardFolder, [], new AbortController().signal);
      assert.equal(await stat(guardFile).then(() => true, () => false), true);
      await release4();
      assert.equal(await stat(guardFile).then(() => true, () => false), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("terminateProcessTree and runAnalysisScript abort reap children launched via Python os.posix_spawn(setsid=True)", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-setsid-reap-")));
    try {
      // 1. Direct terminateProcessTree test with Python os.posix_spawn(..., setsid=True).
      const directMarker = String(4100 + (process.pid % 400));
      const directReady = path.join(root, "direct-ready");
      const directScript = path.join(root, "spawn_setsid.py");
      await writeFile(
        directScript,
        [
          "import os, pathlib, shutil, signal, subprocess, sys, time",
          "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
          "sleep_bin = shutil.which('sleep') or '/bin/sleep'",
          "try:",
          "    os.posix_spawn(sleep_bin, ['sleep', sys.argv[1]], {}, setsid=True)",
          "except NotImplementedError:",
          "    subprocess.Popen([sleep_bin, sys.argv[1]], start_new_session=True)",
          "pathlib.Path(sys.argv[2]).write_text('ready\\n', encoding='utf-8')",
          "time.sleep(60)",
        ].join("\n") + "\n",
        "utf8",
      );
      const child = spawn("python3", [directScript, directMarker, directReady], {
        cwd: root,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let childStderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => (childStderr += chunk));
      let hasExited = false;
      const exited = new Promise<void>((resolve) => child.once("exit", () => { hasExited = true; resolve(); }));
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      await waitForFile(directReady).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)} (exited=${hasExited}, stderr=${childStderr.trim()})`);
      });
      assert.ok(countProcessesRunning(`sleep ${directMarker}`) > 0);
      await terminateProcessTree("setsid-test", child, () => hasExited, exited, closed, 150);
      assert.equal(await waitUntilGone(`sleep ${directMarker}`), 0);

      // 2. End-to-end BoardPythonManager.runAnalysisScript abort with os.posix_spawn(..., setsid=True).
      const analysisMarker = String(4500 + (process.pid % 400));
      const dataFolder = path.join(root, "data");
      const boardFolder = path.join(root, "board");
      await Promise.all([
        mkdir(path.join(dataFolder, "python", "cpython-3.12.0"), { recursive: true }),
        mkdir(boardFolder, { recursive: true }),
      ]);
      const uvFolder = await makeStandInRealPythonUv(root);
      const manager = new BoardPythonManager({
        uvFolders: [uvFolder],
        dataFolder,
        uvDownload: pinUvDownload(),
      });
      const release = await manager.prepareForAnalysis(boardFolder, [], new AbortController().signal);
      try {
        await writeFile(
          path.join(boardFolder, "analysis_setsid.py"),
          [
            "import os, pathlib, shutil, signal, subprocess, time",
            "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
            "sleep_bin = shutil.which('sleep') or '/bin/sleep'",
            "try:",
            `    os.posix_spawn(sleep_bin, ['sleep', '${analysisMarker}'], {}, setsid=True)`,
            "except NotImplementedError:",
            `    subprocess.Popen([sleep_bin, '${analysisMarker}'], start_new_session=True)`,
            "pathlib.Path('setsid-ready').write_text('ready\\n', encoding='utf-8')",
            "time.sleep(60)",
          ].join("\n") + "\n",
          "utf8",
        );
        const controller = new AbortController();
        const runPromise = manager.runAnalysisScript(boardFolder, "analysis_setsid.py", controller.signal);
        await waitForFile(path.join(boardFolder, "setsid-ready"));
        assert.ok(countProcessesRunning(`sleep ${analysisMarker}`) > 0);
        controller.abort();
        await assert.rejects(runPromise);
        assert.equal(await waitUntilGone(`sleep ${analysisMarker}`), 0);
      } finally {
        await release();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
