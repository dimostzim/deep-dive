// Regression tests for the filesystem worker: which Python runs it, what reaches that Python, and how a worker
// that stalls, answers out of order or is shut down fails its operations instead of freezing every board.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { BoardStore, NotARealFolder, readConfinedTextFile, removeConfinedTree } from "../src/server/board-store.ts";
import {
  configureFilesystemWorker,
  DEFAULT_FILESYSTEM_WORKER_LIMITS,
  disposeFilesystemWorker,
  FilesystemOperationInterrupted,
  FilesystemWorkerBusy,
  FilesystemWorkerUnavailable,
  INSTALLING_PYTHON_MESSAGE,
  NO_PYTHON_MESSAGE,
  readFilesystemWorkerStatus,
  runConfinedFsOp,
  SYSTEM_PYTHON,
} from "../src/server/confined-fs.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer } from "../src/server/server.ts";

const RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));
/** A Python that runs nothing of the worker: it answers the version check, records its process id, and then does `behaviour` with the first request. */
/**
 * A worker Python that hands everything to the system Python, except as `config.json` beside it says: after a reply
 * naming `swapAfterStatOf` as a file, it puts a link to `outside` in the place of the folder `swapFolder`, once; it
 * stalls on a request for one of `stallOps`, and stalls instead of running the add-source script when `stallSources`.
 */
const PROXY_PYTHON_SCRIPT = `import json, os, subprocess, sys, time
real_python, config_file = sys.argv[1:3]
args = sys.argv[3:]
config = json.load(open(config_file))
script = " ".join(args)
def stall():
    with open(config["pidFile"], "a") as pids:
        pids.write(f"{os.getpid()}\\n")
    time.sleep(600)
if "HANDLERS" not in script:
    if config.get("stallSources") and "real_board = sys.argv" in script:
        stall()
    os.execv(real_python, [real_python] + args)
worker = subprocess.Popen([real_python] + args, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
while True:
    request = sys.stdin.buffer.readline()
    if not request:
        break
    if any(f'"{op}"'.encode() in request for op in config.get("stallOps", [])):
        stall()
    worker.stdin.write(request)
    worker.stdin.flush()
    reply = worker.stdout.readline()
    target = config.get("swapAfterStatOf")
    if target and b'"kind": "file"' in reply and json.dumps(target).encode() in reply and not os.path.islink(config["swapFolder"]):
        os.rename(config["swapFolder"], config["swapFolder"] + "-moved")
        os.symlink(config["outside"], config["swapFolder"])
    sys.stdout.buffer.write(reply)
    sys.stdout.buffer.flush()
`;
const FAKE_WORKER_BEHAVIOURS = {
  stalls: "read request; exec sleep 600",
  "answers garbage": "read request; echo 'not json'; exec sleep 600",
  "answers another id": `read request; echo '{"id": 999999, "status": "ok"}'; exec sleep 600`,
};

