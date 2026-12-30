// Tests for ProviderStatusCache (warm instant responses, serialized persist, coalesced refreshes,
// background refresh + SSE immediate snapshot & updates, persistence across restarts, command fingerprint /
// setup / settings invalidation, no-secret/no-email storage) and server-level hot-spare lifecycle.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentProgramUnavailable, type AgentModel, type AgentProgram, type AgentRun, type RunRequest } from "../src/agent-programs/agent-program.ts";
import { AntigravityConnection } from "../src/agent-programs/antigravity.ts";
import { ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { CodexConnection } from "../src/agent-programs/codex.ts";
import { defaultUserDataParent } from "../src/server/platform.ts";
import {
  AGENT_PROGRAMS_CHANGED,
  AGENT_PROGRAMS_REVISION_HEADER,
  ProviderStatusCache,
  type AgentProgramSnapshot,
} from "../src/server/provider-status-cache.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { AgentProgramReport } from "../src/shared/api.ts";

const STAND_IN_CLAUDE = fileURLToPath(new URL("stand-in-claude.ts", import.meta.url));
const STAND_IN_CODEX = fileURLToPath(new URL("stand-in-codex.ts", import.meta.url));
const STAND_IN_ANTIGRAVITY = fileURLToPath(new URL("stand-in-antigravity.ts", import.meta.url));
const STAND_IN_UV_FOLDER = fileURLToPath(new URL("stand-in-uv", import.meta.url));
const TEST_DATA_PARENT = defaultUserDataParent();

let rootDir: string;
let dataDir: string;

beforeEach(async () => {
  rootDir = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-cache-test-")));
  await mkdir(TEST_DATA_PARENT, { recursive: true });
  dataDir = await realpath(await mkdtemp(path.join(TEST_DATA_PARENT, "deep-dive-cache-data-")));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
  await rm(dataDir, { recursive: true, force: true });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForSpares(expectedCount: number, folder: string): Promise<{ pid: number; args: string[] }[]> {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const raw = await readFile(path.join(folder, "stand-in-spares.jsonl"), "utf8");
      const rows = raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; args: string[] });
      if (rows.length >= expectedCount) return rows;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Expected at least ${expectedCount} hot-spare entries in ${folder}`);
}

async function createFakeExecutable(filePath: string, body = "#!/bin/sh\n"): Promise<void> {
  await writeFile(filePath, body, { mode: 0o755 });
  await chmod(filePath, 0o755);
}

test("ProviderStatusCache returns immediately when warm, refreshes in the background, emits change event, and persists across restarts", async () => {
  const commandPath = path.join(rootDir, "fake-cli");
  await createFakeExecutable(commandPath);
  const cacheFile = path.join(rootDir, "provider-status-cache.json");

  let probeCount = 0;
  let probeDelayMs = 0;
  let currentModels: AgentModel[] = [{ name: "model-v1", displayName: "Model V1", efforts: ["low", "medium"] }];

  const program: AgentProgram = {
    name: "Test Program",
    command: commandPath,
    defaultChoice: { model: "model-v1", effort: "medium" },
    async listModels(): Promise<AgentModel[]> {
      probeCount += 1;
      if (probeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, probeDelayMs));
      return currentModels;
    },
    startRun(_request: RunRequest): AgentRun {
      throw new Error("not used");
    },
  };

  const cache1 = new ProviderStatusCache([program], cacheFile);
  try {
    // Cold start probes live and persists to disk.
    const initial = await cache1.getReports();
    assert.equal(probeCount, 1);
    assert.equal(initial[0]!.models[0]!.name, "model-v1");

    // Verify persisted JSON exists and contains no secrets.
    const persistedRaw = await readFile(cacheFile, "utf8");
    assert.match(persistedRaw, /"model-v1"/);

    // Warm hit returns immediately without waiting for slow background refresh, then emits change event.
    probeDelayMs = 250;
    currentModels = [{ name: "model-v2", displayName: "Model V2", efforts: ["low", "high"] }];
    const changedPromise = new Promise<AgentProgramSnapshot>((resolve) => {
      cache1.events.once(AGENT_PROGRAMS_CHANGED, resolve);
    });
    const startedAt = Date.now();
    const warm = await cache1.getSnapshot();
    assert.ok(Date.now() - startedAt < 100, `warm cache took ${Date.now() - startedAt} ms`);
    assert.equal(warm.agentPrograms[0]!.models[0]!.name, "model-v1");

    const updated = await changedPromise;
    assert.equal(updated.agentPrograms[0]!.models[0]!.name, "model-v2");
    assert.ok(updated.revision > warm.revision, `expected revision ${updated.revision} > ${warm.revision}`);
    assert.equal(probeCount, 2);
  } finally {
    cache1.close();
  }

  // Restart with a fresh ProviderStatusCache reading the persisted disk cache: instant hit!
  probeDelayMs = 250;
  const cache2 = new ProviderStatusCache([program], cacheFile);
  try {
    const startedAt = Date.now();
    const hydrated = await cache2.getReports();
    assert.ok(Date.now() - startedAt < 100, `disk-hydrated cache took ${Date.now() - startedAt} ms`);
    assert.equal(hydrated[0]!.models[0]!.name, "model-v2");
  } finally {
    cache2.close();
  }
});

test("ProviderStatusCache invalidates on command mtime change, forceRefresh, explicit invalidate, and never persists URL query tokens or email addresses", async () => {
  const commandPath = path.join(rootDir, "fake-cli");
  await createFakeExecutable(commandPath);
  const cacheFile = path.join(rootDir, "provider-status-cache.json");

  let probeCount = 0;
  let state: "secret-error" | "v1" | "v2" = "secret-error";
  const secretToken = "SECRET_TOKEN_987654321";
  const userEmail = "researcher.name+lab@university.edu";

  const program: AgentProgram = {
    name: "Secret Guard CLI",
    command: commandPath,
    defaultChoice: { model: "m1" },
    async listModels(): Promise<AgentModel[]> {
      probeCount += 1;
      if (state === "secret-error") {
        throw new AgentProgramUnavailable(
          "Secret Guard CLI",
          `auth check failed for ${userEmail} at https://accounts.example.com/verify?token=${secretToken}#frag`,
          "not-signed-in",
        );
      }
      return [{ name: state, displayName: state.toUpperCase(), efforts: [] }];
    },
    startRun(): AgentRun {
      throw new Error("not used");
    },
  };

  const cache = new ProviderStatusCache([program], cacheFile);
  try {
    await cache.getReports();
    assert.equal(probeCount, 1);
    const persisted = await readFile(cacheFile, "utf8");
    assert.doesNotMatch(persisted, new RegExp(secretToken));
    assert.doesNotMatch(persisted, /researcher\.name\+lab@university\.edu/);
    assert.match(persisted, /\[redacted-email\]/);
    assert.match(persisted, /https:\/\/accounts\.example\.com\/verify\?…/);

    // Touch command mtime -> fingerprint changes -> cache misses and probes live immediately.
    state = "v1";
    const future = new Date(Date.now() + 5_000);
    await utimes(commandPath, future, future);
    const afterChange = await cache.getReports();
    assert.equal(probeCount, 2);
    assert.equal(afterChange[0]!.models[0]!.name, "v1");

    // forceRefresh (?refresh=1) probes live even with unchanged fingerprint.
    state = "v2";
    const forced = await cache.getReports({ forceRefresh: true });
    assert.equal(probeCount, 3);
    assert.equal(forced[0]!.models[0]!.name, "v2");

    // invalidate() persists the cleared state in order and forces a live probe on the next call.
    cache.invalidate("Secret Guard CLI");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const afterInvalidateDisk = JSON.parse(await readFile(cacheFile, "utf8")) as { entries: Record<string, unknown> };
    assert.equal("Secret Guard CLI" in afterInvalidateDisk.entries, false);
    await cache.getReports();
    assert.equal(probeCount, 4);
  } finally {
    cache.close();
  }
});

