// Main tests: they send the actions the window sends to the server, with the fake agent program
// behind it, and check the board the server reports and the files in the board folder. Every test
// has its own boards folder and server.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeAgentProgram, type FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import type { CardRecord } from "../src/server/board-store.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, BoardSummary, CreateBoardRequest } from "../src/shared/api.ts";

const RENDERER_FOLDER = fileURLToPath(new URL("../src/renderer", import.meta.url));

const RECORD: CardRecord = {
  kind: "insight",
  agentProgram: "fake agent program",
  model: "fake-model",
  date: "2026-12-08",
  followUpQuestion: "Why?",
  restsOn: [],
  reasoning: "Because.",
};

function card(id: string, widthMeta: string, hasRecord = true): FakeCard {
  return { id, html: `<!doctype html><html><head>${widthMeta}</head><body>${id}</body></html>`, record: hasRecord ? RECORD : undefined };
}

// The fake agent program writes the card order in this order.
const CARDS: FakeCard[] = [
  card("wide-table", '<meta name="card-width" content="3">'),
  card("no-record", '<meta name="card-width" content="1">', false),
  card("plain", ""),
  card("figure", "<meta content='2' name=card-width>"),
];
const SHOWN_CARDS = [
  { id: "wide-table", width: 3 },
  { id: "plain", width: 1 },
  { id: "figure", width: 2 },
];

class App {
  readonly folder: string;
  readonly boardsFolder: string;
  readonly settingsFile: string;
  readonly droppedFiles: string[];
  server: RunningServer | undefined;

  constructor(folder: string) {
    this.folder = folder;
    this.boardsFolder = path.join(folder, "boards");
    this.settingsFile = path.join(folder, "settings.json");
    this.droppedFiles = [path.join(folder, "dropped", "paper.pdf"), path.join(folder, "dropped", "growth.csv")];
  }

  static async start(): Promise<App> {
    const app = new App(await mkdtemp(path.join(tmpdir(), "deep-dive-test-")));
    await mkdir(app.boardsFolder);
    await mkdir(path.dirname(app.droppedFiles[0]!));
    await writeFile(app.droppedFiles[0]!, "%PDF-1.4 fake");
    await writeFile(app.droppedFiles[1]!, "strain,od\nA,0.4\n");
    await app.startServer();
    return app;
  }

  async startServer(): Promise<void> {
    this.server = await startServer({
      boardsFolder: this.boardsFolder,
      settingsFile: this.settingsFile,
      rendererFolder: RENDERER_FOLDER,
      agentProgram: new FakeAgentProgram(CARDS),
    });
  }

  async restart(): Promise<void> {
    await this.server?.close();
    await this.startServer();
  }

  async stop(): Promise<void> {
    await this.server?.close();
    await rm(this.folder, { recursive: true, force: true });
  }

  request(urlPath: string, init: RequestInit = {}): Promise<Response> {
    assert.ok(this.server);
    return fetch(new URL(urlPath, this.server.url), init);
  }

  async json<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(urlPath, init);
    assert.ok(response.ok, `${urlPath}: ${response.status} ${await response.clone().text()}`);
    return (await response.json()) as T;
  }

  createBoard(request: CreateBoardRequest): Promise<Response> {
    return this.request("/api/boards", { method: "POST", body: JSON.stringify(request) });
  }

  /** Creates a board with the dropped files and waits until its first run has ended. */
  async createBoardAndRun(name: string): Promise<BoardReport> {
    const response = await this.createBoard({ name, sourcePaths: this.droppedFiles, interestLine: "" });
    assert.equal(response.status, 201);
    return this.waitForRunEnd(((await response.json()) as BoardReport).id);
  }

  /** Reads the board's event stream until it reports that no run is going. */
  async waitForRunEnd(boardId: string): Promise<BoardReport> {
    const response = await this.request(`/api/boards/${encodeURIComponent(boardId)}/events`);
    assert.ok(response.body);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
        const board = JSON.parse(buffer.slice("data: ".length, end)) as BoardReport;
        buffer = buffer.slice(end + 2);
        // Leaving the loop cancels the stream.
        if (!board.running) return board;
      }
    }
    throw new Error("The event stream ended during a run.");
  }

  cardsFolder(boardId: string): string {
    return path.join(this.boardsFolder, boardId, "cards");
  }

  shownCardIds(boardId: string): Promise<string[]> {
    return this.json<BoardReport>(`/api/boards/${encodeURIComponent(boardId)}`).then((board) => board.cards.map((c) => c.id));
  }
}