describe("filesystem worker", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    configureFilesystemWorker({ systemPython: SYSTEM_PYTHON });
    await disposeFilesystemWorker();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function makeRoot(): Promise<string> {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-worker-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    return root;
  }

  async function writeProgram(filePath: string, body: string): Promise<string> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return filePath;
  }

  /** Puts a `python3` that leaves `marker` behind first on the PATH, for the rest of the test. */
  async function plantPathPython(root: string): Promise<string> {
    const marker = path.join(root, "path-python-ran");
    await writeProgram(path.join(root, "path-bin", "python3"), `: > '${marker}'\nexec ${SYSTEM_PYTHON} "$@"`);
    const previousPath = process.env.PATH;
    process.env.PATH = `${path.join(root, "path-bin")}:${previousPath ?? ""}`;
    cleanups.push(async () => {
      process.env.PATH = previousPath;
    });
    return marker;
  }

  async function waitForExit(pid: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`worker process ${pid} is still running`);
  }

  /** Writes the proxy worker Python with `config` into its own folder, which an OS sandbox may read, and returns its program. */
  async function writeProxyPython(root: string, config: Record<string, unknown>): Promise<string> {
    const folder = path.join(root, "proxy-python");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "proxy.py"), PROXY_PYTHON_SCRIPT);
    await writeFile(path.join(folder, "config.json"), JSON.stringify({ pidFile: path.join(folder, "pids.txt"), ...config }));
    return await writeProgram(
      path.join(folder, "bin", "python3"),
      `exec ${SYSTEM_PYTHON} -I -S '${path.join(folder, "proxy.py")}' ${SYSTEM_PYTHON} '${path.join(folder, "config.json")}' "$@"`,
    );
  }

  async function readPids(pidFile: string): Promise<number[]> {
    return (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
  }

  test("with no usable system Python and none of the app's own, board files are neither read nor written, and no python3 from the PATH runs", async () => {
    const root = await makeRoot();
    const pathPythonMarker = await plantPathPython(root);
    const boardsFolder = path.join(root, "boards");
    await mkdir(boardsFolder);
    await writeFile(path.join(root, "sample.txt"), "sample\n");
    await writeFile(path.join(root, "readable.txt"), "readable\n");
    configureFilesystemWorker({ systemPython: path.join(root, "no-such-folder", "python3") });

    await assert.rejects(readConfinedTextFile(root, ["readable.txt"], 1024), (error: Error) => {
      assert.ok(error instanceof FilesystemWorkerUnavailable);
      assert.equal(error.message, NO_PYTHON_MESSAGE);
      return true;
    });
    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, path.join(root, "data"));
    await assert.rejects(
      store.createBoard({ name: "No Python", sourcePaths: [path.join(root, "sample.txt")], interestLine: "" }),
      FilesystemWorkerUnavailable,
    );
    assert.equal(existsSync(path.join(boardsFolder, "No Python", "sources", "sample.txt")), false);
    assert.equal(existsSync(pathPythonMarker), false, "a python3 found on the PATH was run");
  });

  test("with no usable system Python, the worker waits for the app's own Python and runs it isolated, with an empty environment, at /", async () => {
    const root = await makeRoot();
    const pathPythonMarker = await plantPathPython(root);
    const boardsFolder = path.join(root, "boards");
    await mkdir(boardsFolder);
    await writeFile(path.join(root, "sample.txt"), "sample\n");
    const record = path.join(root, "app-python-calls.txt");
    const appPython = await writeProgram(
      path.join(root, "data", "python", "bin", "python3"),
      `{ echo "cwd=$(pwd)"; env; printf 'arg=%s\\n' "$@"; } >> '${record}'\nexec ${SYSTEM_PYTHON} "$@"`,
    );
    let finishInstall!: () => void;
    const installed = new Promise<void>((resolve) => {
      finishInstall = resolve;
    });
    configureFilesystemWorker({
      systemPython: path.join(root, "no-such-folder", "python3"),
      installAppPython: async () => {
        await installed;
        return appPython;
      },
    });
    process.env.DEEP_DIVE_TEST_SECRET = "application-secret";
    process.env.PYTHONPATH = root;
    cleanups.push(async () => {
      delete process.env.DEEP_DIVE_TEST_SECRET;
      delete process.env.PYTHONPATH;
    });

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, path.join(root, "data"));
    const creating = store.createBoard({ name: "App Python", sourcePaths: [path.join(root, "sample.txt")], interestLine: "" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const waiting = readFilesystemWorkerStatus();
    assert.equal(waiting.status, "installing");
    assert.deepEqual(waiting, { status: "installing", message: INSTALLING_PYTHON_MESSAGE });
    finishInstall();
    const created = await creating;
    assert.deepEqual(created.sourceNames, ["sample.txt"]);
    assert.deepEqual((await store.listBoards()).map((board) => board.id), [created.id]);

    const calls = await readFile(record, "utf8");
    assert.match(calls, /^HANDLERS = \{/m, "the worker did not run on the app's own Python");
    assert.doesNotMatch(calls, /application-secret|DEEP_DIVE_TEST_SECRET|PYTHONPATH/);
    for (const call of calls.split(/^cwd=/m).slice(1)) {
      assert.match(call, /^\/\n/, "the Python did not start in /");
      assert.match(call, /^arg=-I$/m);
      assert.match(call, /^arg=-S$/m);
    }
    assert.equal(existsSync(pathPythonMarker), false, "a python3 found on the PATH was run");
  });

  for (const [behaviour, script] of Object.entries(FAKE_WORKER_BEHAVIOURS)) {
    test(`a worker that ${behaviour} fails its operation as interrupted and is stopped, and the next operation gets a new worker`, async () => {
      const root = await makeRoot();
      const pidFile = path.join(root, "pids.txt");
      const fakePython = await writeProgram(
        path.join(root, "python3"),
        `case "$*" in *HANDLERS*) ;; *) exec ${SYSTEM_PYTHON} "$@" ;; esac\necho $$ >> '${pidFile}'\n${script}`,
      );
      configureFilesystemWorker({ systemPython: fakePython }, { ...DEFAULT_FILESYSTEM_WORKER_LIMITS, operationTimeoutMs: 500 });
      const request = { op: "read_file", root, segments: ["missing.txt"], maxBytes: 1024 };

      await assert.rejects(runConfinedFsOp(request), FilesystemOperationInterrupted);
      const [firstPid] = await readPids(pidFile);
      await waitForExit(firstPid!);
      await assert.rejects(runConfinedFsOp(request), FilesystemOperationInterrupted);
      const pids = await readPids(pidFile);
      assert.equal(pids.length, 2);
      await waitForExit(pids[1]!);

      configureFilesystemWorker({ systemPython: SYSTEM_PYTHON });
      assert.equal((await runConfinedFsOp(request)).status, "missing");
    });
  }

  test("a stalled worker refuses operations past the queue limit at once, and disposal fails what waits and stops the process", async () => {
    const root = await makeRoot();
    const pidFile = path.join(root, "pids.txt");
    const fakePython = await writeProgram(
      path.join(root, "python3"),
      `case "$*" in *HANDLERS*) ;; *) exec ${SYSTEM_PYTHON} "$@" ;; esac\necho $$ >> '${pidFile}'\n${FAKE_WORKER_BEHAVIOURS.stalls}`,
    );
    configureFilesystemWorker({ systemPython: fakePython }, { ...DEFAULT_FILESYSTEM_WORKER_LIMITS, maxQueuedOperations: 1 });
    const request = { op: "read_file", root, segments: ["missing.txt"], maxBytes: 1024 };

    const inFlight = runConfinedFsOp(request);
    while (!existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 20));
    const waiting = runConfinedFsOp(request);
    await assert.rejects(runConfinedFsOp(request), FilesystemWorkerBusy);

    const failures = Promise.all([assert.rejects(inFlight, FilesystemOperationInterrupted), assert.rejects(waiting, FilesystemWorkerBusy)]);
    await disposeFilesystemWorker();
    await failures;
    await waitForExit((await readPids(pidFile))[0]!);
  });

  test("removal never acts on a path name: a folder on the way swapped for a link to an outside folder leaves the outside file in place", async () => {
    const root = await makeRoot();
    const board = path.join(root, "board");
    const outside = path.join(root, "outside");
    await mkdir(path.join(board, "notes"), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(board, "notes", "keep.txt"), "board copy\n");
    await writeFile(path.join(outside, "keep.txt"), "must survive\n");

    // The worker's own removal, which runs where no OS sandbox exists, refuses a link on the way.
    await symlink(outside, path.join(board, "linked"));
    for (const [segments, mode, refusal] of [
      [["linked", "keep.txt"], "remove-tree", "confinement"],
      [["linked"], "clear-contents", "not_dir"],
    ] as const) {
      assert.equal((await runConfinedFsOp({ op: "remove_entry", root: board, segments, mode })).status, refusal);
    }
    assert.equal(await readFile(path.join(outside, "keep.txt"), "utf8"), "must survive\n");

    // The folder is swapped for the link only after removeConfinedTree has checked the path.
    configureFilesystemWorker({
      systemPython: await writeProxyPython(root, {
        swapAfterStatOf: path.join(board, "notes", "keep.txt"),
        swapFolder: path.join(board, "notes"),
        outside,
      }),
    });
    await assert.rejects(removeConfinedTree(board, ["notes", "keep.txt"]), NotARealFolder);
    assert.ok((await lstat(path.join(board, "notes"))).isSymbolicLink(), "the proxy never swapped the folder, so the test checked nothing");
    assert.equal(await readFile(path.join(outside, "keep.txt"), "utf8"), "must survive\n");
    assert.equal(await readFile(path.join(board, "notes-moved", "keep.txt"), "utf8"), "board copy\n");
  });

  test("a removal or an added source whose Python stalls fails as interrupted at its deadline, and the process is stopped", async () => {
    const root = await makeRoot();
    const boardsFolder = path.join(root, "boards");
    await mkdir(path.join(boardsFolder, "board", "old-run"), { recursive: true });
    await writeFile(path.join(root, "sample.txt"), "sample\n");
    const limits = { ...DEFAULT_FILESYSTEM_WORKER_LIMITS, operationTimeoutMs: 1_000, longOperationTimeoutMs: 1_000 };

    // The removal may run inside the OS write sandbox, which lets the stalled Python write only inside the board.
    const removalPidFile = path.join(boardsFolder, "board", "pids.txt");
    configureFilesystemWorker({ systemPython: await writeProxyPython(root, { stallOps: ["remove_entry"], pidFile: removalPidFile }) }, limits);
    await assert.rejects(removeConfinedTree(path.join(boardsFolder, "board"), ["old-run"]), FilesystemOperationInterrupted);
    await waitForExit((await readPids(removalPidFile))[0]!);
    assert.ok(existsSync(path.join(boardsFolder, "board", "old-run")));

    configureFilesystemWorker({ systemPython: await writeProxyPython(root, { stallSources: true }) }, limits);
    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, path.join(root, "data"));
    await assert.rejects(
      store.createBoard({ name: "Stalled Source", sourcePaths: [path.join(root, "sample.txt")], interestLine: "" }),
      FilesystemOperationInterrupted,
    );
    await waitForExit((await readPids(path.join(root, "proxy-python", "pids.txt")))[0]!);
  });

  test("a server without a usable system Python answers board requests with the worker's message until its own Python is installed", async () => {
    const root = await makeRoot();
    const pathPythonMarker = await plantPathPython(root);
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    await Promise.all([mkdir(boardsFolder), mkdir(dataFolder)]);
    const gate = path.join(root, "install-may-finish");
    // A uv that, once the gate file exists, installs a Python 3.12 that hands over to the system Python.
    await writeProgram(
      path.join(root, "uv-bin", "uv"),
      [
        'if [ "$1" = --version ]; then echo "uv 0.11.16"; exit 0; fi',
        'if [ "$1" != python ] || [ "$2" != install ]; then exit 3; fi',
        `while [ ! -e '${gate}' ]; do sleep 0.05; done`,
        'mkdir -p "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin"',
        `printf '#!/bin/sh\\nexec ${SYSTEM_PYTHON} "$@"\\n' > "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin/python3.12"`,
        'chmod 755 "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin/python3.12"',
      ].join("\n"),
    );
    const server = await startServer({
      boardsFolder,
      settingsFile: path.join(dataFolder, "settings.json"),
      rendererFolder: RENDERER_FOLDER,
      agentPrograms: [new FakeAgentProgram([])],
      cardCheckIntervalMs: 25,
      openSourcePage: async () => {},
      openExternalLink: async () => {},
      openSignInLink: async () => {},
      uvSetup: { uvFolders: [path.join(root, "uv-bin")], dataFolder, uvDownload: pinUvDownload() },
      systemPython: path.join(root, "no-such-folder", "python3"),
    });
    cleanups.push(() => server.close());
    const listBoards = () => fetch(`${server.url}api/boards`, { headers: server.authHeaders });

    const whileInstalling = await listBoards();
    assert.equal(whileInstalling.status, 503);
    assert.equal(whileInstalling.headers.get("retry-after"), "3");
    assert.deepEqual(await whileInstalling.json(), { error: INSTALLING_PYTHON_MESSAGE });

    await writeFile(gate, "");
    const deadline = Date.now() + 10_000;
    let listed = await listBoards();
    while (listed.status === 503 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      listed = await listBoards();
    }
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), []);
    assert.equal(existsSync(pathPythonMarker), false, "a python3 found on the PATH was run");
  });

  for (const pythonState of ["ready", "still being installed"]) {
    test(`with Python ${pythonState}, a board folder renamed to start with a dot is left out of the board list and named there, and the board beside it opens`, async () => {
      const root = await makeRoot();
      const boardsFolder = path.join(root, "boards");
      const dataFolder = path.join(root, "data");
      const boardFile = JSON.stringify({ name: "Study", createdAt: new Date().toISOString() });
      await Promise.all([mkdir(path.join(boardsFolder, "Study"), { recursive: true }), mkdir(path.join(boardsFolder, ".Study"), { recursive: true }), mkdir(dataFolder)]);
      await Promise.all([writeFile(path.join(boardsFolder, "Study", "board.json"), boardFile), writeFile(path.join(boardsFolder, ".Study", "board.json"), boardFile)]);
      const gate = path.join(root, "install-may-finish");
      // As above: a uv that, once the gate file exists, installs a Python 3.12 that hands over to the system Python.
      await writeProgram(
        path.join(root, "uv-bin", "uv"),
        [
          'if [ "$1" = --version ]; then echo "uv 0.11.16"; exit 0; fi',
          'if [ "$1" != python ] || [ "$2" != install ]; then exit 3; fi',
          `while [ ! -e '${gate}' ]; do sleep 0.05; done`,
          'mkdir -p "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin"',
          `printf '#!/bin/sh\\nexec ${SYSTEM_PYTHON} "$@"\\n' > "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin/python3.12"`,
          'chmod 755 "$UV_PYTHON_INSTALL_DIR/cpython-3.12.99-test-none/bin/python3.12"',
        ].join("\n"),
      );
      const server = await startServer({
        boardsFolder,
        settingsFile: path.join(dataFolder, "settings.json"),
        rendererFolder: RENDERER_FOLDER,
        agentPrograms: [new FakeAgentProgram([])],
        cardCheckIntervalMs: 25,
        openSourcePage: async () => {},
        openExternalLink: async () => {},
        openSignInLink: async () => {},
        uvSetup: { uvFolders: [path.join(root, "uv-bin")], dataFolder, uvDownload: pinUvDownload() },
        systemPython: pythonState === "ready" ? SYSTEM_PYTHON : path.join(root, "no-such-folder", "python3"),
      });
      cleanups.push(() => server.close());
      const get = (urlPath: string) => fetch(`${server.url}${urlPath}`, { headers: server.authHeaders });

      await writeFile(gate, "");
      const deadline = Date.now() + 10_000;
      let listed = await get("api/boards");
      while (listed.status === 503 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        listed = await get("api/boards");
      }
      assert.equal(listed.status, 200, await listed.clone().text());
      assert.deepEqual(await listed.json(), [{ id: "Study", name: "Study" }]);
      const skipped = await get("api/skipped-board-folders");
      assert.equal(skipped.status, 200);
      assert.deepEqual(await skipped.json(), [path.join(boardsFolder, ".Study")]);
      assert.equal((await get("api/boards/Study")).status, 200);
      assert.equal((await get("api/boards/.Study")).status, 404);
    });
  }

  test("top-level await of server.close() settles after using both filesystem worker lanes and exits with code 0", async () => {
    const root = await makeRoot();
    const boardsFolder = path.join(root, "boards");
    const dataFolder = path.join(root, "data");
    const existingBoard = path.join(boardsFolder, "board-1");
    await Promise.all([mkdir(existingBoard, { recursive: true }), mkdir(dataFolder, { recursive: true })]);
    await writeFile(path.join(existingBoard, "board.json"), JSON.stringify({ name: "Board 1", createdAt: new Date().toISOString() }));
    const serverModuleUrl = pathToFileURL(fileURLToPath(new URL("../src/server/server.ts", import.meta.url))).href;
    const fakeProgramModuleUrl = pathToFileURL(fileURLToPath(new URL("../src/agent-programs/fake-agent-program.ts", import.meta.url))).href;
    const scriptPath = path.join(root, "close-server.mts");
    await writeFile(
      scriptPath,
      [
        `import { startServer } from ${JSON.stringify(serverModuleUrl)};`,
        `import { FakeAgentProgram } from ${JSON.stringify(fakeProgramModuleUrl)};`,
        `const server = await startServer({`,
        `  boardsFolder: ${JSON.stringify(boardsFolder)},`,
        `  settingsFile: ${JSON.stringify(path.join(dataFolder, "settings.json"))},`,
        `  rendererFolder: ${JSON.stringify(RENDERER_FOLDER)},`,
        `  agentPrograms: [new FakeAgentProgram([])],`,
        `  uvSetup: { uvFolders: [], dataFolder: ${JSON.stringify(dataFolder)} },`,
        `  openSourcePage: async () => {},`,
        `  openExternalLink: async () => {},`,
        `  openSignInLink: async () => {},`,
        `});`,
        `const listed = await fetch(new URL("/api/boards", server.url), { headers: server.authHeaders });`,
        `if (listed.status !== 200) throw new Error("GET /api/boards failed: " + listed.status);`,
        `const deleted = await fetch(new URL("/api/boards/board-1", server.url), { method: "DELETE", headers: server.authHeaders });`,
        `if (deleted.status !== 204) throw new Error("DELETE /api/boards/board-1 failed: " + deleted.status);`,
        `await server.close();`,
        `console.log("SERVER_CLOSED_CLEANLY");`,
      ].join("\n") + "\n",
    );

    const outcome = await promisify(execFile)(process.execPath, [scriptPath], { timeout: 20_000 }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (error: NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string }) => ({
        code: error.code,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? "",
      }),
    );
    assert.equal(outcome.code, 0, `expected exit code 0, got ${String(outcome.code)}; stderr:\n${outcome.stderr}`);
    assert.match(outcome.stdout, /^SERVER_CLOSED_CLEANLY$/m);
  });
});