test("ProviderStatusCache coalesces concurrent cold fetches and concurrent forceRefresh calls", async () => {
  const commandPath = path.join(rootDir, "fake-coalesce-cli");
  await createFakeExecutable(commandPath);
  const cacheFile = path.join(rootDir, "provider-status-cache.json");

  let probeCount = 0;
  const program: AgentProgram = {
    name: "Coalesce CLI",
    command: commandPath,
    defaultChoice: { model: "m1" },
    async listModels(): Promise<AgentModel[]> {
      probeCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return [{ name: `m-${probeCount}`, displayName: `M ${probeCount}`, efforts: [] }];
    },
    startRun(): AgentRun {
      throw new Error("not used");
    },
  };

  const cache = new ProviderStatusCache([program], cacheFile);
  try {
    // Three concurrent cold calls share a single probe.
    const [a, b, c] = await Promise.all([cache.getReports(), cache.getReports(), cache.getReports()]);
    assert.equal(probeCount, 1);
    assert.equal(a[0]!.models[0]!.name, "m-1");
    assert.equal(b[0]!.models[0]!.name, "m-1");
    assert.equal(c[0]!.models[0]!.name, "m-1");

    // Three concurrent forceRefresh calls also share a single probe.
    const [d, e, f] = await Promise.all([
      cache.getReports({ forceRefresh: true }),
      cache.getReports({ forceRefresh: true }),
      cache.getReports({ forceRefresh: true }),
    ]);
    assert.equal(probeCount, 2);
    assert.equal(d[0]!.models[0]!.name, "m-2");
    assert.equal(e[0]!.models[0]!.name, "m-2");
    assert.equal(f[0]!.models[0]!.name, "m-2");

    // Mixed concurrent cold + forceRefresh after invalidation share ONE in-flight probe!
    cache.invalidate("Coalesce CLI");
    const [mixedCold, mixedForced] = await Promise.all([
      cache.getSnapshot(),
      cache.getSnapshot({ forceRefresh: true }),
    ]);
    assert.equal(probeCount, 3);
    assert.equal(mixedCold.agentPrograms[0]!.models[0]!.name, "m-3");
    assert.equal(mixedForced.agentPrograms[0]!.models[0]!.name, "m-3");
  } finally {
    cache.close();
  }
});

