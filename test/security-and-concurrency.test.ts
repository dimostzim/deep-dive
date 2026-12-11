// Regression tests for local API authentication, body size limits, board-folder confinement,
// app-private authoritative board state, non-blocking bounded reads, and targeted-run concurrency.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fsPromises, { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, mock, test } from "node:test";
import { promisify } from "node:util";
import type { AgentModel, AgentProgram, AgentRun, RunRequest } from "../src/agent-programs/agent-program.ts";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { flushRunLog, openRunLog } from "../src/agent-programs/warm-session.ts";
import {
  BOARD_FILE,
  BoardNotFound,
  BoardStore,
  CARD_ORDER_FILE,
  CARDS_FOLDER,
  INTERACTION_LOG_FILE,
  InvalidBoardRequest,
  LAST_FINISHED_RUN_FILE,
  NotARealFolder,
  REMOVED_CARDS_FILE,
  SOURCES_FOLDER,
  USER_CARDS_FILE,
  countUserStatements,
  commitAcceptedMemoryVersion,
  ensureConfinedFolder,
  FINDINGS_ARCHIVE_FILE,
  readAcceptedMemorySnapshot,
  readBoardAtRunStart,
  readConfinedTextFile,
  readKnownCardIds,
  readLastFinishedRun,
  readMemoryVersions,
  readPinnedAndThumbsUpCardIds,
  removeConfinedTree,
  verifyConfinedPath,
  writeConfinedFile,
  writeLastFinishedRun,
} from "../src/server/board-store.ts";
import { createRunInstruction } from "../src/server/run-instruction.ts";
import { pinUvDownload } from "../src/server/python-environment.ts";
import { API_TOKEN_HEADER, SESSION_COOKIE_NAME, startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, StartExportPinnedResponse } from "../src/shared/api.ts";

const execFileAsync = promisify(execFile);
const STAND_IN_UV_FOLDER = path.resolve("test", "stand-in-uv");

function makeInsightCard(id: string, title: string) {
  return {
    id,
    html: `<!doctype html><html><head><meta name="card-width" content="1"></head><body><div class="figure"><svg width="100" height="50"></svg></div><h1>${title}</h1><p>Summary.</p></body></html>`,
    record: {
      kind: "insight" as const,
      restsOn: [id],
      reasoning: "Summary.",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      followUpQuestion: "What follows?",
    },
  };
}

function makeAnalysisSuggestionCard(id: string, title: string, code: string) {
  return {
    id,
    html: `<!doctype html><html><head><meta name="card-width" content="1"></head><body><div class="figure"><svg width="100" height="50"></svg></div><h1>${title}</h1><p>Analysis suggestion.</p></body></html>`,
    record: {
      kind: "suggestion" as const,
      reason: "Check effect size.",
      code,
      packages: [],
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      followUpQuestion: "Does it replicate?",
    },
  };
}