describe("server with the fake agent program", () => {
  let app: App;

  beforeEach(async () => {
    app = await App.start();
  });

  afterEach(async () => {
    await app.stop();
  });

  test("creating a board copies the dropped files as sources and writes the first interest profile", async () => {
    const response = await app.createBoard({ name: "Growth", sourcePaths: app.droppedFiles, interestLine: "  why strain C is slow  " });
    assert.equal(response.status, 201);
    const board = (await response.json()) as BoardReport;
    const boardFolder = path.join(app.boardsFolder, board.id);

    assert.equal(board.name, "Growth");
    assert.deepEqual((await readdir(path.join(boardFolder, "sources"))).sort(), ["growth.csv", "paper.pdf"]);
    assert.equal(await readFile(path.join(boardFolder, "sources", "growth.csv"), "utf8"), "strain,od\nA,0.4\n");
    assert.equal(await readFile(path.join(boardFolder, "interest-profile.md"), "utf8"), "why strain C is slow\n");
    assert.deepEqual(await app.json<BoardSummary[]>("/api/boards"), [{ id: board.id, name: "Growth" }]);
    await app.waitForRunEnd(board.id);
  });

  test("a board created without the optional line gets an empty interest profile, and a repeated name its own folder", async () => {
    const first = await app.createBoardAndRun("Growth");
    const second = await app.createBoardAndRun("Growth");
    assert.deepEqual([first.id, second.id], ["Growth", "Growth 2"]);
    assert.equal(await readFile(path.join(app.boardsFolder, second.id, "interest-profile.md"), "utf8"), "");
  });

  const refusedRequests: [string, (app: App) => Partial<CreateBoardRequest>][] = [
    ["no name", (app) => ({ name: "  ", sourcePaths: app.droppedFiles, interestLine: "" })],
    ["a name of only dots and spaces", (app) => ({ name: ". .", sourcePaths: app.droppedFiles, interestLine: "" })],
    ["a name too long for a folder", (app) => ({ name: "a".repeat(300), sourcePaths: app.droppedFiles, interestLine: "" })],
    ["no dropped files", () => ({ name: "Empty", sourcePaths: [], interestLine: "" })],
    ["a dropped folder", (app) => ({ name: "Folder", sourcePaths: [app.folder], interestLine: "" })],
    ["two dropped files with one name", (app) => ({ name: "Twice", sourcePaths: [app.droppedFiles[0]!, app.droppedFiles[0]!], interestLine: "" })],
    ["two dropped files whose names differ only in case", (app) => ({ name: "Case", sourcePaths: [app.droppedFiles[0]!, app.folder + "/PAPER.pdf"], interestLine: "" })],
    ["no interest line field", (app) => ({ name: "Field", sourcePaths: app.droppedFiles })],
  ];
  for (const [refusal, request] of refusedRequests) {
    test(`creating a board with ${refusal} is refused and leaves no board folder`, async () => {
      await writeFile(path.join(app.folder, "PAPER.pdf"), "%PDF-1.4 other");
      const response = await app.createBoard(request(app) as CreateBoardRequest);
      assert.equal(response.status, 400);
      assert.deepEqual(await readdir(app.boardsFolder), []);
    });
  }

  test("a board creation that fails while copying the sources leaves no board folder", async () => {
    await chmod(app.droppedFiles[1]!, 0o000);
    const response = await app.createBoard({ name: "Unreadable", sourcePaths: app.droppedFiles, interestLine: "" });
    assert.equal(response.ok, false);
    assert.deepEqual(await readdir(app.boardsFolder), []);
  });

  test("a run writes card files, card records and a card order, and the board shows the cards in that order with their widths", async () => {
    const created = (await (await app.createBoard({ name: "Run", sourcePaths: app.droppedFiles, interestLine: "" })).json()) as BoardReport;
    assert.equal(created.running, true);
    const board = await app.waitForRunEnd(created.id);

    assert.deepEqual(board.cards, SHOWN_CARDS);
    assert.deepEqual(await app.json<BoardReport>(`/api/boards/${board.id}`), board);
    assert.deepEqual(JSON.parse(await readFile(path.join(app.boardsFolder, board.id, "card-order.json"), "utf8")), CARDS.map((c) => c.id));
    assert.deepEqual(JSON.parse(await readFile(path.join(app.cardsFolder(board.id), "figure.json"), "utf8")), RECORD);
    assert.match(await readFile(path.join(app.cardsFolder(board.id), "figure.html"), "utf8"), /<body>figure<\/body>/);
  });

  test("a card that asks for a width other than 1, 2 or 3 is not shown", async () => {
    const board = await app.createBoardAndRun("Width");
    const badWidth = card("bad-width", '<meta name="card-width" content="7">');
    await writeFile(path.join(app.cardsFolder(board.id), "bad-width.html"), badWidth.html);
    await writeFile(path.join(app.cardsFolder(board.id), "bad-width.json"), JSON.stringify(RECORD));
    assert.deepEqual(await app.shownCardIds(board.id), SHOWN_CARDS.map((c) => c.id));
  });

  const unusableRecords: [string, string | undefined][] = [
    ["no card record", undefined],
    ["an empty card record", ""],
    ["a card record that is not a JSON object", "[]"],
  ];
  for (const [state, recordText] of unusableRecords) {
    test(`a card with ${state} is neither shown nor served, and is shown once its card record exists`, async () => {
      const board = await app.createBoardAndRun("Record");
      if (recordText !== undefined) await writeFile(path.join(app.cardsFolder(board.id), "no-record.json"), recordText);
      assert.ok((await readdir(app.cardsFolder(board.id))).includes("no-record.html"));
      assert.ok(!(await app.shownCardIds(board.id)).includes("no-record"));
      assert.equal((await app.request(`/api/boards/${board.id}/cards/no-record`)).status, 404);

      await writeFile(path.join(app.cardsFolder(board.id), "no-record.json"), JSON.stringify(RECORD));
      assert.deepEqual(await app.shownCardIds(board.id), ["wide-table", "no-record", "plain", "figure"]);
      assert.equal((await app.request(`/api/boards/${board.id}/cards/no-record`)).status, 200);
    });
  }

  for (const orderText of ['["figure"', '{"order":["figure"]}', "[1, 2]"]) {
    test(`a card order of ${orderText} counts as no card order, and the cards follow by id`, async () => {
      const board = await app.createBoardAndRun("Order");
      await writeFile(path.join(app.boardsFolder, board.id, "card-order.json"), orderText);
      assert.deepEqual(await app.shownCardIds(board.id), ["figure", "plain", "wide-table"]);
      assert.equal((await app.waitForRunEnd(board.id)).cards.length, 3);
    });
  }

  test("a board folder whose board file cannot be read is left out of the list of boards", async () => {
    await app.createBoardAndRun("Readable");
    const broken = await app.createBoardAndRun("Broken");
    await writeFile(path.join(app.boardsFolder, broken.id, "board.json"), '{"name": "Broken"');
    assert.deepEqual(await app.json<BoardSummary[]>("/api/boards"), [{ id: "Readable", name: "Readable" }]);
    assert.equal((await app.request(`/api/boards/${broken.id}`)).status, 404);
  });

  test("the boards and their cards are read back from the boards folder alone after a restart", async () => {
    await app.createBoardAndRun("First");
    await app.createBoardAndRun("Second");
    const boardsBefore = await app.json<BoardSummary[]>("/api/boards");
    const reportsBefore = await Promise.all(boardsBefore.map((b) => app.json<BoardReport>(`/api/boards/${b.id}`)));
    await app.restart();
    assert.deepEqual(await app.json<BoardSummary[]>("/api/boards"), boardsBefore);
    const reportsAfter = await Promise.all(boardsBefore.map((b) => app.json<BoardReport>(`/api/boards/${b.id}`)));
    assert.deepEqual(reportsAfter, reportsBefore);
    assert.deepEqual(reportsAfter.map((r) => [r.name, r.cards]), [["Second", SHOWN_CARDS], ["First", SHOWN_CARDS]]);
  });

  test("a card is served in a sandbox that runs its inline scripts and loads nothing", async () => {
    const board = await app.createBoardAndRun("Sandbox");
    const response = await app.request(`/api/boards/${board.id}/cards/figure`);
    assert.equal(response.status, 200);
    const policy = response.headers.get("content-security-policy") ?? "";
    for (const directive of ["sandbox allow-scripts", "default-src 'none'", "script-src 'unsafe-inline'", "form-action 'none'"]) {
      assert.ok(policy.split("; ").includes(directive), `${directive} in ${policy}`);
    }
    assert.ok(!policy.includes("allow-same-origin") && !policy.includes("allow-forms"));
    const html = await response.text();
    assert.match(html, /^<!doctype html><html><head><script>/);
    assert.match(html, /<body>figure<\/body>/);
  });

  test("a request from a card, another page or another host is refused", async () => {
    const board = await app.createBoardAndRun("Refused");
    const fromCard: Record<string, string>[] = [{ origin: "null" }, { origin: "http://example.org" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "none" }];
    for (const headers of fromCard) {
      for (const urlPath of ["/api/boards", `/api/boards/${board.id}`, `/api/boards/${board.id}/cards/figure`]) {
        assert.equal((await app.request(urlPath, { headers })).status, 403, `GET ${urlPath} ${JSON.stringify(headers)}`);
      }
      const body = JSON.stringify({ name: "From a card", sourcePaths: app.droppedFiles, interestLine: "" });
      assert.equal((await app.request("/api/boards", { method: "POST", headers, body })).status, 403);
    }
    assert.deepEqual((await app.json<BoardSummary[]>("/api/boards")).map((b) => b.name), ["Refused"]);
    assert.equal((await app.request("/api/boards", { headers: { "sec-fetch-site": "same-origin" } })).status, 200);

    const wrongHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const { port } = new URL(app.server!.url);
      httpRequest({ host: "127.0.0.1", port, path: "/api/boards", headers: { host: `attacker.example:${port}` } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end();
    });
    assert.equal(wrongHostStatus, 403);
  });

  test("an address with a malformed escape is refused as a bad request", async () => {
    assert.equal((await app.request("/api/boards/%E0%A4%A")).status, 400);
  });

  test("the window starts in dark mode, and the chosen theme is kept after a restart", async () => {
    const pageTheme = async () => /data-theme="(\w+)"/.exec(await (await app.request("/", { headers: { "sec-fetch-site": "none" } })).text())?.[1];
    assert.equal(await pageTheme(), "dark");
    await app.json("/api/settings", { method: "PUT", body: JSON.stringify({ theme: "light" }) });
    await app.restart();
    assert.equal(await pageTheme(), "light");
    assert.equal((await app.request("/api/settings", { method: "PUT", body: JSON.stringify({ theme: "blue" }) })).status, 400);

    await writeFile(app.settingsFile, '{"theme": "blue"}');
    assert.equal(await pageTheme(), "dark");
  });
});
