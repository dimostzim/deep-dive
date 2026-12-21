// Tests of platform-aware paths, install hints, pinned uv downloads, and OS-backed sandbox command building for macOS and Linux.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  defaultUserDataParent,
  listProgramInstallFolders,
  mergeProgramPath,
  popplerInstallHint,
  readLoginShellPath,
  useProxyFromEnvironment,
  uvInstallHint,
} from "../src/server/platform.ts";
import { buildSandboxedCommand, pinUvDownload, SandboxUnavailableError } from "../src/server/python-environment.ts";
import { waitUntilGone } from "./stand-in-helpers.ts";

test("the app's own downloads, such as uv's, go through the proxy that the proxy settings of its environment name", async () => {
  const requests: string[] = [];
  const proxy = createServer((socket: Socket) => {
    socket.once("data", (data) => {
      requests.push(data.toString().split("\r\n")[0]!);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as { port: number };
  const restore = useProxyFromEnvironment({ https_proxy: `http://127.0.0.1:${port}` });
  try {
    await fetch("https://deep-dive-proxy-check.invalid/uv.tar.gz").catch(() => undefined);
  } finally {
    restore();
    proxy.close();
  }
  assert.deepEqual(requests, ["CONNECT deep-dive-proxy-check.invalid:443 HTTP/1.1"]);
});

for (const noProxy of [undefined, "example.org"]) {
  test(`a request of the app to a loopback address never goes through the proxy, with NO_PROXY ${noProxy ?? "unset"}`, async () => {
    const proxyRequests: string[] = [];
    const proxy = createServer((socket: Socket) => {
      socket.once("data", (data) => {
        proxyRequests.push(data.toString().split("\r\n")[0]!);
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      });
    });
    const local = createHttpServer((_request, response) => response.end("local"));
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => local.listen(0, "::", resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const port = (local.address() as { port: number }).port;
    const restore = useProxyFromEnvironment({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      ...(noProxy === undefined ? {} : { NO_PROXY: noProxy, no_proxy: noProxy }),
    });
    const answers: string[] = [];
    try {
      for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
        answers.push(await fetch(`http://${host}:${port}/`).then((response) => response.text(), (error: Error) => `failed: ${error.message}`));
      }
    } finally {
      restore();
      proxy.close();
      local.close();
    }
    assert.deepEqual(answers, ["local", "local", "local"]);
    assert.deepEqual(proxyRequests, []);
  });
}

test("pinUvDownload returns official pinned archives and SHA-256 checksums for macOS and Linux architectures", () => {
  const cases: [NodeJS.Platform, NodeJS.Architecture, string, string][] = [
    ["darwin", "arm64", "aarch64-apple-darwin", "2b25be1af546be330b340b0a76b99f989daa6d92678fdffb87438e661e9d88fb"],
    ["darwin", "x64", "x86_64-apple-darwin", "6b91ae3de155f51bd1f5b74814821c79f016a176561f252cd9ddfb976939af2e"],
    ["linux", "x64", "x86_64-unknown-linux-gnu", "74947fe2c03315cf07e82ab3acc703eddef01aba4d5232a98e4c6825ec116131"],
    ["linux", "arm64", "aarch64-unknown-linux-gnu", "8c9d0f0ee98166ae6ab198747519ba6f25db29d185bd2ae5960ecebc91a5c22a"],
  ];
  for (const [platform, arch, triple, sha256] of cases) {
    const download = pinUvDownload(platform, arch);
    assert.equal(download.version, "0.11.16");
    assert.equal(download.url, `https://github.com/astral-sh/uv/releases/download/0.11.16/uv-${triple}.tar.gz`);
    assert.equal(download.sha256, sha256);
    assert.equal(download.archiveMember, `uv-${triple}/uv`);
  }
  assert.throws(() => pinUvDownload("win32", "x64"), /No release of uv is pinned for win32\/x64/);
});

test("listProgramInstallFolders and mergeProgramPath use platform-specific install locations while preserving existing PATH precedence", async () => {
  const fakeMacHome = await mkdtemp(path.join(tmpdir(), "deep-dive-mac-nvm-"));
  try {
    const nvm20Bin = path.join(fakeMacHome, ".nvm", "versions", "node", "v20.11.0", "bin");
    const nvm22Bin = path.join(fakeMacHome, ".nvm", "versions", "node", "v22.4.0", "bin");
    await Promise.all([mkdir(nvm20Bin, { recursive: true }), mkdir(nvm22Bin, { recursive: true })]);

    const macFolders = listProgramInstallFolders("darwin", {}, fakeMacHome);
    assert.ok(macFolders.includes(path.join(fakeMacHome, ".local", "bin")));
    assert.ok(macFolders.includes(path.join(fakeMacHome, ".volta", "bin")));
    assert.ok(macFolders.includes(path.join(fakeMacHome, ".npm-global", "bin")));
    assert.ok(macFolders.includes(path.join(fakeMacHome, ".local", "share", "fnm", "aliases", "default", "bin")));
    assert.ok(macFolders.includes(nvm22Bin));
    assert.ok(macFolders.includes(nvm20Bin));
    assert.ok(macFolders.indexOf(nvm22Bin) < macFolders.indexOf(nvm20Bin), "newer nvm node version should take precedence");
    assert.ok(macFolders.includes("/opt/homebrew/bin"));
    assert.ok(macFolders.includes("/usr/local/bin"));
  } finally {
    await rm(fakeMacHome, { recursive: true, force: true });
  }

  const linuxFolders = listProgramInstallFolders("linux", { NVM_BIN: "/home/scientist/.nvm/versions/node/v24.0.0/bin" }, "/home/scientist");
  assert.ok(linuxFolders.includes("/home/scientist/.local/bin"));
  assert.ok(linuxFolders.includes("/home/scientist/.nvm/versions/node/v24.0.0/bin"));
  assert.ok(linuxFolders.includes("/usr/local/bin"));
  assert.ok(linuxFolders.includes("/usr/bin"));
  assert.ok(!linuxFolders.includes("/opt/homebrew/bin"));

  const merged = mergeProgramPath({ PATH: "/custom/bin::/usr/bin" }, ["/login/shell/bin"], "linux", "/home/scientist");
  const entries = merged.PATH!.split(path.delimiter);
  assert.equal(entries[0], "/custom/bin");
  assert.equal(entries[1], "/usr/bin");
  assert.equal(entries[2], "/login/shell/bin");
  assert.ok(!entries.includes(""));
  assert.equal(entries.filter((entry) => entry === "/usr/bin").length, 1);
});

test("defaultUserDataParent and install hints match macOS and Linux conventions", () => {
  assert.equal(defaultUserDataParent("darwin", {}, "/Users/scientist"), "/Users/scientist/Library/Application Support");
  assert.equal(defaultUserDataParent("linux", {}, "/home/scientist"), "/home/scientist/.local/share");
  assert.equal(defaultUserDataParent("linux", { XDG_DATA_HOME: "/data/xdg" }, "/home/scientist"), "/data/xdg");
  assert.equal(defaultUserDataParent("linux", { XDG_DATA_HOME: "relative/path" }, "/home/scientist"), "/home/scientist/.local/share");

  assert.equal(popplerInstallHint("darwin"), "Install poppler with: brew install poppler");
  assert.match(popplerInstallHint("linux"), /poppler-utils/);
  assert.doesNotMatch(popplerInstallHint("linux"), /brew/);

  assert.equal(uvInstallHint("darwin"), "Installing it with `brew install uv` also works.");
  assert.match(uvInstallHint("linux"), /astral\.sh\/uv\/install\.sh/);
  assert.doesNotMatch(uvInstallHint("linux"), /brew/);
});

test("buildSandboxedCommand builds sandbox-exec on macOS, bubblewrap on Linux, and refuses rather than running unsandboxed when bwrap is missing", () => {
  const macCmd = buildSandboxedCommand("/boards/b1", "/data/cache", "/boards/b1/python/python", ["script.py"], { platform: "darwin" });
  assert.equal(macCmd.command, "/usr/bin/sandbox-exec");
  assert.equal(macCmd.isBubblewrap, false);
  assert.ok(macCmd.args.includes("BOARD=/boards/b1"));
  assert.ok(macCmd.args.includes("CACHE=/data/cache"));
  assert.deepEqual(macCmd.args.slice(-2), ["/boards/b1/python/python", "script.py"]);

  const linuxCmd = buildSandboxedCommand("/boards/b1", "/data/cache", "/boards/b1/python/python", ["script.py"], {
    platform: "linux",
    bwrapPath: "/usr/bin/bwrap",
    homeDir: "/nonexistent/home",
  });
  assert.equal(linuxCmd.command, "/usr/bin/bwrap");
  assert.equal(linuxCmd.isBubblewrap, true);
  // Allowlisted system runtime binds only — never mounts `/` or `$HOME`.
  assert.ok(!linuxCmd.args.some((arg, i) => arg === "--ro-bind" && linuxCmd.args[i + 1] === "/"));
  assert.ok(linuxCmd.args.some((arg, i) => arg === "--ro-bind" && linuxCmd.args[i + 1] === "/usr"));
  assert.ok(linuxCmd.args.some((arg, i) => arg === "--dev" && linuxCmd.args[i + 1] === "/dev"));
  assert.ok(linuxCmd.args.some((arg, i) => arg === "--proc" && linuxCmd.args[i + 1] === "/proc"));
  assert.ok(linuxCmd.args.some((arg, i) => arg === "--tmpfs" && linuxCmd.args[i + 1] === "/tmp"));
  assert.ok(linuxCmd.args.includes("--unshare-ipc"));
  assert.deepEqual(linuxCmd.args.slice(-19), [
    "--bind", "/boards/b1", "/boards/b1",
    "--bind", "/data/cache", "/data/cache",
    "--remount-ro", "/",
    "--remount-ro", "/run",
    "--remount-ro", "/tmp",
    "--unshare-pid",
    "--die-with-parent",
    "--chdir", "/boards/b1",
    "--",
    "/boards/b1/python/python",
    "script.py",
  ]);

  assert.throws(
    () => buildSandboxedCommand("/boards/b1", "/data/cache", "/boards/b1/python/uv", ["venv"], { platform: "linux", bwrapPath: null }),
    (error: unknown) => {
      assert.ok(error instanceof SandboxUnavailableError);
      assert.match(error.message, /bubblewrap.*bwrap.*not found/i);
      assert.match(error.message, /apt install bubblewrap/);
      return true;
    },
  );

  assert.throws(
    () => buildSandboxedCommand("/boards/b1", "/data/cache", "/boards/b1/python/uv", ["venv"], { platform: "win32" }),
    SandboxUnavailableError,
  );
});

test("readLoginShellPath falls back to a POSIX shell if $SHELL rejects -lc, and kills the child process group on timeout", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "deep-dive-shell-test-"));
  try {
    // 1. $SHELL rejects -lc (like tcsh/nu) -> falls back to /bin/zsh (macOS) or /bin/bash (Linux) and still reads PATH.
    const badShell = path.join(dir, "bad-shell");
    await writeFile(badShell, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await chmod(badShell, 0o755);
    const folders = await readLoginShellPath(process.platform, { ...process.env, HOME: dir, SHELL: badShell }, 3000);
    assert.ok(folders.length > 0);
    assert.ok(folders.every((folder) => path.isAbsolute(folder)));

    // 2. Hanging $SHELL that spawns a child sleep times out promptly and kills the whole child process group.
    const marker = String(6800 + (process.pid % 200));
    const hangingShell = path.join(dir, "hang-shell");
    await writeFile(hangingShell, `#!/bin/sh\nsleep ${marker} &\nwait\n`, { mode: 0o755 });
    await chmod(hangingShell, 0o755);
    const startedAt = Date.now();
    // Put hangingShell as $SHELL; after it times out, fallback POSIX shell succeeds, and the hanging shell's sleep must be gone.
    const fallbackFolders = await readLoginShellPath(process.platform, { ...process.env, HOME: dir, SHELL: hangingShell }, 250);
    assert.ok(Date.now() - startedAt < 4000);
    assert.ok(fallbackFolders.length > 0);
    assert.equal(await waitUntilGone(`sleep ${marker}`), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