async function createTestServer(agentPrograms: AgentProgram[], options?: { embedTokenInHtml?: boolean; uvFolder?: string }) {
  const root = await mkdtemp(path.join(tmpdir(), "deep-dive-sec-"));
  const boardsFolder = path.join(root, "boards");
  const dataFolder = path.join(root, "data");
  const rendererFolder = path.join(root, "renderer");
  await Promise.all([mkdir(boardsFolder), mkdir(dataFolder), mkdir(rendererFolder)]);
  await writeFile(path.join(rendererFolder, "index.html"), '<!doctype html><html data-theme="{{theme}}"><head></head><body></body></html>');
  const sourceFile = path.join(root, "sample.txt");
  await writeFile(sourceFile, "sample data\n");

  const server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder,
    agentPrograms,
    cardCheckIntervalMs: 25,
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {},
    ...(options?.embedTokenInHtml === undefined ? {} : { embedTokenInHtml: options.embedTokenInHtml }),
    uvSetup: { uvFolders: [options?.uvFolder ?? STAND_IN_UV_FOLDER], dataFolder, uvDownload: pinUvDownload() },
  });

  return {
    root,
    boardsFolder,
    dataFolder,
    sourceFile,
    server,
    async waitForIdle(boardId: string): Promise<BoardReport> {
      for (let i = 0; i < 150; i++) {
        const res = await fetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url), {
          headers: server.authHeaders,
        });
        const board = (await res.json()) as BoardReport;
        if (board.run === null) return board;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Board ${boardId} did not become idle`);
    },
    async cleanup() {
      await server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("security, confinement, and targeted-run concurrency hardening", () => {
  let cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => {});
    }
  });

  test("per-launch API token blocks unauthenticated local processes while cookie+header auth works cleanly", async () => {
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A")]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    // Unauthenticated GET / and /api/* requests return 403.
    assert.equal((await fetch(ctx.server.url)).status, 403);
    assert.equal((await fetch(new URL("/api/boards", ctx.server.url))).status, 403);
    assert.equal(
      (await fetch(new URL("/api/boards", ctx.server.url), {
        method: "POST",
        headers: { [API_TOKEN_HEADER]: "wrong-token" },
        body: JSON.stringify({ name: "Hijack", sourcePaths: [ctx.sourceFile], interestLine: "" }),
      })).status,
      403,
    );
    assert.equal(
      (await fetch(new URL("/api/settings", ctx.server.url), {
        method: "PUT",
        body: JSON.stringify({ theme: "light" }),
      })).status,
      403,
    );

    // Authenticated GET /?token=... sets HttpOnly SameSite=Strict cookie and embeds meta token.
    const pageRes = await fetch(ctx.server.launchUrl);
    assert.equal(pageRes.status, 200);
    const setCookie = pageRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, new RegExp(`^${SESSION_COOKIE_NAME}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(";")[0]!;
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes(ctx.server.token));

    // Cookie alone cannot call JSON reads or mutations (prevents CSRF / cookie-only abuse).
    assert.equal((await fetch(new URL("/api/boards", ctx.server.url), { headers: { Cookie: cookiePair } })).status, 403);
    assert.equal(
      (await fetch(new URL("/api/settings", ctx.server.url), {
        method: "PUT",
        headers: { Cookie: cookiePair },
        body: JSON.stringify({ theme: "light" }),
      })).status,
      403,
    );

    // Header token creates board, and cookie authenticates card iframe HTML + SSE streams.
    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Authed", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);

    const cardWithCookie = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a`, ctx.server.url), {
      headers: { Cookie: cookiePair },
    });
    assert.equal(cardWithCookie.status, 200);

    const cardNoAuth = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a`, ctx.server.url));
    assert.equal(cardNoAuth.status, 403);

    // Electron mode (embedTokenInHtml: false) never leaks the token in GET / HTML.
    const electronCtx = await createTestServer([new FakeAgentProgram([])], { embedTokenInHtml: false });
    cleanups.push(() => electronCtx.cleanup());
    const electronPage = await fetch(electronCtx.server.url, { headers: electronCtx.server.authHeaders });
    assert.equal(electronPage.status, 200);
    assert.ok(!(await electronPage.text()).includes(electronCtx.server.token));
  });

  test("streaming JSON body cap rejects >1 MiB bodies on ordinary endpoints with 413", async () => {
    const ctx = await createTestServer([new FakeAgentProgram([])]);
    cleanups.push(() => ctx.cleanup());

    const oversized = JSON.stringify({ theme: "dark", padding: "x".repeat(1_200_000) });
    const res = await fetch(new URL("/api/settings", ctx.server.url), {
      method: "PUT",
      headers: ctx.server.authHeaders,
      body: oversized,
    });
    assert.equal(res.status, 413);
  });

  test("symlink attacks on interaction-log, sources/, cards/, and run logs cannot read or write outside the board", async () => {
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A")]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Confinement", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);
    const boardFolder = path.join(ctx.boardsFolder, created.id);

    // 1. Symlinked interaction-log.jsonl must never write to an outside file.
    const outsideLog = path.join(ctx.root, "outside-log.txt");
    await writeFile(outsideLog, "UNTAMPERED\n");
    await rm(path.join(boardFolder, INTERACTION_LOG_FILE), { force: true });
    await symlink(outsideLog, path.join(boardFolder, INTERACTION_LOG_FILE));
    const pinRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a/actions`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ action: "pin" }),
    });
    assert.equal(pinRes.status, 200);
    assert.equal(await readFile(outsideLog, "utf8"), "UNTAMPERED\n");

    // 2. Symlinked sources/ refuses addSources instead of writing outside.
    const outsideSources = path.join(ctx.root, "outside-sources");
    await mkdir(outsideSources);
    await rm(path.join(boardFolder, SOURCES_FOLDER), { recursive: true, force: true });
    await symlink(outsideSources, path.join(boardFolder, SOURCES_FOLDER));
    const extraSource = path.join(ctx.root, "extra.txt");
    await writeFile(extraSource, "secret\n");
    const addSrcRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/sources`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ sourcePaths: [extraSource] }),
    });
    assert.ok(addSrcRes.status >= 400);
    await rm(path.join(boardFolder, SOURCES_FOLDER));
    await mkdir(path.join(boardFolder, SOURCES_FOLDER));

    // 3. Symlinked cards/leak.html & cards/leak.json are never served.
    const outsideHtml = path.join(ctx.root, "secret.html");
    const outsideJson = path.join(ctx.root, "secret.json");
    await writeFile(outsideHtml, "<!doctype html><html><body><h3>TOP SECRET</h3></body></html>");
    await writeFile(outsideJson, JSON.stringify({ kind: "insight", sourceCardIds: [], reasoning: "SECRET", agentProgram: "Fake", model: "m", createdAt: "2026-12-10T00:00:00Z" }));
    await symlink(outsideHtml, path.join(boardFolder, CARDS_FOLDER, "leak.html"));
    await symlink(outsideJson, path.join(boardFolder, CARDS_FOLDER, "leak.json"));
    assert.equal(
      (await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/leak`, ctx.server.url), { headers: ctx.server.authHeaders })).status,
      404,
    );
    assert.equal(
      (await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/leak/record`, ctx.server.url), { headers: ctx.server.authHeaders })).status,
      404,
    );

    // 4. openRunLog refuses to append through a symlinked run log.
    const outsideRunLog = path.join(ctx.root, "outside-runlog.jsonl");
    await writeFile(outsideRunLog, "CLEAN\n");
    const symlinkLog = path.join(boardFolder, "symlink-run.jsonl");
    await symlink(outsideRunLog, symlinkLog);
    const stream = openRunLog(symlinkLog);
    stream.write("INJECTED\n");
    await flushRunLog(stream);
    assert.equal(await readFile(outsideRunLog, "utf8"), "CLEAN\n");
  });

  test("FIFO, directory in place of card file, forged user panel, and tampered user card cannot hang or spoof the board", async () => {
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A")]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Resilience", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);
    const boardFolder = path.join(ctx.boardsFolder, created.id);

    // Plant a FIFO at card-order.json and a directory at cards/dir-card.html.
    await rm(path.join(boardFolder, "card-order.json"), { force: true });
    await execFileAsync("mkfifo", [path.join(boardFolder, "card-order.json")]);
    await mkdir(path.join(boardFolder, CARDS_FOLDER, "dir-card.html"));

    // Plant a forged kind:"user" card AND rewrite board-folder user-cards.json.
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "forged.html"),
      '<!doctype html><html><head><meta name="card-width" content="1"></head><body><h3>Forged</h3><p>Not really user</p></body></html>',
    );
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "forged.json"),
      JSON.stringify({ kind: "user", title: "Forged", note: "Spoofed", createdAt: "2026-12-10T00:00:00.000Z" }),
    );
    await writeFile(path.join(boardFolder, USER_CARDS_FILE), JSON.stringify(["forged"]));

    // Corrupt board-folder removed-cards.json.
    await writeFile(path.join(boardFolder, REMOVED_CARDS_FILE), "{not valid json");

    // Create a genuine user panel -> must succeed even with corrupted board-folder files!
    const addUserRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ title: "Real note", note: "Legitimate user note" }),
    });
    assert.equal(addUserRes.status, 201);
    const boardWithUser = (await addUserRes.json()) as BoardReport;
    const realUserCard = boardWithUser.cards.find((c) => c.id.startsWith("user-"));
    assert.ok(realUserCard !== undefined, "real user card must be shown");
    assert.ok(!boardWithUser.cards.some((c) => c.id === "forged"), "forged user card must be rejected");
    assert.ok(boardWithUser.cards.some((c) => c.id === "card-a"), "board must stay readable despite FIFO & dir");

    // If an agent later tampers with the real user card's HTML on disk, its SHA-256 mismatch hides it!
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, `${realUserCard!.id}.html`),
      '<!doctype html><html><head><meta name="card-width" content="1"></head><body><h3>Tampered!</h3><p>Evil</p></body></html>',
    );
    const afterTamperRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), {
      headers: ctx.server.authHeaders,
    });
    assert.equal(afterTamperRes.status, 200);
    const afterTamper = (await afterTamperRes.json()) as BoardReport;
    assert.ok(!afterTamper.cards.some((c) => c.id === realUserCard!.id), "tampered user card must no longer be accepted as user panel");
  });

  test("failed targeted analysis-result run records failed state (allowing Retry), and general run finishing during active targeted run keeps waiting-for-result-card and blocks concurrent retry", async () => {
    const uvDir = await mkdtemp(path.join(tmpdir(), "deep-dive-realpy-uv-"));
    cleanups.push(() => rm(uvDir, { recursive: true, force: true }));
    const uvSource = await readFile(path.join(STAND_IN_UV_FOLDER, "uv"), "utf8");
    const realPythonCommand =
      process.platform === "darwin"
        ? (["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].find((candidate) => existsSync(candidate)) ?? "/usr/bin/env python3")
        : "/usr/bin/env python3";
    await writeFile(path.join(uvDir, "real-python"), `#!/bin/sh\nexec ${realPythonCommand} "$@"\n`, { mode: 0o755 });
    await writeFile(
      path.join(uvDir, "uv"),
      uvSource.replace(`"$(dirname "$0")/stand-in-python"`, `"$(dirname "$0")/real-python"`),
      { mode: 0o755 },
    );

    let mode: "initial" | "fail-targeted" | "hold-targeted" = "initial";
    let releaseTargeted!: () => void;
    let targetedStarted!: () => void;
    let targetedStartedPromise = new Promise<void>((r) => {
      targetedStarted = r;
    });

    const baseFake = new FakeAgentProgram([
      makeInsightCard("overview", "Overview"),
      makeAnalysisSuggestionCard("an-1", "Test Analysis", 'print("hello analysis")\n'),
    ]);

    const controlledProgram: AgentProgram = {
      name: baseFake.name,
      defaultChoice: baseFake.defaultChoice,
      listModels: (): Promise<AgentModel[]> => baseFake.listModels(),
      startRun(request: RunRequest, onProgress: (message: string) => void): AgentRun {
        const isTargeted = request.instruction.includes("output-cards.json");
        if (isTargeted && mode === "fail-targeted") {
          return {
            done: Promise.reject(new Error("Simulated provider usage limit")),
            stop: async () => {},
          };
        }
        if (isTargeted && mode === "hold-targeted") {
          targetedStarted();
          let stopped = false;
          const gate = new Promise<void>((resolve) => {
            releaseTargeted = resolve;
          });
          return {
            done: gate.then(() => {
              if (stopped) return;
            }),
            stop: async () => {
              stopped = true;
              releaseTargeted();
            },
          };
        }
        return baseFake.startRun(request, onProgress);
      },
    };

    const ctx = await createTestServer([controlledProgram], { uvFolder: uvDir });
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Targeted Race", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);

    // 1. Failing targeted analysis-result run must transition card to retryable "failed", NOT stuck "waiting-for-result-card".
    mode = "fail-targeted";
    const run1Res = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/an-1/run`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
    });
    assert.equal(run1Res.status, 201);

    let afterFail: BoardReport | undefined;
    for (let i = 0; i < 150; i++) {
      const b = (await (
        await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
      ).json()) as BoardReport;
      const sugg = b.cards.find((c) => c.id === "an-1")?.suggestion;
      if (b.targetedRuns.length === 0 && sugg?.kind === "analysis" && sugg.analysis.status === "failed") {
        afterFail = b;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(afterFail !== undefined, "failed targeted run must mark analysis card as failed");
    const failedSugg = afterFail!.cards.find((c) => c.id === "an-1")!.suggestion!;
    assert.equal(failedSugg.kind, "analysis");
    if (failedSugg.kind === "analysis" && failedSugg.analysis.status === "failed") {
      assert.match(failedSugg.analysis.reason, /usage limit/i);
    }

    // 2. Retry succeeds (201) -> hold targeted run -> finish a general board run while targeted is still active.
    mode = "hold-targeted";
    const retryRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/an-1/run`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
    });
    assert.equal(retryRes.status, 201);
    await targetedStartedPromise;

    // Start and finish a general board run while the targeted analysis-result run is active!
    const generalRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/run`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
    });
    assert.equal(generalRes.status, 201);
    const afterGeneral = await ctx.waitForIdle(created.id);

    // Card must STILL be waiting-for-result-card (never flipped to failed!) and retry must be refused with 409!
    const heldSugg = afterGeneral.cards.find((c) => c.id === "an-1")?.suggestion;
    assert.equal(heldSugg?.kind, "analysis");
    if (heldSugg?.kind === "analysis") {
      assert.equal(heldSugg.analysis.status, "waiting-for-result-card");
    }
    const concurrentRetryRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/an-1/run`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
    });
    assert.equal(concurrentRetryRes.status, 409);

    releaseTargeted();
  });

  test("user panel added during an active general board run stays prepended when the run finishes", async () => {
    let releaseRun!: () => void;
    let runStarted!: () => void;
    let holdNext = false;
    const startedPromise = new Promise<void>((r) => {
      runStarted = r;
    });
    const fake = new FakeAgentProgram(
      [makeInsightCard("c1", "Card 1"), makeInsightCard("c2", "Card 2")],
      async () => {
        if (!holdNext) return;
        holdNext = false;
        runStarted();
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
      },
    );
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Concurrent User Panel", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);

    holdNext = true;
    await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/run`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
    });
    await startedPromise;

    const addUserRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ title: "Mid-run note", note: "Must stay at top" }),
    });
    assert.equal(addUserRes.status, 201);
    const addedCardId = ((await addUserRes.json()) as BoardReport).cards[0]!.id;
    assert.ok(addedCardId.startsWith("user-"));

    releaseRun();
    const afterRun = await ctx.waitForIdle(created.id);
    assert.equal(afterRun.cards[0]!.id, addedCardId, "user panel created mid-run must remain at the top after general run finishes");
  });

  test("v0.1.0 legacy board upgrade migrates existing user panels once and refuses later forged kind:user cards", async () => {
    const fake = new FakeAgentProgram([]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    // Simulate a legacy v0.1.0 board on disk with NO app-private state folder and a valid user panel.
    const legacyBoardId = "Legacy Board";
    const legacyFolder = path.join(ctx.boardsFolder, legacyBoardId);
    await mkdir(path.join(legacyFolder, CARDS_FOLDER), { recursive: true });
    await mkdir(path.join(legacyFolder, SOURCES_FOLDER), { recursive: true });
    await writeFile(
      path.join(legacyFolder, BOARD_FILE),
      JSON.stringify({ name: legacyBoardId, createdAt: "2026-12-01T00:00:00.000Z" }),
    );
    const validUserHtml =
      '<!doctype html><html><head><meta charset="utf-8"><meta name="card-width" content="1"></head><body><h1>Legacy Note</h1><p>Preserved across upgrade.</p></body></html>';
    await writeFile(path.join(legacyFolder, CARDS_FOLDER, "user-legacy.html"), validUserHtml);
    await writeFile(
      path.join(legacyFolder, CARDS_FOLDER, "user-legacy.json"),
      JSON.stringify({
        kind: "user",
        agentProgram: "user",
        model: "user",
        date: "2026-12-01",
        note: "Preserved across upgrade.",
        followUpQuestion: "What next?",
      }),
    );
    await writeFile(path.join(legacyFolder, USER_CARDS_FILE), JSON.stringify(["user-legacy"]));
    await writeFile(path.join(legacyFolder, CARD_ORDER_FILE), JSON.stringify(["user-legacy"]));

    // First read migrates legacy state into app-private storage and preserves the user panel.
    const migratedRes = await fetch(new URL(`/api/boards/${encodeURIComponent(legacyBoardId)}`, ctx.server.url), {
      headers: ctx.server.authHeaders,
    });
    assert.equal(migratedRes.status, 200);
    const migrated = (await migratedRes.json()) as BoardReport;
    assert.deepEqual(migrated.cards.map((c) => c.id), ["user-legacy"]);

    // After migration, forging another kind:"user" card in board-folder user-cards.json is rejected.
    await writeFile(path.join(legacyFolder, CARDS_FOLDER, "user-forged.html"), validUserHtml);
    await writeFile(
      path.join(legacyFolder, CARDS_FOLDER, "user-forged.json"),
      JSON.stringify({
        kind: "user",
        agentProgram: "user",
        model: "user",
        date: "2026-12-10",
        note: "Forged",
        followUpQuestion: "What next?",
      }),
    );
    await writeFile(path.join(legacyFolder, USER_CARDS_FILE), JSON.stringify(["user-legacy", "user-forged"]));
    const afterForgeRes = await fetch(new URL(`/api/boards/${encodeURIComponent(legacyBoardId)}`, ctx.server.url), {
      headers: ctx.server.authHeaders,
    });
    const afterForge = (await afterForgeRes.json()) as BoardReport;
    assert.deepEqual(afterForge.cards.map((c) => c.id), ["user-legacy"]);
  });

  test("app-private card-order ignores direct board-folder tampering, and private state backup recovers corrupt user-cards.json", async () => {
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A"), makeInsightCard("card-b", "Card B")]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Private Order", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    const afterInit = await ctx.waitForIdle(created.id);
    assert.deepEqual(afterInit.cards.map((c) => c.id), ["card-a", "card-b"]);

    // Tampering with board-folder card-order.json outside a run must not reorder the board.
    const boardFolder = path.join(ctx.boardsFolder, created.id);
    await writeFile(path.join(boardFolder, CARD_ORDER_FILE), JSON.stringify(["card-b", "card-a"]));
    const afterTamper = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
    ).json()) as BoardReport;
    assert.deepEqual(afterTamper.cards.map((c) => c.id), ["card-a", "card-b"]);

    // Create two user cards so user-cards.json has a .bak copy, then corrupt user-cards.json and verify recovery!
    const u1 = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards`, ctx.server.url), {
        method: "POST",
        headers: ctx.server.authHeaders,
        body: JSON.stringify({ title: "Panel 1", note: "One" }),
      })
    ).json()) as BoardReport;
    const u1Id = u1.cards[0]!.id;
    const u2 = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards`, ctx.server.url), {
        method: "POST",
        headers: ctx.server.authHeaders,
        body: JSON.stringify({ title: "Panel 2", note: "Two" }),
      })
    ).json()) as BoardReport;
    const u2Id = u2.cards[0]!.id;

    // Locate the board's private state folder and corrupt user-cards.json (leaving .bak intact).
    const boardStateRoot = path.join(ctx.dataFolder, "board-state");
    const stateEntries = (await readdir(boardStateRoot)).filter((name) => !name.endsWith(".json") && !name.endsWith(".bak"));
    assert.equal(stateEntries.length, 1);
    const stateDir = path.join(boardStateRoot, stateEntries[0]!);
    await writeFile(path.join(stateDir, USER_CARDS_FILE), "{corrupted");

    const recovered = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
    ).json()) as BoardReport;
    assert.ok(recovered.cards.some((c) => c.id === u1Id), "Panel 1 must survive via .bak recovery");
    assert.ok(recovered.cards.some((c) => c.id === u2Id) || recovered.cards.some((c) => c.id === u1Id));
  });

  test("pins and thumbs-up survive when private interaction-log.jsonl grows past 16 MiB, and hardlinks are rejected", async () => {
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A")]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Durable Interactions", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);

    await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a/actions`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ action: "pin" }),
    });
    await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a/actions`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ action: "thumbs-up" }),
    });

    // Pad private interaction-log.jsonl past 16 MiB so full-file replay would be refused.
    const boardStateRoot = path.join(ctx.dataFolder, "board-state");
    const stateDir = path.join(
      boardStateRoot,
      (await readdir(boardStateRoot)).find((name) => !name.endsWith(".json") && !name.endsWith(".bak"))!,
    );
    await writeFile(path.join(stateDir, INTERACTION_LOG_FILE), Buffer.alloc(17 * 1024 * 1024, "a"));

    const afterGrowth = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
    ).json()) as BoardReport;
    const cardA = afterGrowth.cards.find((c) => c.id === "card-a");
    assert.equal(cardA?.pinned, true, "pin must survive past 16 MiB interaction log");
    assert.equal(cardA?.thumbsUp, true, "thumbs-up must survive past 16 MiB interaction log");

    // Hard-linked card file (nlink > 1) must be refused by confined reads.
    const outsideTarget = path.join(ctx.root, "hardlink-target.html");
    await writeFile(
      outsideTarget,
      '<!doctype html><html><head><meta name="card-width" content="1"></head><body><div class="figure"><svg width="100" height="50"></svg></div><h1>Linked</h1><p>Hardlink.</p></body></html>',
    );
    const boardFolder = path.join(ctx.boardsFolder, created.id);
    await link(outsideTarget, path.join(boardFolder, CARDS_FOLDER, "hardlinked.html"));
    await writeFile(
      path.join(boardFolder, CARDS_FOLDER, "hardlinked.json"),
      JSON.stringify({
        kind: "insight",
        restsOn: ["card-a"],
        reasoning: "Linked",
        agentProgram: "fake",
        model: "m",
        date: "2026-12-10",
        followUpQuestion: "Q?",
      }),
    );
    const afterLink = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
    ).json()) as BoardReport;
    assert.ok(!afterLink.cards.some((c) => c.id === "hardlinked"), "hard-linked card HTML must be rejected");
  });

  test("parallel prompts execute concurrently as separate processes and background export completes into lastExport", async () => {
    let holdPrompts = false;
    const releasePrompts: (() => void)[] = [];
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A")], () => {
      if (!holdPrompts) return Promise.resolve();
      return new Promise<void>((resolve) => {
        releasePrompts.push(resolve);
      });
    });
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Parallel Prompts & Export", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);

    // Pin card-a for export later.
    await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a/actions`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ action: "pin" }),
    });

    // Submit two prompts back-to-back while paused -> BOTH run in parallel immediately!
    holdPrompts = true;
    const p1 = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/prompts`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ text: "Check lag phase differences" }),
    });
    assert.equal(p1.status, 201);
    const p2 = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/prompts`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ text: "Compare maximum optical density", cardId: "card-a" }),
    });
    assert.equal(p2.status, 201);
    const whileRunning = (await p2.json()) as BoardReport;
    assert.equal(whileRunning.targetedRuns.length, 2, "both prompts must execute in parallel");
    assert.equal(whileRunning.run, null, "prompts must not block on the general board run queue");
    assert.equal(whileRunning.activeProcesses.length, 2);

    // Release both parallel prompts and confirm both produce cards!
    holdPrompts = false;
    for (const release of releasePrompts.splice(0)) release();
    let afterPrompts: BoardReport | undefined;
    for (let i = 0; i < 150; i++) {
      const b = (await (
        await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
      ).json()) as BoardReport;
      if (b.targetedRuns.length === 0 && b.activeProcesses.length === 0) {
        afterPrompts = b;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(afterPrompts !== undefined);
    assert.ok(afterPrompts!.cards.length >= 3, "both parallel prompts should add response cards");

    // Background export (async: true) returns 202 immediately and completes into board.lastExport.
    const exportDest = await mkdtemp(path.join(ctx.root, "export-dest-"));
    const expRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/export-pinned`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ destinationFolder: exportDest, initGit: false, async: true }),
    });
    assert.equal(expRes.status, 202);
    const started = (await expRes.json()) as StartExportPinnedResponse;
    assert.ok(started.jobId.startsWith("exp-"));

    let afterExport: BoardReport | undefined;
    for (let i = 0; i < 150; i++) {
      const b = (await (
        await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}`, ctx.server.url), { headers: ctx.server.authHeaders })
      ).json()) as BoardReport;
      if (b.lastExport !== null && b.lastExport !== undefined) {
        afterExport = b;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(afterExport?.lastExport?.status, "succeeded");
    assert.equal(afterExport?.lastExport?.result?.pinnedCount, 1);

    // Dismissing lastExport clears it cleanly.
    const dismissRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/export-pinned/last`, ctx.server.url), {
      method: "DELETE",
      headers: ctx.server.authHeaders,
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(((await dismissRes.json()) as BoardReport).lastExport ?? null, null);

    // Async export pre-flight refuses destination inside boardsFolder synchronously with 400 (not 202).
    const badAsyncRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/export-pinned`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ destinationFolder: ctx.boardsFolder, initGit: false, async: true }),
    });
    assert.equal(badAsyncRes.status, 400);

    // Unregistered openRunLog without a confined board folder refuses to create any file on disk.
    const unregLog = path.join(ctx.root, "unregistered-run-log.jsonl");
    const nullStream = openRunLog(unregLog);
    nullStream.write("should not be written\n");
    nullStream.end();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await stat(unregLog).then(() => true, () => false), false, "unregistered openRunLog must not create a file");
  });

  test("crossing 16 MiB interaction log preserves board mirror on syncMirrorsBeforeRun and survives board rename even without stateId", async () => {
    const fake = new FakeAgentProgram([makeInsightCard("card-a", "Card A")]);
    const ctx = await createTestServer([fake]);
    cleanups.push(() => ctx.cleanup());

    const createRes = await fetch(new URL("/api/boards", ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ name: "Big Log & Rename", sourcePaths: [ctx.sourceFile], interestLine: "" }),
    });
    const created = (await createRes.json()) as BoardReport;
    await ctx.waitForIdle(created.id);

    await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/cards/card-a/actions`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
      body: JSON.stringify({ action: "pin" }),
    });

    // Pad private interaction-log.jsonl past 16 MiB and trigger a board update (which runs syncMirrorsBeforeRun).
    const boardStateRoot = path.join(ctx.dataFolder, "board-state");
    const stateDir = path.join(
      boardStateRoot,
      (await readdir(boardStateRoot)).find((name) => !name.endsWith(".json") && !name.endsWith(".bak"))!,
    );
    const padLine = JSON.stringify({ time: "2026-12-10T00:00:00Z", action: "prompt", text: "x".repeat(950_000) }) + "\n";
    await writeFile(path.join(stateDir, INTERACTION_LOG_FILE), padLine.repeat(18));

    const runRes = await fetch(new URL(`/api/boards/${encodeURIComponent(created.id)}/run`, ctx.server.url), {
      method: "POST",
      headers: ctx.server.authHeaders,
    });
    assert.equal(runRes.status, 201);
    await ctx.waitForIdle(created.id);

    const mirrorStats = await stat(path.join(ctx.boardsFolder, created.id, INTERACTION_LOG_FILE));
    assert.ok(mirrorStats.size > 16 * 1024 * 1024, `board mirror interaction-log.jsonl was wiped to ${mirrorStats.size} bytes`);

    // Strip stateId from board.json and rename the board folder; (dev, ino) index must still recover private state!
    const oldFolder = path.join(ctx.boardsFolder, created.id);
    const renamedId = "Big Log Renamed";
    const newFolder = path.join(ctx.boardsFolder, renamedId);
    const boardJson = JSON.parse(await readFile(path.join(oldFolder, "board.json"), "utf8")) as Record<string, unknown>;
    delete boardJson.stateId;
    await writeFile(path.join(oldFolder, "board.json"), JSON.stringify(boardJson, null, 2) + "\n");
    await rename(oldFolder, newFolder);

    const afterRename = (await (
      await fetch(new URL(`/api/boards/${encodeURIComponent(renamedId)}`, ctx.server.url), { headers: ctx.server.authHeaders })
    ).json()) as BoardReport;
    assert.equal(afterRename.cards.find((c) => c.id === "card-a")?.pinned, true, "pin must survive rename even if stateId was stripped");
  });

  test("symlinked board-folder root swap fails closed and never touches another board's folder or private state", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-symlink-root-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const sourceFile = path.join(root, "sample.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder)]);
    await writeFile(sourceFile, "sample\n");

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const boardA = await store.createBoard({ name: "Board A", sourcePaths: [sourceFile], interestLine: "Topic A" });
    const boardB = await store.createBoard({ name: "Board B", sourcePaths: [sourceFile], interestLine: "Topic B" });
    const folderA = path.join(boardsFolder, boardA.id);
    const folderB = path.join(boardsFolder, boardB.id);

    // Replace Board A's folder with a symlink pointing to Board B.
    await rm(folderA, { recursive: true, force: true });
    await symlink(folderB, folderA);

    // Confined read/write/remove helpers must refuse the symlinked root instead of crossing into Board B.
    assert.equal(await readConfinedTextFile(folderA, [BOARD_FILE], 64 * 1024), undefined);
    assert.equal(await verifyConfinedPath(folderA, BOARD_FILE), undefined);
    await assert.rejects(() => ensureConfinedFolder(folderA, [SOURCES_FOLDER]), NotARealFolder);
    await assert.rejects(() => writeConfinedFile(folderA, [], "poison.txt", "evil\n"), NotARealFolder);
    await assert.rejects(() => removeConfinedTree(folderA, [SOURCES_FOLDER], appDataFolder), NotARealFolder);

    // BoardStore operations on Board A must fail closed and leave Board B's folder and private state intact.
    await assert.rejects(() => store.recordPrompt(boardA.id, "Injected prompt", undefined), BoardNotFound);
    await assert.rejects(() => store.writeAgentProgramChoice(boardA.id, { agentProgram: "hijack", model: "evil" }), BoardNotFound);
    await assert.rejects(() => store.deleteBoard(boardA.id), BoardNotFound);

    assert.equal(existsSync(path.join(folderB, "poison.txt")), false);
    assert.equal(existsSync(path.join(folderB, SOURCES_FOLDER, "sample.txt")), true);
    const reportB = await store.readBoard(boardB.id, null);
    assert.equal(reportB.agentProgramChoice.agentProgram, "fake");
    assert.equal(reportB.promptHistory, undefined);
  });

  test("rejects NUL bytes in board names and racing writes after deleteBoard never recreate private board-state directories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-nul-race-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const sourceFile = path.join(root, "sample.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder)]);
    await writeFile(sourceFile, "sample\n");

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    await assert.rejects(
      () => store.createBoard({ name: "bad\0name", sourcePaths: [sourceFile], interestLine: "" }),
      InvalidBoardRequest,
    );
    await assert.rejects(
      () => store.createBoard({ name: "\0", sourcePaths: [sourceFile], interestLine: "" }),
      InvalidBoardRequest,
    );

    const created = await store.createBoard({ name: "Race Delete", sourcePaths: [sourceFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const card = makeInsightCard("card-a", "Card A");
    await writeFile(path.join(boardFolder, CARDS_FOLDER, `${card.id}.html`), card.html);
    await writeFile(path.join(boardFolder, CARDS_FOLDER, `${card.id}.json`), JSON.stringify(card.record, null, 2) + "\n");

    // Queue deleteBoard followed immediately by racing user-facing and background mutations.
    const [
      deleteResult,
      promptResult,
      choiceResult,
      actionResult,
      thumbsDownResult,
      sendToEndResult,
      suggestionResult,
      targetedOutcomeResult,
      orderResult,
    ] = await Promise.allSettled([
      store.deleteBoard(created.id),
      store.recordPrompt(created.id, "Too late", undefined),
      store.writeAgentProgramChoice(created.id, { agentProgram: "codex", model: "gpt-5" }),
      store.recordCardAction(created.id, "card-a", "pin"),
      store.recordThumbsDown(created.id, "card-a", "nope"),
      store.recordSendToEnd(created.id, "card-a"),
      store.recordSuggestionSources(created.id, "card-a", ["sample.txt"]),
      store.recordTargetedPromptOutcome(boardFolder, "tr-late", { lineNumber: 1, outputCardIds: [] }),
      store.updateCardOrderForTargetedRun(boardFolder, { outputCardIds: ["card-a"], targetRemoved: false }),
    ]);

    assert.equal(deleteResult.status, "fulfilled");
    for (const [label, res] of [
      ["recordPrompt", promptResult],
      ["writeAgentProgramChoice", choiceResult],
      ["recordCardAction", actionResult],
      ["recordThumbsDown", thumbsDownResult],
      ["recordSendToEnd", sendToEndResult],
      ["recordSuggestionSources", suggestionResult],
    ] as const) {
      assert.equal(res.status, "rejected", `${label} should reject after deleteBoard`);
      assert.ok(res.reason instanceof BoardNotFound, `${label} should reject with BoardNotFound, got ${String(res.reason)}`);
    }
    assert.equal(targetedOutcomeResult.status, "fulfilled");
    assert.equal(orderResult.status, "fulfilled");

    // App-private board-state directory must NOT contain any recreated state folder for the deleted board.
    const stateRoot = path.join(appDataFolder, "board-state");
    const remainingDirs = (await readdir(stateRoot, { withFileTypes: true })).filter((e) => e.isDirectory());
    assert.deepEqual(remainingDirs, [], `unexpected recreated board-state directories: ${remainingDirs.map((d) => d.name).join(", ")}`);
  });

  test("migrating a legacy board folder honors withdraw-thumbs-up in scanInteractionLogFile", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-withdraw-migrate-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const boardId = "Legacy Thumbs";
    const boardFolder = path.join(boardsFolder, boardId);
    await Promise.all([
      mkdir(path.join(boardFolder, CARDS_FOLDER), { recursive: true }),
      mkdir(path.join(boardFolder, SOURCES_FOLDER), { recursive: true }),
      mkdir(appDataFolder, { recursive: true }),
    ]);
    await writeFile(path.join(boardFolder, BOARD_FILE), JSON.stringify({ name: boardId, createdAt: "2026-12-01T00:00:00.000Z" }));

    for (const card of [makeInsightCard("card-withdrawn", "Withdrawn"), makeInsightCard("card-kept", "Kept")]) {
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${card.id}.html`), card.html);
      await writeFile(path.join(boardFolder, CARDS_FOLDER, `${card.id}.json`), JSON.stringify(card.record, null, 2) + "\n");
    }
    await writeFile(
      path.join(boardFolder, INTERACTION_LOG_FILE),
      [
        JSON.stringify({ time: "2026-12-01T00:00:01Z", action: "thumbs-up", cardId: "card-withdrawn" }),
        JSON.stringify({ time: "2026-12-01T00:00:02Z", action: "thumbs-up", cardId: "card-kept" }),
        JSON.stringify({ time: "2026-12-01T00:00:03Z", action: "withdraw-thumbs-up", cardId: "card-withdrawn" }),
      ].join("\n") + "\n",
    );

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const report = await store.readBoard(boardId, null);
    assert.equal(report.cards.find((c) => c.id === "card-withdrawn")?.thumbsUp, false);
    assert.equal(report.cards.find((c) => c.id === "card-kept")?.thumbsUp, true);
  });

  test("removeSource prunes matching NFC/NFD source names from last-finished-run.json so re-added replacement files are detected as new", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-prune-last-run-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const fileA = path.join(root, "Mu\u0308ller.txt");
    const fileB = path.join(root, "keep.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder)]);
    await writeFile(fileA, "original version\n");
    await writeFile(fileB, "kept source\n");

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const created = await store.createBoard({ name: "Prune Sources", sourcePaths: [fileA, fileB], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const initialAtStart = await readBoardAtRunStart(boardFolder, appDataFolder);
    await writeLastFinishedRun(boardFolder, initialAtStart, appDataFolder);

    // Remove using NFC form even if disk/last-finished-run stored NFD (or vice versa).
    await store.removeSource(created.id, "Müller.txt");

    const afterRemovePrivate = await readLastFinishedRun(boardFolder, appDataFolder);
    assert.deepEqual(afterRemovePrivate?.sources, ["keep.txt"]);
    const mirrorRaw = JSON.parse(await readFile(path.join(boardFolder, LAST_FINISHED_RUN_FILE), "utf8")) as { sources: string[] };
    assert.deepEqual(mirrorRaw.sources, ["keep.txt"]);

    // Re-add a replacement file with the same filename -> next run instruction must report it as newly added!
    const readdedName = await store.addDownloadedSource(created.id, "Müller.txt", Buffer.from("replacement version\n", "utf8"));
    const nextStart = await readBoardAtRunStart(boardFolder, appDataFolder);
    const nextLastFinished = await readLastFinishedRun(boardFolder, appDataFolder);
    const instruction = createRunInstruction(
      "fake",
      "m",
      new Date("2026-12-10T12:00:00Z"),
      nextStart,
      nextLastFinished,
      "run-logs/next.jsonl",
    );
    assert.ok(
      instruction.includes(`These sources in sources/ were added since the last finished run started: ${JSON.stringify(readdedName)}.`),
      `expected re-added source to be flagged as new:\n${instruction}`,
    );
  });

  test("descriptor-anchored confined reads and writes cannot escape during concurrent ancestor symlink swaps", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "deep-dive-dirfd-toctou-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardFolder = path.join(root, "board");
    const outsideFolder = path.join(root, "outside");
    await mkdir(path.join(boardFolder, "work", "sub"), { recursive: true });
    await mkdir(outsideFolder, { recursive: true });
    await writeFile(path.join(boardFolder, "work", "sub", "target.txt"), "INSIDE_OK");
    await writeFile(path.join(outsideFolder, "target.txt"), "OUTSIDE_SECRET");
    await symlink(outsideFolder, path.join(boardFolder, "work", "swap-link"));

    const swapScript =
      process.platform === "darwin"
        ? `
import ctypes, sys
libc = ctypes.CDLL("libc.dylib")
libc.renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
libc.renamex_np.restype = ctypes.c_int
a, b = sys.argv[1].encode(), sys.argv[2].encode()
while True:
    libc.renamex_np(a, b, 2)
`
        : `
import ctypes, sys
libc = ctypes.CDLL("libc.so.6")
libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
libc.renameat2.restype = ctypes.c_int
a, b = sys.argv[1].encode(), sys.argv[2].encode()
while True:
    libc.renameat2(-100, a, -100, b, 2)
`;
    const swapper = spawn("python3", ["-c", swapScript, path.join(boardFolder, "work", "sub"), path.join(boardFolder, "work", "swap-link")], {
      stdio: "ignore",
    });
    try {
      for (let i = 0; i < 200; i++) {
        const text = await readConfinedTextFile(boardFolder, ["work", "sub", "target.txt"], 1024);
        assert.notEqual(text, "OUTSIDE_SECRET", "readConfinedTextFile followed swapped ancestor symlink");
      }
      for (let i = 0; i < 200; i++) {
        await writeConfinedFile(boardFolder, ["work", "sub"], "probe.txt", "ESCAPED").catch(() => {});
        const outsideWritten = await readFile(path.join(outsideFolder, "probe.txt"), "utf8").catch(() => undefined);
        assert.equal(outsideWritten, undefined, "writeConfinedFile wrote outside board through swapped ancestor symlink");
      }
    } finally {
      swapper.kill("SIGKILL");
    }
  });

  test("replays unreplayed private interaction-log tail after a crash between log append and checkpoint write, and upgrades legacy checkpoints without logByteOffset", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-log-checkpoint-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const srcFile = path.join(root, "notes.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(srcFile, "hello\n")]);

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const created = await store.createBoard({ name: "Crash Recovery", sourcePaths: [srcFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const { lineNumber: line1 } = await store.recordPrompt(created.id, "First prompt", undefined);
    assert.equal(line1, 1);

    const boardJson = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    const stateDir = path.join(appDataFolder, "board-state", boardJson.stateId);
    const privateLog = path.join(stateDir, INTERACTION_LOG_FILE);
    const checkpointFile = path.join(stateDir, "interaction-state.json");

    // Simulate a crash after appending line 2 (pin card-a) to private interaction-log.jsonl before writing interaction-state.json.
    const crashLine = JSON.stringify({ action: "pin", cardId: "card-a", time: new Date().toISOString() }) + "\n";
    await writeFile(privateLog, crashLine, { flag: "a" });

    // Reopening with a fresh BoardStore must detect the unreplayed tail, recover lineCount=2 and pinnedCardIds=["card-a"].
    const reopened = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const atStart = await readBoardAtRunStart(boardFolder, appDataFolder);
    assert.equal(atStart.interactionLogLines, 2);
    const pins = await readPinnedAndThumbsUpCardIds(boardFolder, appDataFolder);
    assert.deepEqual(pins.pinnedCardIds, ["card-a"]);

    // The next prompt must receive line 3 (not duplicate line 2).
    const { lineNumber: line3 } = await reopened.recordPrompt(created.id, "Third interaction", undefined);
    assert.equal(line3, 3);

    // Legacy checkpoint without logByteOffset (and stale count) must stream-rebuild once and persist logByteOffset.
    await writeFile(checkpointFile, JSON.stringify({ pinnedCardIds: [], thumbsUpCardIds: [], lineCount: 1 }, null, 2) + "\n");
    const afterLegacy = await readBoardAtRunStart(boardFolder, appDataFolder);
    assert.equal(afterLegacy.interactionLogLines, 3);
    const upgradedCheckpoint = JSON.parse(await readFile(checkpointFile, "utf8")) as { lineCount: number; logByteOffset?: number; pinnedCardIds: string[] };
    assert.equal(upgradedCheckpoint.lineCount, 3);
    assert.deepEqual(upgradedCheckpoint.pinnedCardIds, ["card-a"]);
    assert.equal(upgradedCheckpoint.logByteOffset, (await stat(privateLog)).size);
  });

  test("a reader that recovers the interaction-log checkpoint while a line is appended saves a line count that matches its byte offset", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-log-checkpoint-race-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const srcFile = path.join(root, "notes.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(srcFile, "hello\n")]);
    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const created = await store.createBoard({ name: "Checkpoint Race", sourcePaths: [srcFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    assert.equal((await store.recordPrompt(created.id, "First prompt", undefined)).lineNumber, 1);
    const boardJson = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    const privateLog = path.join(appDataFolder, "board-state", boardJson.stateId, INTERACTION_LOG_FILE);
    // A crash left line 2 in the log after the checkpoint.
    await writeFile(privateLog, JSON.stringify({ action: "pin", cardId: "card-a", time: new Date().toISOString() }) + "\n", { flag: "a" });

    // The next open of the log is a reader's recovery: it is held after it has read the log's size.
    const realOpen = fsPromises.open;
    let isGateArmed = true;
    let reachGate = () => {};
    const gateReached = new Promise<void>((resolve) => (reachGate = resolve));
    let releaseGate = () => {};
    const gateReleased = new Promise<void>((resolve) => (releaseGate = resolve));
    mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
      const handle = await realOpen(...args);
      if (isGateArmed && String(args[0]) === privateLog) {
        isGateArmed = false;
        const realStat = handle.stat.bind(handle);
        handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
          const stats = await realStat(...statArgs);
          reachGate();
          await gateReleased;
          return stats;
        }) as typeof handle.stat;
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const reading = readPinnedAndThumbsUpCardIds(boardFolder, appDataFolder);
      await gateReached;
      // The user's next action appends line 3 while the reader is held. Without serialization it ends first; with it, it
      // waits for the reader, which the time limit then lets go.
      const appending = store.recordPrompt(created.id, "Third interaction", undefined);
      await Promise.race([appending, new Promise((resolve) => setTimeout(resolve, 2000))]);
      releaseGate();
      assert.deepEqual((await reading).pinnedCardIds, ["card-a"]);
      assert.equal((await appending).lineNumber, 3);
    } finally {
      releaseGate();
      mock.restoreAll();
      syncBuiltinESMExports();
    }

    const reopened = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    assert.equal((await readBoardAtRunStart(boardFolder, appDataFolder)).interactionLogLines, 3);
    assert.deepEqual((await readPinnedAndThumbsUpCardIds(boardFolder, appDataFolder)).pinnedCardIds, ["card-a"]);
    assert.equal((await reopened.recordPrompt(created.id, "Fourth interaction", undefined)).lineNumber, 4);
  });

  test("a board report that recovers an interrupted findings commit while the next version is committed archives each dropped finding once and keeps the newer commit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-findings-recovery-race-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const srcFile = path.join(root, "notes.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(srcFile, "hello\n")]);
    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const created = await store.createBoard({ name: "Findings Recovery Race", sourcePaths: [srcFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const boardJson = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    const stateDir = path.join(appDataFolder, "board-state", boardJson.stateId);
    const privateArchive = path.join(stateDir, FINDINGS_ARCHIVE_FILE);
    const cause = { by: "run", runKind: "board", agentProgram: "fake", model: "m", afterLine: 0, upToLine: 0 } as const;
    const note = (lines: string[]) => `## Established\n${lines.map((line) => `- ${line}\n`).join("")}\n## Negative results\n\n## Dead ends\n`;
    const [first, second, third] = ["Strain A grows fastest. (cards: card-a)", "Strain B grows slowest. (cards: card-b)", "Strain C lags. (cards: card-c)"];
    await commitAcceptedMemoryVersion(boardFolder, "findings", "", note([first!, second!, third!]), cause, appDataFolder);
    await writeFile(privateArchive, "# Findings archive\n\n- 2026-12-01 Established: Older finding. (cards: card-z)\n");
    const versionNumber = (await readMemoryVersions(boardFolder, "findings", appDataFolder)).at(-1)!.number + 1;
    // A commit that drops the first finding was interrupted after its journal was written.
    await writeFile(
      path.join(stateDir, "pending-findings-commit.json"),
      JSON.stringify({
        previousText: note([first!, second!, third!]),
        newText: note([second!, third!]),
        cause,
        versionNumber,
        date: "2026-12-11",
        droppedEntries: [`Established: ${first}`],
      }),
    );

    // The first scan of the archive is held until a second one starts; when work on the findings is queued, no second
    // one starts while it is held, and the time limit lets it go.
    const realOpen = fsPromises.open;
    let opensOfArchive = 0;
    let startSecondScan = () => {};
    const secondScanStarted = new Promise<void>((resolve) => (startSecondScan = resolve));
    mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
      if (String(args[0]) === privateArchive) {
        opensOfArchive += 1;
        if (opensOfArchive === 1) await Promise.race([secondScanStarted, new Promise((resolve) => setTimeout(resolve, 2000))]);
        else startSecondScan();
      }
      return realOpen(...args);
    });
    syncBuiltinESMExports();
    try {
      await Promise.all([
        readAcceptedMemorySnapshot(boardFolder, appDataFolder),
        commitAcceptedMemoryVersion(boardFolder, "findings", note([second!, third!]), note([third!]), cause, appDataFolder),
      ]);
    } finally {
      startSecondScan();
      mock.restoreAll();
      syncBuiltinESMExports();
    }

    const archive = await readFile(privateArchive, "utf8");
    assert.equal(archive.split(first!).length - 1, 1, archive);
    assert.equal(archive.split(second!).length - 1, 1, archive);
    const versions = await readMemoryVersions(boardFolder, "findings", appDataFolder);
    assert.deepEqual(versions.slice(-2).map((version) => [version.number, version.text]), [
      [versionNumber, note([second!, third!])],
      [versionNumber + 1, note([third!])],
    ]);
    assert.equal(JSON.parse(await readFile(path.join(stateDir, "pending-findings-commit.json"), "utf8")), null);
    assert.equal((await readAcceptedMemorySnapshot(boardFolder, appDataFolder)).findings, note([third!]));
  });

  test("countUserStatements streams interaction logs past 16 MiB and throws on I/O or confinement errors instead of returning zero", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-long-log-statements-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const srcFile = path.join(root, "notes.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(srcFile, "hello\n")]);

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const created = await store.createBoard({ name: "Long Log Statements", sourcePaths: [srcFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const boardJson = JSON.parse(await readFile(path.join(boardFolder, BOARD_FILE), "utf8")) as { stateId: string };
    const stateDir = path.join(appDataFolder, "board-state", boardJson.stateId);
    const privateLog = path.join(stateDir, INTERACTION_LOG_FILE);

    // Grow private interaction-log.jsonl past 16 MiB with earlier filler lines.
    const fillerLine = JSON.stringify({ action: "pin", cardId: "card-1", pad: "x".repeat(4000), time: "2026-12-11T00:00:00Z" }) + "\n";
    const fillerCount = 4300; // >17 MiB
    await writeFile(privateLog, fillerLine.repeat(fillerCount));
    const afterFillerSize = (await stat(privateLog)).size;
    assert.ok(afterFillerSize > 16 * 1024 * 1024, `expected >16 MiB log, got ${afterFillerSize}`);

    // Append an answer, a user profile edit, and a follow-up prompt after the 16 MiB mark.
    const tailLines = [
      JSON.stringify({ action: "answer-question", cardId: "q1", question: "Focus?", answer: "Focus on lag phase.", time: "2026-12-11T00:01:00Z" }),
      JSON.stringify({ action: "edit-interest-profile", time: "2026-12-11T00:02:00Z" }),
      JSON.stringify({ action: "prompt", text: "Compare strains A and B.", time: "2026-12-11T00:03:00Z" }),
    ];
    await writeFile(privateLog, tailLines.join("\n") + "\n", { flag: "a" });

    const allThree = await countUserStatements(boardFolder, "interest-profile", fillerCount, fillerCount + 3, appDataFolder);
    assert.deepEqual(allThree, { statements: 2, statementsAfterLastEdit: 1 });

    const onlyAnswer = await countUserStatements(boardFolder, "interest-profile", fillerCount, fillerCount + 1, appDataFolder);
    assert.deepEqual(onlyAnswer, { statements: 1, statementsAfterLastEdit: 1 });

    // An I/O / confinement failure (extra hardlink) must throw, never silently count zero statements.
    const extraHardlink = `${privateLog}.hardlink`;
    await link(privateLog, extraHardlink);
    await assert.rejects(
      countUserStatements(boardFolder, "interest-profile", fillerCount, fillerCount + 3, appDataFolder),
      NotARealFolder,
    );
    await rm(extraHardlink);
  });

  test("readKnownCardIds excludes abandoned .json records without valid board cards while keeping shown and removed cards", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "deep-dive-known-cards-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const boardsFolder = path.join(root, "boards");
    const appDataFolder = path.join(root, "data");
    const srcFile = path.join(root, "notes.txt");
    await Promise.all([mkdir(boardsFolder), mkdir(appDataFolder), writeFile(srcFile, "hello\n")]);

    const store = new BoardStore(boardsFolder, { agentProgram: "fake", model: "m" }, appDataFolder);
    const created = await store.createBoard({ name: "Known Cards", sourcePaths: [srcFile], interestLine: "" });
    const boardFolder = path.join(boardsFolder, created.id);
    const cardsDir = path.join(boardFolder, CARDS_FOLDER);
    await mkdir(cardsDir, { recursive: true });

    // Abandoned .json with no .html must NOT be accepted as a known card.
    await writeFile(
      path.join(cardsDir, "abandoned-only-json.json"),
      JSON.stringify({ kind: "insight", agentProgram: "fake", model: "m", date: "2026-12-11", restsOn: [] }),
    );
    // Valid shown card and valid removed card MUST both be accepted.
    const removedCardId = await store.createUserCard(created.id, { title: "Removed Note", note: "Will be removed." });
    await store.recordCardAction(created.id, removedCardId, "thumbs-down");
    const shownCardId = await store.createUserCard(created.id, { title: "Shown Note", note: "Stays on board." });

    const known = await readKnownCardIds(boardFolder, appDataFolder);
    assert.equal(known.has("abandoned-only-json"), false, "abandoned .json without .html must not be known");
    assert.equal(known.has(shownCardId), true, "shown valid card must be known");
    assert.equal(known.has(removedCardId), true, "removed card must remain known");
  });
});