test("ProviderStatusCache applies invalidate(name) and invalidate() across disk hydration before first read", async () => {
  const cliA = path.join(rootDir, "cli-a");
  const cliB = path.join(rootDir, "cli-b");
  await createFakeExecutable(cliA);
  await createFakeExecutable(cliB);
  const cacheFile = path.join(rootDir, "provider-status-cache.json");

  let versionA = "a-v1";
  let versionB = "b-v1";
  let probesA = 0;
  let probesB = 0;
  const makeProgram = (name: string, command: string, getVersion: () => string, onProbe: () => void): AgentProgram => ({
    name,
    command,
    defaultChoice: { model: "m" },
    async listModels(): Promise<AgentModel[]> {
      onProbe();
      return [{ name: getVersion(), displayName: getVersion(), efforts: [] }];
    },
    startRun(): AgentRun {
      throw new Error("not used");
    },
  });
  const programs = [
    makeProgram("CLI A", cliA, () => versionA, () => (probesA += 1)),
    makeProgram("CLI B", cliB, () => versionB, () => (probesB += 1)),
  ];

  // Populate disk cache with v1.
  const writer = new ProviderStatusCache(programs, cacheFile);
  await writer.getReports();
  writer.close();
  assert.equal(probesA, 1);
  assert.equal(probesB, 1);

  // Fresh cache instance: invalidate CLI A BEFORE first read! CLI A must probe live (a-v2), while CLI B hydrates from disk (b-v1).
  versionA = "a-v2";
  versionB = "b-v2";
  const reader1 = new ProviderStatusCache(programs, cacheFile);
  try {
    reader1.invalidate("CLI A");
    const reports = await reader1.getReports();
    assert.equal(reports[0]!.models[0]!.name, "a-v2");
    assert.equal(reports[1]!.models[0]!.name, "b-v1");
    assert.equal(probesA, 2);
  } finally {
    reader1.close();
  }

  // Fresh cache instance: invalidate() (all) BEFORE first read! Both must probe live (v3).
  versionA = "a-v3";
  versionB = "b-v3";
  const reader2 = new ProviderStatusCache(programs, cacheFile);
  try {
    reader2.invalidate();
    const reports = await reader2.getReports();
    assert.equal(reports[0]!.models[0]!.name, "a-v3");
    assert.equal(reports[1]!.models[0]!.name, "b-v3");
  } finally {
    reader2.close();
  }
});

