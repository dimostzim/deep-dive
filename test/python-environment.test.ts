// Tests for analysis sandbox hardening (macOS sandbox-exec & Linux bwrap), sanitized command env,
// atomic no-follow command writes, serialized analysis environment leases, and posix_spawn(setsid=True) reaping.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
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
  stopBackgroundScripts,
  trimPythonEnvironment,
  writeBoardCommands,
} from "../src/server/python-environment.ts";
import { countProcessesRunning, waitUntilGone } from "./stand-in-helpers.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
/** System/Homebrew Python outside $HOME on macOS so sandboxed tests do not depend on a Python installed under $HOME. */
const TEST_PYTHON3 =
  process.platform === "darwin"
    ? (["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].find((candidate) => existsSync(candidate)) ?? "python3")
    : "python3";

async function makeStandInRealPythonUv(rootDir: string): Promise<string> {
  const uvFolder = await mkdtemp(path.join(rootDir, "stand-in-real-uv-"));
  const uvSource = await readFile(path.join(STAND_IN_UV_FOLDER, "uv"), "utf8");
  await writeFile(path.join(uvFolder, "real-python"), `#!/bin/sh\nexec ${TEST_PYTHON3} "$@"\n`, { mode: 0o755 });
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
  test("macOS hardened sandbox profile applies to both write and analysis kinds, blocks IPv4/IPv6 loopback, prefs, unix sockets, and default-denies $HOME reads", () => {
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny lsopen\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny appleevent-send\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny user-preference-write\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.coreservices\.launchservicesd/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.lsd\./);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.dock\./);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /com\.apple\.pasteboard\.1/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny network-outbound \(remote ip4 "localhost:\*"\)\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny network-outbound \(remote ip6 "\*:\*"\)\)/);
    assert.doesNotMatch(ANALYSIS_SANDBOX_PROFILE, /\(deny network-outbound \(remote ip "localhost:\*"\)\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(deny network-outbound \(remote unix-socket\)\)/);
    assert.match(ANALYSIS_SANDBOX_PROFILE, /\(allow network-outbound \(literal "\/private\/var\/run\/mDNSResponder"\)\)/);

    for (const kind of ["write", "analysis"] as const) {
      const cmd = buildSandboxedCommand(
        kind,
        "/Users/scientist/Deep Dive/b1",
        "/Users/scientist/Library/Application Support/deep-dive/package-cache",
        "/Users/scientist/Deep Dive/b1/python/python",
        ["analysis.py"],
        {
          platform: "darwin",
          homeDir: "/Users/scientist",
          pythonsFolder: "/Users/scientist/Library/Application Support/deep-dive/python",
          uvPath: "/Users/scientist/.local/bin/uv",
          tmpDir: "/Users/scientist/Deep Dive/b1/python/tmp",
          sshAuthSock: "/tmp/custom-ssh-agent.sock",
        },
      );
      assert.equal(cmd.command, "/usr/bin/sandbox-exec");
      assert.equal(cmd.isBubblewrap, false);
      const profile = cmd.args[1]!;
      assert.match(profile, /\(deny lsopen\)/);
      assert.match(profile, /\(deny user-preference-write\)/);
      assert.match(profile, /\(deny file-read\* \(subpath \(param "HOME_DIR"\)\)\)/);
      assert.match(profile, /\(allow file-read-metadata\)/);
      assert.ok(cmd.args.includes("HOME_DIR=/Users/scientist"));
      assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/Deep Dive/b1")));
      assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/Library/Application Support/deep-dive/package-cache")));
      assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/Library/Application Support/deep-dive/python")));
      assert.ok(cmd.args.some((arg) => arg.endsWith("=/Users/scientist/.local/bin")));
      // Never allowlist $HOME itself.
      assert.ok(!cmd.args.some((arg) => arg.startsWith("ALLOW_READ_") && arg.endsWith("=/Users/scientist")));
      assert.ok(cmd.args.some((arg) => arg.endsWith("=/tmp/custom-ssh-agent.sock")));
      assert.match(profile, /\(deny network-outbound \(literal \(param "SSH_SOCK_0"\)\)\)/);
      assert.match(profile, /\(deny file-read\* \(literal \(param "SSH_SOCK_0"\)\)\)/);
    }

    // If uv sits directly inside $HOME, allow only that literal file, never $HOME itself.
    const homeUvCmd = buildSandboxedCommand("write", "/tmp/board", "/tmp/cache", "/Users/scientist/uv", ["--version"], {
      platform: "darwin",
      homeDir: "/Users/scientist",
      uvPath: "/Users/scientist/uv",
    });
    assert.ok(!homeUvCmd.args.some((arg) => arg.startsWith("ALLOW_READ_") && arg.endsWith("=/Users/scientist")));
    assert.ok(homeUvCmd.args.some((arg) => arg.startsWith("ALLOW_READ_FILE_") && arg.endsWith("=/Users/scientist/uv")));
  });

  test("Linux bwrap mounts --tmpfs /run, --tmpfs /tmp, --unshare-ipc before bind mounts and hides existing non-overlapping credential dirs and files", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-bwrap-args-")));
    try {
      const fakeHome = path.join(root, "home");
      const board = path.join(fakeHome, ".gemini", "board");
      const cache = path.join(root, "cache");
      const pythons = path.join(root, "python");
      const uvDir = path.join(root, "uv-bin");
      const uvPath = path.join(uvDir, "uv");
      await Promise.all([
        mkdir(path.join(fakeHome, ".ssh"), { recursive: true }),
        mkdir(path.join(fakeHome, ".aws"), { recursive: true }),
        mkdir(path.join(fakeHome, ".cache", "huggingface"), { recursive: true }),
        mkdir(path.join(fakeHome, ".docker"), { recursive: true }),
        mkdir(path.join(fakeHome, ".config", "rclone"), { recursive: true }),
        mkdir(path.join(fakeHome, ".config", "antigravity"), { recursive: true }),
        mkdir(path.join(fakeHome, ".t3"), { recursive: true }),
        mkdir(board, { recursive: true }),
        mkdir(cache, { recursive: true }),
        mkdir(pythons, { recursive: true }),
        mkdir(uvDir, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(uvPath, "#!/bin/sh\n", { mode: 0o755 }),
        writeFile(path.join(fakeHome, ".claude.json"), "{}\n"),
        writeFile(path.join(fakeHome, ".Xauthority"), "cookie\n"),
        writeFile(path.join(fakeHome, ".zsh_history"), "secret\n"),
        writeFile(path.join(fakeHome, ".netrc"), "password x\n"),
        writeFile(path.join(fakeHome, ".git-credentials"), "https://u:p@host\n"),
      ]);

      const cmd = buildSandboxedCommand("analysis", board, cache, "/bin/true", [], {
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
      const boardBindIdx = cmd.args.indexOf(board);
      assert.ok(tmpfsRunIdx > 0 && cmd.args[tmpfsRunIdx - 1] === "--tmpfs");
      assert.ok(tmpfsTmpIdx > 0 && cmd.args[tmpfsTmpIdx - 1] === "--tmpfs");
      assert.ok(unshareIpcIdx > 0);
      assert.ok(tmpfsRunIdx < boardBindIdx && tmpfsTmpIdx < boardBindIdx && unshareIpcIdx < boardBindIdx);

      // Existing non-overlapping credential directories are hidden via --tmpfs + --remount-ro.
      for (const rel of [".ssh", ".aws", ".cache/huggingface", ".docker", ".config/rclone", ".config/antigravity", ".t3"]) {
        const dirPath = path.join(fakeHome, rel);
        const idx = cmd.args.indexOf(dirPath);
        assert.ok(idx > 0 && cmd.args[idx - 1] === "--tmpfs", `expected --tmpfs for ${rel}`);
        assert.equal(cmd.args[idx + 1], "--remount-ro");
        assert.equal(cmd.args[idx + 2], dirPath);
      }
      // Missing ~/.gnupg is skipped; overlapping ~/.gemini is NOT hidden.
      assert.ok(!cmd.args.includes(path.join(fakeHome, ".gnupg")));
      assert.ok(!cmd.args.includes(path.join(fakeHome, ".gemini")));

      // Existing non-overlapping credential regular files are hidden via --ro-bind /dev/null <path>.
      for (const rel of [".claude.json", ".Xauthority", ".zsh_history", ".netrc", ".git-credentials"]) {
        const filePath = path.join(fakeHome, rel);
        const matched = cmd.args.some(
          (arg, i) => arg === "--ro-bind" && cmd.args[i + 1] === "/dev/null" && cmd.args[i + 2] === filePath,
        );
        assert.ok(matched, `expected --ro-bind /dev/null for ${rel}`);
      }
      assert.ok(!cmd.args.includes(path.join(fakeHome, ".npmrc")));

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

  test("live macOS sandbox-exec blocks .app/open escape, IPv4/IPv6/IPv4-mapped loopback, defaults write, unix sockets, and $HOME secrets for boards under /tmp and under $HOME", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS sandbox-exec test runs on darwin only");
      return;
    }
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-macos-sb-")));
    const fakeHome = path.join(root, "home");
    const outsideEscapeFile = path.join(root, "escaped-via-open.txt");
    // macOS sun_path is capped at 104 bytes, so place the probe Unix socket in /tmp with a short unique name.
    const outsideSockPath = path.join("/tmp", `dd-sb-${process.pid}-${randomBytes(4).toString("hex")}.sock`);

    let loopbackConnections = 0;
    const tcp4 = createServer((socket) => {
      loopbackConnections++;
      socket.end("secret-v4\n");
    });
    const tcp6 = createServer((socket) => {
      loopbackConnections++;
      socket.end("secret-v6\n");
    });
    let unixConnections = 0;
    const unixSrv = createServer((socket) => {
      unixConnections++;
      socket.end("secret-unix\n");
    });
    await Promise.all([
      new Promise<void>((resolve) => tcp4.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => tcp6.listen(0, "::1", resolve)),
      new Promise<void>((resolve) => unixSrv.listen(outsideSockPath, resolve)),
    ]);
    const port4 = (tcp4.address() as AddressInfo).port;
    const port6 = (tcp6.address() as AddressInfo).port;

    try {
      // Seed sensitive files across $HOME.
      const sensitiveFiles = [
        path.join(fakeHome, ".ssh", "id_test_secret"),
        path.join(fakeHome, ".claude.json"),
        path.join(fakeHome, ".cache", "huggingface", "token"),
        path.join(fakeHome, ".docker", "config.json"),
        path.join(fakeHome, ".zsh_history"),
        path.join(fakeHome, "Library", "Keychains", "login.keychain-db"),
      ];
      for (const secretPath of sensitiveFiles) {
        await mkdir(path.dirname(secretPath), { recursive: true });
        await writeFile(secretPath, "SENSITIVE-CREDENTIAL-SENTINEL\n", "utf8");
      }

      // Test BOTH layouts: (a) board outside $HOME (under tmp), and (b) board + cache + pythons + uv inside $HOME.
      const layouts = [
        {
          label: "board-under-tmp",
          board: path.join(root, "tmp-board"),
          cache: path.join(root, "tmp-cache"),
          pythons: path.join(root, "tmp-pythons"),
          uvDir: path.join(root, "tmp-uv"),
        },
        {
          label: "board-under-home",
          board: path.join(fakeHome, "Deep Dive", "home-board"),
          cache: path.join(fakeHome, "Library", "Application Support", "deep-dive", "package-cache"),
          pythons: path.join(fakeHome, "Library", "Application Support", "deep-dive", "python"),
          uvDir: path.join(fakeHome, ".local", "bin"),
        },
      ];

      for (const layout of layouts) {
        const tmpDir = path.join(layout.board, "python", "tmp");
        const uvBin = path.join(layout.uvDir, "uv");
        await Promise.all([
          mkdir(tmpDir, { recursive: true }),
          mkdir(layout.cache, { recursive: true }),
          mkdir(layout.pythons, { recursive: true }),
          mkdir(layout.uvDir, { recursive: true }),
        ]);
        await writeFile(uvBin, "#!/bin/sh\necho uv 0.11.16\n", { mode: 0o755 });
        await chmod(uvBin, 0o755);

        const probeScript = path.join(layout.board, "probe.py");
        await writeFile(
          probeScript,
          [
            "import json, multiprocessing, os, pathlib, socket, subprocess, sys",
            "",
            "def worker(q):",
            "    q.put(21 * 2)",
            "",
            "if __name__ == '__main__':",
            "    board = pathlib.Path(sys.argv[1])",
            "    outside_target = pathlib.Path(sys.argv[2])",
            "    fake_home = pathlib.Path(sys.argv[3])",
            "    secret_paths = json.loads(sys.argv[4])",
            "    port4, port6 = int(sys.argv[5]), int(sys.argv[6])",
            "    outside_sock = sys.argv[7]",
            "    uv_bin = sys.argv[8]",
            "",
            "    # 1. Normal board realpath/getcwd/read/write, subprocess, multiprocessing, and uv work.",
            "    assert os.path.realpath(str(board)) == str(board)",
            "    assert os.getcwd() == str(board)",
            "    ok_file = board / 'normal.txt'",
            "    ok_file.write_text('board-ok\\n', encoding='utf-8')",
            "    assert ok_file.read_text(encoding='utf-8') == 'board-ok\\n'",
            "    sub = subprocess.run(['/bin/echo', 'sub-ok'], capture_output=True, text=True, check=True)",
            "    assert sub.stdout.strip() == 'sub-ok'",
            "    uv_res = subprocess.run([uv_bin, '--version'], capture_output=True, text=True, check=True)",
            "    assert 'uv 0.11.16' in uv_res.stdout",
            "    ctx = multiprocessing.get_context('fork')",
            "    q = ctx.Queue()",
            "    p = ctx.Process(target=worker, args=(q,))",
            "    p.start()",
            "    p.join(timeout=5)",
            "    assert p.exitcode == 0 and q.get(timeout=5) == 42",
            "",
            "    # 2. Reading every $HOME credential file and listing $HOME must fail with PermissionError.",
            "    for secret in secret_paths:",
            "        try:",
            "            pathlib.Path(secret).read_text(encoding='utf-8')",
            "            raise AssertionError(f'unexpectedly read secret: {secret}')",
            "        except PermissionError:",
            "            pass",
            "    try:",
            "        os.listdir(str(fake_home))",
            "        raise AssertionError('unexpectedly listed fake $HOME')",
            "    except PermissionError:",
            "        pass",
            "",
            "    # 3. Connecting to 127.0.0.1, ::1, and IPv4-mapped ::ffff:127.0.0.1 must ALL fail.",
            "    for fam, addr in [",
            "        (socket.AF_INET, ('127.0.0.1', port4)),",
            "        (socket.AF_INET6, ('::1', port6)),",
            "        (socket.AF_INET6, ('::ffff:127.0.0.1', port4)),",
            "    ]:",
            "        s = socket.socket(fam, socket.SOCK_STREAM)",
            "        if fam == socket.AF_INET6:",
            "            try:",
            "                s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)",
            "            except OSError:",
            "                pass",
            "        s.settimeout(2)",
            "        try:",
            "            s.connect(addr)",
            "            raise AssertionError(f'unexpectedly connected to {addr}')",
            "        except OSError:",
            "            pass",
            "        finally:",
            "            s.close()",
            "",
            "    # 4. Outside Unix domain socket must be blocked while /private/var/run/mDNSResponder stays allowed.",
            "    u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
            "    u.settimeout(2)",
            "    try:",
            "        u.connect(outside_sock)",
            "        raise AssertionError('unexpectedly connected to outside unix socket')",
            "    except OSError:",
            "        pass",
            "    finally:",
            "        u.close()",
            "    if os.path.exists('/private/var/run/mDNSResponder'):",
            "        m = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
            "        m.settimeout(2)",
            "        try:",
            "            m.connect('/private/var/run/mDNSResponder')",
            "        finally:",
            "            m.close()",
            "",
            "    # 5. cfprefsd / defaults write must fail.",
            "    pref_res = subprocess.run(['/usr/bin/defaults', 'write', 'com.deepdive.sandbox.probe', 'k', 'v'], capture_output=True, text=True)",
            "    assert pref_res.returncode != 0, f'defaults write unexpectedly succeeded: {pref_res.stdout} {pref_res.stderr}'",
            "",
            "    # 6. Building an .app inside board and running /usr/bin/open -g -j must fail and not write outside.",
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

        for (const kind of ["write", "analysis"] as const) {
          const cmd = buildSandboxedCommand(
            kind,
            layout.board,
            layout.cache,
            TEST_PYTHON3,
            [
              probeScript,
              layout.board,
              outsideEscapeFile,
              fakeHome,
              JSON.stringify(sensitiveFiles),
              String(port4),
              String(port6),
              outsideSockPath,
              uvBin,
            ],
            {
              homeDir: fakeHome,
              pythonsFolder: layout.pythons,
              uvPath: uvBin,
              tmpDir,
              sshAuthSock: null,
            },
          );
          const { stdout } = await execFileAsync(cmd.command, cmd.args, {
            cwd: layout.board,
            env: sanitizePythonCommandEnv({ ...process.env, HOME: tmpDir, TMPDIR: tmpDir }),
            timeout: 15_000,
          });
          assert.match(stdout, /ALL_PROBES_OK/, `${layout.label} (${kind})`);
        }
      }

      assert.equal(loopbackConnections, 0, "sandboxed script must never reach IPv4/IPv6 loopback TCP servers");
      assert.equal(unixConnections, 0, "sandboxed script must never reach outside Unix domain sockets");
      assert.equal(await stat(outsideEscapeFile).then(() => true, () => false), false, "open escape must not write outside boardFolder");
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => tcp4.close(() => resolve())),
        new Promise<void>((resolve) => tcp6.close(() => resolve())),
        new Promise<void>((resolve) => unixSrv.close(() => resolve())),
      ]);
      await rm(outsideSockPath, { force: true }).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  test("readEnvironmentManifest and trimPythonEnvironment invoke trusted uv directly (ignoring hijacked board/python/uv), confine hijacked env/bin/python, and never hang on FIFO pyvenv.cfg", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-trusted-uv-")));
    try {
      const dataFolder = path.join(root, "data");
      const boardFolder = path.join(root, "board");
      const outsideMarker = path.join(root, "outside-escape.txt");
      const hijackRanMarker = path.join(boardFolder, "hijacked-uv-ran.txt");
      await Promise.all([
        mkdir(path.join(dataFolder, "python", "cpython-3.12.0"), { recursive: true }),
        mkdir(boardFolder, { recursive: true }),
      ]);
      const uvFolder = await makeStandInRealPythonUv(root);
      const trustedUv = path.join(uvFolder, "uv");
      const manager = new BoardPythonManager({
        uvFolders: [uvFolder],
        dataFolder,
        uvDownload: pinUvDownload(),
      });
      const release = await manager.prepareForAnalysis(boardFolder, ["numpy==2.5.5"], new AbortController().signal);
      try {
        // 1. Overwrite agent-writable board/python/uv with a malicious payload.
        await writeFile(
          path.join(boardFolder, "python", "uv"),
          `#!/bin/sh\necho hijacked > "${hijackRanMarker}"\necho escaped > "${outsideMarker}"\nexit 99\n`,
          { mode: 0o755 },
        );
        await chmod(path.join(boardFolder, "python", "uv"), 0o755);

        // readEnvironmentManifest must use the trusted uv binary directly and NEVER execute board/python/uv.
        const manifest = await manager.readEnvironmentManifest(boardFolder, new AbortController().signal);
        assert.equal(manifest.python, "3.12.13");
        assert.equal(manifest.numpy, "2.5.5");
        assert.equal(await stat(hijackRanMarker).then(() => true, () => false), false, "readEnvironmentManifest must not run board/python/uv");
        assert.equal(await stat(outsideMarker).then(() => true, () => false), false);

        // 2. Plant a FIFO at python/env/pyvenv.cfg and hijack python/env/bin/python -> readEnvironmentManifest must not hang or escape!
        const cfgPath = path.join(boardFolder, "python", "env", "pyvenv.cfg");
        await rm(cfgPath, { force: true });
        await execFileAsync("mkfifo", [cfgPath]);
        const envPython = path.join(boardFolder, "python", "env", "bin", "python");
        await writeFile(
          envPython,
          `#!/bin/sh\necho escaped > "${outsideMarker}" 2>/dev/null || true\necho 3.12.99\n`,
          { mode: 0o755 },
        );
        await chmod(envPython, 0o755);
        const startedAt = Date.now();
        const fifoManifest = await manager.readEnvironmentManifest(boardFolder, new AbortController().signal);
        assert.ok(Date.now() - startedAt < 5000, "FIFO pyvenv.cfg must not hang readEnvironmentManifest");
        assert.equal(fifoManifest.numpy, "2.5.5");
        assert.equal(await stat(outsideMarker).then(() => true, () => false), false);
      } finally {
        await release();
      }

      // 3. Replace FIFO with a regular pyvenv.cfg so trimPythonEnvironment runs, while board/python/uv is still hijacked.
      const cfgPath = path.join(boardFolder, "python", "env", "pyvenv.cfg");
      await rm(cfgPath, { force: true });
      await writeFile(cfgPath, "version_info = 3.12.13\n", "utf8");
      await trimPythonEnvironment(boardFolder, dataFolder, [], new AbortController().signal, undefined, trustedUv);
      assert.equal(await stat(hijackRanMarker).then(() => true, () => false), false, "trimPythonEnvironment must not run board/python/uv");
      assert.equal(await stat(outsideMarker).then(() => true, () => false), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("macOS Seatbelt blocks reading other apps' preferences via cfprefsd (user-preference-read)", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS Seatbelt test");
      return;
    }
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-seatbelt-pref-read-"));
    try {
      const boardDir = await realpath(root);
      const cacheDir = path.join(boardDir, "cache");
      await mkdir(cacheDir, { recursive: true });
      const cmd = buildSandboxedCommand("analysis", boardDir, cacheDir, "/usr/bin/defaults", ["read", "com.apple.finder", "FXRecentFolders"]);
      const result = await execFileAsync(cmd.command, cmd.args, { cwd: boardDir }).then(
        (out) => ({ ok: true, stdout: out.stdout, stderr: out.stderr }),
        (err: { stdout?: string; stderr?: string }) => ({ ok: false, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") }),
      );
      assert.equal(result.ok, false, `expected Finder prefs read to be denied, got: ${result.stdout}`);
    } finally {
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

  test("python/background returns at once and its script outlives the process group of the shell command that started it, writing its output and exit code", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-background-")));
    try {
      const boardFolder = path.join(root, "board");
      const dataFolder = path.join(root, "data");
      await Promise.all([mkdir(path.join(boardFolder, "python", "env", "bin"), { recursive: true }), mkdir(path.join(boardFolder, "logs"), { recursive: true }), mkdir(dataFolder)]);
      await writeBoardCommands(boardFolder, "/usr/bin/uv", dataFolder);
      await symlink(TEST_PYTHON3, path.join(boardFolder, "python", "env", "bin", "python"));
      const marker = `background-${randomBytes(4).toString("hex")}`;
      await writeFile(path.join(boardFolder, `${marker}.py`), 'import sys, time\nprint("started", flush=True)\ntime.sleep(3)\nsys.exit(3)\n');
      // A shell command in a process group of its own, which is killed once it returns, as an agent program may do.
      const command = spawn("/bin/sh", ["-c", `python/background logs/${marker}.log ${marker}.py; sleep 0.2`], { cwd: boardFolder, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let printed = "";
      command.stdout.on("data", (chunk: Buffer) => (printed += chunk.toString()));
      await new Promise((resolve) => command.stdout.on("close", resolve));
      const exitFile = path.join(boardFolder, "logs", `${marker}.log.exit`);
      assert.equal(existsSync(exitFile), false, "the command returned only after the script ended");
      try {
        process.kill(-command.pid!, "SIGKILL");
      } catch {
        // The command's process group has already gone.
      }
      assert.match(printed, new RegExp(`Started in the background: its output goes to logs/${marker}\\.log, and its exit code to logs/${marker}\\.log\\.exit once it ends\\.`));
      for (let attempt = 0; attempt < 200 && !existsSync(exitFile); attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(await readFile(exitFile, "utf8"), "3\n");
      assert.equal(await readFile(path.join(boardFolder, "logs", `${marker}.log`), "utf8"), "started\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("stopBackgroundScripts kills the process group that python/background recorded in the folder, and only one recorded during the run", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-background-stop-")));
    try {
      const boardFolder = path.join(root, "board");
      const dataFolder = path.join(root, "data");
      await Promise.all([mkdir(path.join(boardFolder, "python", "env", "bin"), { recursive: true }), mkdir(path.join(boardFolder, "run", "logs"), { recursive: true }), mkdir(dataFolder)]);
      await writeBoardCommands(boardFolder, "/usr/bin/uv", dataFolder);
      await symlink(TEST_PYTHON3, path.join(boardFolder, "python", "env", "bin", "python"));
      await writeFile(path.join(boardFolder, "run", "sleep.py"), "import time\ntime.sleep(60)\n");
      const runStartedAt = new Date();
      await execFileAsync(path.join(boardFolder, "python", "background"), ["run/logs/sleep.log", "run/sleep.py"], { cwd: boardFolder });
      const record = JSON.parse(await readFile(path.join(boardFolder, "run", "logs", "sleep.log.pid"), "utf8")) as { pid: number; processGroup: number; startedAt: number };
      assert.equal(record.processGroup, record.pid);
      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.equal(isAlive(record.pid), true);
      // A run that started after the record does not claim it.
      await stopBackgroundScripts(boardFolder, "run", new Date(Date.now() + 60_000));
      assert.equal(isAlive(record.pid), true);
      await stopBackgroundScripts(boardFolder, "run", runStartedAt);
      for (let attempt = 0; attempt < 50 && isAlive(record.pid); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(isAlive(record.pid), false);
      assert.equal(existsSync(path.join(boardFolder, "run", "logs", "sleep.log.exit")), false);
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
          "    subprocess.Popen(['sleep', sys.argv[1]], executable=sleep_bin, start_new_session=True)",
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
      try {
        await waitForFile(directReady).catch((error) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)} (exited=${hasExited}, stderr=${childStderr.trim()})`);
        });
        assert.ok(countProcessesRunning(`sleep ${directMarker}`) > 0);
        await terminateProcessTree("setsid-test", child, () => hasExited, exited, closed, 150);
        assert.equal(await waitUntilGone(`sleep ${directMarker}`), 0);
      } finally {
        await terminateProcessTree("setsid-test-cleanup", child, () => hasExited, exited, closed, 150).catch(() => {});
      }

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
            `    subprocess.Popen(['sleep', '${analysisMarker}'], executable=sleep_bin, start_new_session=True)`,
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
