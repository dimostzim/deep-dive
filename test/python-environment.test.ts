// Tests for analysis sandbox hardening (macOS sandbox-exec & Linux bwrap), sanitized command env,
// and posix_spawn(setsid=True) reaping.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { terminateChildTree } from "../src/agent-programs/agent-process.ts";
import {
  ANALYSIS_SANDBOX_PROFILE,
  BoardPythonManager,
  buildSandboxedCommand,
  SandboxUnavailableError,
  sanitizePythonCommandEnv,
} from "../src/server/python-environment.ts";
import { createOsSandboxedCommandWrapper } from "../src/v2/sandbox-runner.ts";
import { countProcessesRunning, waitUntilGone } from "./stand-in-helpers.ts";

const execFileAsync = promisify(execFile);
const TEST_PYTHON3_CANDIDATES =
  process.platform === "darwin" ? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"] : ["/usr/bin/python3", "/usr/local/bin/python3"];
const TEST_PYTHON3 = TEST_PYTHON3_CANDIDATES.find((candidate) => existsSync(candidate)) ?? "python3";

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

    const cmd = buildSandboxedCommand(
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

    // If uv sits directly inside $HOME, allow only that literal file, never $HOME itself.
    const homeUvCmd = buildSandboxedCommand("/tmp/board", "/tmp/cache", "/Users/scientist/uv", ["--version"], {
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

      const cmd = buildSandboxedCommand(board, cache, "/bin/true", [], {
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

      // Allowlisted runtime mounts only: never binds `/` or `$HOME`, so no home credential files/dirs are exposed.
      assert.ok(!cmd.args.some((arg, i) => arg === "--ro-bind" && cmd.args[i + 1] === "/"));
      assert.ok(!cmd.args.some((arg, i) => arg === "--ro-bind" && cmd.args[i + 1] === fakeHome));
      for (const rel of [".ssh", ".aws", ".cache/huggingface", ".docker", ".config/rclone", ".config/antigravity", ".t3", ".claude.json", ".Xauthority", ".zsh_history", ".netrc", ".git-credentials"]) {
        assert.ok(!cmd.args.includes(path.join(fakeHome, rel)), `home credential path ${rel} must not be mounted`);
      }

      // Private /, /run and /tmp are remounted read-only after child bind mounts so writes outside board/cache fail cleanly.
      const remountRunIdx = cmd.args.indexOf("--remount-ro", boardBindIdx);
      assert.ok(remountRunIdx > boardBindIdx);
      assert.ok(
        cmd.args.some((arg, i) => arg === "--remount-ro" && cmd.args[i + 1] === "/" && i > boardBindIdx),
        "expected --remount-ro / after board bind mount",
      );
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

  test("Linux bwrap wrapper includes non-overlapping inferred $HOME Python runtime prefixes in --ro-bind", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-bwrap-pyprefix-")));
    try {
      const fakeHome = path.join(root, "home");
      const workspace = path.join(root, "check-workspace");
      const explicitPythons = path.join(fakeHome, ".config", "deep-dive", "python");
      const venvPrefix = path.join(explicitPythons, "v2-env-abc");
      const baseCpythonPrefix = path.join(fakeHome, ".local", "share", "uv", "python", "cpython-3.12.8");
      const condaPrefix = path.join(fakeHome, "miniconda3");
      await Promise.all([
        mkdir(workspace, { recursive: true }),
        mkdir(path.join(venvPrefix, "bin"), { recursive: true }),
        mkdir(path.join(baseCpythonPrefix, "bin"), { recursive: true }),
        mkdir(path.join(condaPrefix, "bin"), { recursive: true }),
      ]);
      const basePythonBin = path.join(baseCpythonPrefix, "bin", "python3.12");
      const venvPythonBin = path.join(venvPrefix, "bin", "python");
      const condaPythonBin = path.join(condaPrefix, "bin", "python3");
      await Promise.all([
        writeFile(basePythonBin, "#!/bin/sh\n", { mode: 0o755 }),
        writeFile(condaPythonBin, "#!/bin/sh\n", { mode: 0o755 }),
      ]);
      await symlink(basePythonBin, venvPythonBin);

      const hasRoBindArg = (args: readonly string[], target: string) =>
        args.some((arg, i) => arg === "--ro-bind" && args[i + 1] === target && args[i + 2] === target);

      // Case 1: venv inside explicitPythons symlinks to a base CPython elsewhere under $HOME.
      const wrapperWithExplicit = createOsSandboxedCommandWrapper({
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        homeDir: fakeHome,
        pythonsFolder: explicitPythons,
      });
      const wrappedVenv = wrapperWithExplicit(venvPythonBin, ["script.py"], workspace);
      assert.equal(wrappedVenv.command, "/usr/bin/bwrap");
      assert.ok(hasRoBindArg(wrappedVenv.args, explicitPythons), "explicit pythonsFolder must be ro-bound");
      assert.ok(hasRoBindArg(wrappedVenv.args, baseCpythonPrefix), "symlinked $HOME base CPython prefix must be ro-bound");
      assert.ok(!hasRoBindArg(wrappedVenv.args, venvPrefix), "redundant child venv prefix inside explicitPythons should not be duplicated");
      assert.ok(!hasRoBindArg(wrappedVenv.args, fakeHome), "$HOME itself must never be ro-bound");

      // Case 2: explicitPythons points elsewhere while command runs a separate $HOME conda runtime.
      const wrappedConda = wrapperWithExplicit(condaPythonBin, ["script.py"], workspace);
      assert.ok(hasRoBindArg(wrappedConda.args, explicitPythons));
      assert.ok(hasRoBindArg(wrappedConda.args, condaPrefix), "separate $HOME conda prefix must be ro-bound");
      assert.ok(wrappedConda.args.indexOf(condaPrefix) < wrappedConda.args.indexOf("--bind"));

      // Case 3: no explicitPythons, venv symlink points to separate $HOME base CPython.
      const wrapperNoExplicit = createOsSandboxedCommandWrapper({
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        homeDir: fakeHome,
      });
      const wrappedInferred = wrapperNoExplicit(venvPythonBin, ["script.py"], workspace);
      assert.ok(hasRoBindArg(wrappedInferred.args, venvPrefix), "first inferred prefix must be ro-bound");
      assert.ok(hasRoBindArg(wrappedInferred.args, baseCpythonPrefix), "second inferred base CPython prefix must be ro-bound");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("BoardPythonManager.ensureUv removes its abort listener when the download settles without aborting", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-uv-abort-leak-")));
    try {
      const manager = new BoardPythonManager({
        uvFolders: [],
        dataFolder: root,
        uvDownload: {
          version: "0.0.0-test",
          url: "http://127.0.0.1:1/unreachable.tar.gz",
          sha256: "0".repeat(64),
          archiveMember: "uv",
          timeoutMs: 1000,
        },
      });
      const controller = new AbortController();
      let added = 0;
      let removed = 0;
      const origAdd = controller.signal.addEventListener.bind(controller.signal);
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === "abort") added += 1;
        return origAdd(type, listener, opts);
      }) as typeof controller.signal.addEventListener;
      controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
        if (type === "abort") removed += 1;
        return origRemove(type, listener, opts);
      }) as typeof controller.signal.removeEventListener;

      await assert.rejects(() => manager.ensureUv(controller.signal));
      assert.ok(added >= 1, "expected ensureUv to attach an abort listener while awaiting installUv");
      assert.equal(removed, added, "ensureUv must remove every abort listener in finally");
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

        const cmd = buildSandboxedCommand(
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
        assert.match(stdout, /ALL_PROBES_OK/, layout.label);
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
      const cmd = buildSandboxedCommand(boardDir, cacheDir, "/usr/bin/defaults", ["read", "com.apple.finder", "FXRecentFolders"]);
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
  test("sanitizePythonCommandEnv keeps allowlisted vars and strips secrets and SSH_AUTH_SOCK", async () => {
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
  });

  test("terminateChildTree reaps children launched via Python os.posix_spawn(setsid=True)", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-setsid-reap-")));
    try {
      // Direct terminateChildTree test with Python os.posix_spawn(..., setsid=True).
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
        await terminateChildTree("setsid-test", child, () => hasExited, exited, closed, 150);
        assert.equal(await waitUntilGone(`sleep ${directMarker}`), 0);
      } finally {
        await terminateChildTree("setsid-test-cleanup", child, () => hasExited, exited, closed, 150).catch(() => {});
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