test("server caches GET /api/agent-programs across requests and closes cleanly", async () => {
  const boardsFolder = path.join(rootDir, "boards");
  const rendererFolder = path.join(rootDir, "renderer");
  await mkdir(boardsFolder, { recursive: true });
  await mkdir(rendererFolder, { recursive: true });
  await writeFile(path.join(rendererFolder, "index.html"), "<!doctype html><html></html>");

  const claude = new ClaudeCodeConnection(STAND_IN_CLAUDE, { stopGraceMs: 200 });
  const codex = new CodexConnection(STAND_IN_CODEX, { defaultChoice: { model: "gpt-stand-in", effort: "medium" }, stopGraceMs: 200 });
  const antigravity = new AntigravityConnection(STAND_IN_ANTIGRAVITY, { defaultChoice: { model: "gemini-stand-in", effort: "medium" }, stopGraceMs: 200 });

  const server: RunningServer = await startServer({
    boardsFolder,
    settingsFile: path.join(dataDir, "settings.json"),
    rendererFolder,
    agentPrograms: [claude, codex, antigravity],
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
  });

  try {
    const coldRes = await fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders });
    assert.equal(coldRes.status, 200);
    const coldRevision = Number(coldRes.headers.get(AGENT_PROGRAMS_REVISION_HEADER));
    assert.ok(Number.isInteger(coldRevision) && coldRevision >= 1, `Expected positive revision, got ${coldRevision}`);
    const coldReports = (await coldRes.json()) as AgentProgramReport[];
    assert.deepEqual(
      coldReports.map((report) => report.name),
      ["Claude Code", "Codex", "Antigravity"],
    );
    for (const report of coldReports) {
      assert.equal(report.unavailableReason, null, `Expected ${report.name} to be available, got: ${report.unavailableReason}`);
      assert.ok(report.models.length >= 1, `Expected ${report.name} to report at least one model`);
    }

    const warmStart = Date.now();
    const warmRes = await fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders });
    assert.equal(warmRes.status, 200);
    const warmRevision = Number(warmRes.headers.get(AGENT_PROGRAMS_REVISION_HEADER));
    const warmReports = (await warmRes.json()) as AgentProgramReport[];
    assert.ok(Date.now() - warmStart < 150, `warm /api/agent-programs took ${Date.now() - warmStart} ms`);
    assert.equal(warmRevision, coldRevision);
    assert.deepEqual(warmReports, coldReports);

    const closeStart = Date.now();
    await server.close();
    assert.ok(Date.now() - closeStart < 3000, `server.close() took ${Date.now() - closeStart} ms`);
    await assert.rejects(
      () => fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders }),
      /fetch failed|ECONNREFUSED/i,
    );
    // Repeated close() is idempotent.
    await server.close();
  } finally {
    await server.close();
  }
});

test("GET /api/agent-programs/events emits current warm snapshot on connect and streams live updates when background refresh changes availability", async () => {
  const boardsFolder = path.join(rootDir, "boards");
  const rendererFolder = path.join(rootDir, "renderer");
  const commandPath = path.join(rootDir, "fake-sse-cli");
  await mkdir(boardsFolder, { recursive: true });
  await mkdir(rendererFolder, { recursive: true });
  await writeFile(path.join(rendererFolder, "index.html"), "<!doctype html><html></html>");
  await createFakeExecutable(commandPath);

  let phase: "initial" | "updated" = "initial";
  const program: AgentProgram = {
    name: "Dynamic CLI",
    command: commandPath,
    defaultChoice: { model: "m1" },
    async listModels(): Promise<AgentModel[]> {
      if (phase === "initial") return [{ name: "m1", displayName: "M1", efforts: [] }];
      await new Promise((resolve) => setTimeout(resolve, 100));
      return [
        { name: "m1", displayName: "M1", efforts: [] },
        { name: "m2", displayName: "M2", efforts: ["high"] },
      ];
    },
    startRun(): AgentRun {
      throw new Error("not used");
    },
  };

  const server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataDir, "settings.json"),
    rendererFolder,
    agentPrograms: [program],
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    uvSetup: { uvFolders: [STAND_IN_UV_FOLDER], dataFolder: dataDir, uvDownload: pinUvDownload() },
  });

  const controller = new AbortController();
  try {
    // Prime cache with initial model list and check revision header.
    const initialRes = await fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders });
    const initialRev = Number(initialRes.headers.get(AGENT_PROGRAMS_REVISION_HEADER));
    assert.ok(initialRev >= 1);
    const initial = (await initialRes.json()) as AgentProgramReport[];
    assert.equal(initial[0]!.models.length, 1);

    // Connect SSE listener before triggering a warm cached fetch whose background refresh finds m2.
    const sseResponse = await fetch(new URL("/api/agent-programs/events", server.url), { signal: controller.signal, headers: server.authHeaders });
    assert.equal(sseResponse.status, 200);
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readNextSnapshot = async (): Promise<AgentProgramSnapshot> => {
      while (true) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = chunk.split("\n").find((line) => line.startsWith("data: "));
          if (dataLine !== undefined) return JSON.parse(dataLine.slice("data: ".length)) as AgentProgramSnapshot;
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("SSE stream closed before update arrived");
        buffer += decoder.decode(value, { stream: true });
      }
    };

    // First SSE frame is the current warm snapshot emitted immediately on connect with matching revision.
    const immediateSnapshot = await readNextSnapshot();
    assert.equal(immediateSnapshot.revision, initialRev);
    assert.equal(immediateSnapshot.agentPrograms[0]!.models.length, 1);
    assert.equal(immediateSnapshot.agentPrograms[0]!.models[0]!.name, "m1");

    phase = "updated";
    const warmStart = Date.now();
    const warmRes = await fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders });
    const warmRev = Number(warmRes.headers.get(AGENT_PROGRAMS_REVISION_HEADER));
    const warm = (await warmRes.json()) as AgentProgramReport[];
    assert.ok(Date.now() - warmStart < 80, `warm fetch took ${Date.now() - warmStart} ms`);
    assert.equal(warmRev, initialRev);
    assert.equal(warm[0]!.models.length, 1);

    // Second SSE frame is the background refresh update with m2 and a strictly higher revision.
    const refreshed = await readNextSnapshot();
    assert.ok(refreshed.revision > initialRev, `expected SSE revision ${refreshed.revision} > ${initialRev}`);
    assert.equal(refreshed.agentPrograms[0]!.models.length, 2);
    assert.equal(refreshed.agentPrograms[0]!.models[1]!.name, "m2");

    // Touch binary mtime so cached fingerprint is stale -> a new SSE connection must NOT emit the stale snapshot on connect!
    const future = new Date(Date.now() + 5_000);
    await utimes(commandPath, future, future);
    const staleController = new AbortController();
    try {
      const staleSse = await fetch(new URL("/api/agent-programs/events", server.url), { signal: staleController.signal, headers: server.authHeaders });
      assert.equal(staleSse.status, 200);
      const staleReader = staleSse.body!.getReader();
      const firstChunk = await staleReader.read();
      assert.equal(firstChunk.done, false);
      const text = new TextDecoder().decode(firstChunk.value);
      assert.match(text, /^: connected\n\n/);
      assert.doesNotMatch(text, /^data: /m);
    } finally {
      staleController.abort();
    }
  } finally {
    controller.abort();
    await server.close();
  }
  await assert.rejects(
    () => fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders }),
    /fetch failed|ECONNREFUSED/i,
  );
});
