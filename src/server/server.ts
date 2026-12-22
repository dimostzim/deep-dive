// The built-in local server. The window sends the user's actions here and reads boards from here;
// the board folders hold all board state.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { AgentProgram } from "../agent-programs/agent-program.ts";
import {
  AGENT_PROGRAM_SETUP_ACTIONS,
  CARD_ACTIONS,
  CARD_WIDTHS,
  type AcrossBoardRequest,
  type AddSourcesRequest,
  type AddSuggestedPaperRequest,
  type AddSuggestedPaperResponse,
  type AgentProgramChoice,
  type AgentProgramReport,
  type AgentProgramSetupAction,
  type AgentProgramSetupReport,
  type AnswerQuestionRequest,
  type EarlierAnswerChoiceRequest,
  type BoardReport,
  type CardAction,
  type CardActionRequest,
  type CardRecordReport,
  type CardVersionRequest,
  type CardWidth,
  type CreateBoardRequest,
  type CreateUserCardImage,
  type CreateUserCardRequest,
  type ExportPinnedRequest,
  type GitStatus,
  type MemoryFileRequest,
  type MemoryVersionsReport,
  type PromptRequest,
  type QueuedJobReport,
  type RemakeCardRequest,
  type SinceLastVisitReport,
  type StartAgentProgramSetupRequest,
  type StartExportPinnedResponse,
  type SpecTextReport,
  type SubmitAgentProgramSetupCodeRequest,
  type ThumbsDownRequest,
  type WebSearchRequest,
  type WriteSpecRequest,
} from "../shared/api.ts";
import { BoardNotFound, BoardRecordsConflict, BoardStore, CardChanged, InvalidBoardRequest, isAgentProgramChoice, readAgentProgramChoice } from "./board-store.ts";
import { addCardBridge, addFigureScript, CARD_CONTENT_SECURITY_POLICY, loadCardFontStyle } from "./card-page.ts";
import {
  checkFilesystemWorker,
  claimFilesystemWorker,
  FilesystemWorkerUnavailable,
  readFilesystemWorkerStatus,
  SYSTEM_PYTHON,
  whenFilesystemWorkerReady,
} from "./confined-fs.ts";
import { checkSomePinnedCardIsShown, ExportAbortedError, exportPinnedCards, InvalidExportRequest, validateExportDestinationFolder } from "./export-pinned.ts";
import { findWorkingGit, type GitLookup } from "./git-program.ts";
import { SpecIsRunning } from "./job-store.ts";
import { describeChangesSince } from "./since-last-visit.ts";
import { writeLineOfOrigin } from "./line-of-origin.ts";
import { ProviderLimitsCache, type ProviderLimitsCacheOptions } from "./limits-cache.ts";
import { DEFAULT_PAPER_DOWNLOAD, downloadSuggestedPaper, type PaperDownloadOptions } from "./paper-download.ts";
import { installedPdfToolsFolder } from "./pdf-tools.ts";
import { DisabledReleaseChecker, type ReleaseCheckerLike } from "./release-checker.ts";
import {
  AGENT_PROGRAMS_CHANGED,
  AGENT_PROGRAMS_REVISION_HEADER,
  ProviderStatusCache,
  type AgentProgramSnapshot,
} from "./provider-status-cache.ts";
import { BOARD_CHANGED, BoardBeingDeleted, RunAlreadyGoing, RunController, TargetedRunAlreadyGoing } from "./run-controller.ts";
import { BoardPythonManager, findUv, nameUvCopyFolder, type UvSetup } from "./python-environment.ts";
import { InvalidSettings, SettingsStore } from "./settings-store.ts";
import { findStartUpQuestion, reportStartUpQuestions } from "./start-up-questions.ts";
import { isTerminalSetupPhase, SETUP_CHANGED, SetupBadRequest, SetupConflict, SetupController, SetupNotFound } from "./setup-controller.ts";
import { InvalidUserCardRequest, MAX_USER_CARD_BODY_BYTES } from "./user-card.ts";
import { findSystemCommand } from "./platform.ts";
import { ensureV2PythonEnv } from "../v2/python-env.ts";
import { createV2ServerRouter } from "../v2/server-routes.ts";
import type { CheckEnvironmentSpec } from "../v2/types.ts";

export interface ServerOptions {
  boardsFolder: string;
  settingsFile: string;
  /** Folder holding the built window: index.html, app.js and app.css. */
  rendererFolder: string;
  /** The agent programs a board can choose from, in the order the picker lists them; the first one is the default. */
  agentPrograms: AgentProgram[];
  /** How often the cards, card order and interest profile of a board are checked for changes during a run. */
  cardCheckIntervalMs: number;
  /** Shows the user a source file at a page, outside the window. */
  openSourcePage(filePath: string, page: number): Promise<void>;
  /** Opens a paper suggestion's http or https link in the user's default browser. */
  openExternalLink(url: string): Promise<void>;
  /** Opens a validated sign-in link in the user's default browser; must never log any part of the link. */
  openSignInLink(url: string): Promise<void>;
  /** Limits for downloading a suggested paper's open-access PDF; defaults to DEFAULT_PAPER_DOWNLOAD. */
  paperDownload?: PaperDownloadOptions;
  /** Grace period for a picker setup operation to attach its SSE stream before being cancelled. */
  setupAttachGraceMs?: number;
  /** Called with the canonical path of each export folder created by POST /api/boards/:boardId/export-pinned. */
  onExportCreated?(exportFolder: string): void;
  /** Optional override for the per-board parallel per-source ingestion concurrency ceiling (defaults to MAX_CONCURRENT_SOURCE_INGESTS). */
  maxConcurrentSourceIngests?: number;
  /** How long the start-up window waits for answers before the first analysis run starts by itself; defaults to FIRST_ANALYSIS_WAIT_MS. */
  firstAnalysisWaitMs?: number;
  /** Whether authenticated `GET /` responses embed the API token in `<meta>` for standalone browsers (false in Electron, where preload supplies it). Defaults to true. */
  embedTokenInHtml?: boolean;
  /** Optional GitHub Release update checker (provided by the Electron main process; disabled by default in tests). */
  releaseChecker?: ReleaseCheckerLike;
  /** Optional cache/timeout tuning for live provider usage limits queries. */
  limitsCacheOptions?: ProviderLimitsCacheOptions;
  /** Where uv is found or put, and the data folder that holds the package cache folder, shared by all boards. */
  uvSetup: UvSetup;
  /** The system Python that the filesystem worker prefers to the app's own; defaults to SYSTEM_PYTHON. */
  systemPython?: string;
  /** How the export finds a working git; by default on the app's PATH. */
  gitLookup?: GitLookup;
}

export const API_TOKEN_HEADER = "X-Deep-Dive-Token";
export const ADDED_SOURCES_HEADER = "X-Deep-Dive-Added-Sources";
export const SESSION_COOKIE_NAME = "deep_dive_session";

export interface RunningServer {
  url: string;
  /** Authenticated browser launch URL (`/?token=...`) for standalone/browser sessions. */
  launchUrl: string;
  /** Per-launch secret token required on API requests; kept only in memory. */
  token: string;
  /** Convenience header map containing `{ [API_TOKEN_HEADER]: token }` for callers and tests. */
  authHeaders: Record<string, string>;
  close(): Promise<void>;
}

const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024;

const RENDERER_FILES: Record<string, { file: string; type: string }> = {
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};
const RENDERER_ASSET_TYPES: Record<string, string> = {
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]+$/;
const APP_CONTENT_SECURITY_POLICY = "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'";
const API_HEADERS = { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "frame-ancestors 'none'" };
/** Stands in index.html for the theme, so that the window paints in the chosen theme from the start. */
const THEME_PLACEHOLDER = "{{theme}}";

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A request that the app cannot answer yet but will soon, such as while it installs Python: 503 with Retry-After, which a failure lacks. */
class NotReadyYet extends RequestError {
  static readonly RETRY_AFTER_SECONDS = 3;

  constructor(message: string) {
    super(503, message);
  }
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  // Per-launch cryptographic secret kept strictly in process memory so other local processes cannot drive the API.
  const apiToken = randomBytes(32).toString("hex");
  const apiTokenBuffer = Buffer.from(apiToken, "utf8");
  const isValidToken = (candidate: string | undefined): boolean => {
    if (candidate === undefined || candidate.length !== apiToken.length) return false;
    const candidateBuffer = Buffer.from(candidate, "utf8");
    return candidateBuffer.length === apiTokenBuffer.length && timingSafeEqual(candidateBuffer, apiTokenBuffer);
  };
  const readHeaderToken = (request: IncomingMessage): string | undefined => {
    const raw = request.headers[API_TOKEN_HEADER.toLowerCase()];
    return typeof raw === "string" ? raw : undefined;
  };
  const readCookieToken = (request: IncomingMessage): string | undefined => {
    const cookieHeader = request.headers.cookie;
    if (typeof cookieHeader !== "string" || cookieHeader === "") return undefined;
    for (const part of cookieHeader.split(";")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      if (part.slice(0, eq).trim() === SESSION_COOKIE_NAME) return part.slice(eq + 1).trim();
    }
    return undefined;
  };
  const sessionCookieHeader = `${SESSION_COOKIE_NAME}=${apiToken}; HttpOnly; SameSite=Strict; Path=/`;

  // A board that has no choice of its own, from before the picker, runs the first agent program with its default.
  const [firstAgentProgram] = options.agentPrograms;
  const store = new BoardStore(
    options.boardsFolder,
    { agentProgram: firstAgentProgram!.name, ...firstAgentProgram!.defaultChoice },
    options.uvSetup.dataFolder,
  );
  const settings = new SettingsStore(options.settingsFile);
  const python = new BoardPythonManager(options.uvSetup);
  const releaseFilesystemWorker = claimFilesystemWorker({
    systemPython: options.systemPython ?? SYSTEM_PYTHON,
    installAppPython: (signal) => python.installWorkerPython(signal),
  });
  const runs = new RunController(
    store,
    options.agentPrograms,
    options.cardCheckIntervalMs,
    options.uvSetup,
    python,
    options.maxConcurrentSourceIngests,
    options.firstAnalysisWaitMs,
  );
  // Every board file goes through the filesystem worker. When the system Python is unusable, the server
  // starts while the app installs its own, and board requests get the worker's message until it is ready.
  let areBoardsReady = false;
  const boardsReady = (async () => {
    await whenFilesystemWorkerReady();
    await store.removeUnfinishedSourceCopies();
    for (const { id: boardId } of await store.listBoards()) {
      // One board whose records cannot be read must not keep the others, or the app, from opening.
      const boardFolder = await store.boardFolder(boardId).catch((error: unknown) => {
        console.error(`The board "${boardId}" could not be opened to finish what the app left unfinished on it:`, error);
        return undefined;
      });
      if (boardFolder === undefined) continue;
      await store.putBackUnfinishedCardReplacement(boardFolder).catch((error: unknown) =>
        console.error(`Putting back the card whose replacement the app left unfinished on board "${boardId}" failed:`, error),
      );
      await runs.endRemakesLeftUnhandled(boardId, boardFolder).catch((error: unknown) =>
        console.error(`Ending the Remake requests that the app left unhandled on board "${boardId}" failed:`, error),
      );
      await runs.resumeStartUpWait(boardId, boardFolder).catch((error: unknown) =>
        console.error(`Showing again the start-up questions of board "${boardId}" failed:`, error),
      );
    }
    areBoardsReady = true;
  })();
  boardsReady.catch(() => {});
  if ((await checkFilesystemWorker()).status === "ready") await boardsReady;
  const cardFontStyle = await loadCardFontStyle(options.rendererFolder);
  await python.clearStaleActiveGuards();
  const jobs = runs.jobs;
  const setup = new SetupController(options.agentPrograms, options.openSignInLink, options.setupAttachGraceMs);
  const statusCache = new ProviderStatusCache(options.agentPrograms, path.join(options.uvSetup.dataFolder, "provider-status-cache.json"));
  const limitsCache = new ProviderLimitsCache(options.agentPrograms, options.limitsCacheOptions);
  const resolvedV2UvPath =
    (await findUv([
      ...options.uvSetup.uvFolders,
      ...(options.uvSetup.uvDownload !== undefined
        ? [path.join(options.uvSetup.dataFolder, nameUvCopyFolder(options.uvSetup.uvDownload))]
        : []),
    ])) ??
    findSystemCommand("uv", options.uvSetup.uvFolders) ??
    "";
  const pdfToolsFolder = installedPdfToolsFolder();
  const v2Router = createV2ServerRouter({
    boardsFolder: options.boardsFolder,
    agentPrograms: options.agentPrograms,
    packageCacheFolder: python.packageCacheFolder,
    pythonsFolder: python.pythonsFolder,
    uvPath: resolvedV2UvPath,
    ...(pdfToolsFolder !== undefined ? { pdfToolsFolder } : {}),
    resolvePythonEnv: async (
      signal?: AbortSignal,
      envSpec?: CheckEnvironmentSpec,
      extraOpts?: { pinnedRequirementsPath?: string },
    ) => {
      const effectiveSignal = signal ?? closingController.signal;
      const uvPath = await python.ensureUv(effectiveSignal);
      if (uvPath === undefined) {
        throw new Error("Aborted while resolving uv for Deep Dive v2 Python environment.");
      }
      const basePythonPath = await python.installWorkerPython(effectiveSignal);
      return ensureV2PythonEnv({
        uvPath,
        pythonsFolder: python.pythonsFolder,
        packageCacheFolder: python.packageCacheFolder,
        installerCacheFolder: path.join(python.pythonsFolder, ".installer-cache"),
        boardsFolder: options.boardsFolder,
        basePythonPath,
        ...(envSpec !== undefined ? { envSpec } : {}),
        ...(extraOpts?.pinnedRequirementsPath !== undefined
          ? { pinnedRequirementsPath: extraOpts.pinnedRequirementsPath }
          : {}),
        signal: effectiveSignal,
      });
    },
    requireFigure: true,
    limitsCache,
    openSourcePage: options.openSourcePage,
    ...(options.onExportCreated !== undefined ? { onExportCreated: options.onExportCreated } : {}),
    appDataFolder: options.uvSetup.dataFolder,
    writeLastAgentProgramChoice: (choice) => settings.writeLastAgentProgramChoice(choice),
  });
  const releaseChecker: ReleaseCheckerLike = options.releaseChecker ?? new DisabledReleaseChecker("0.0.0");
  const boardEventListeners = new Map<string, number>();
  const inFlightSseReads = new Set<Promise<void>>();
  const startingRemakes = new Set<string>();
  const deletingBoards = new Set<string>();
  const boardOperations = new Map<string, Set<{ controller: AbortController; done: Promise<void> }>>();

  function trackBoardOperation<T>(boardId: string, fn: (deleteSignal: AbortSignal) => Promise<T>): Promise<T> {
    if (deletingBoards.has(boardId)) {
      return Promise.reject(new RequestError(409, `Board "${boardId}" is being deleted.`));
    }
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry = { controller, done };
    let ops = boardOperations.get(boardId);
    if (ops === undefined) {
      ops = new Set();
      boardOperations.set(boardId, ops);
    }
    ops.add(entry);
    return (async () => {
      try {
        return await fn(controller.signal);
      } finally {
        ops.delete(entry);
        if (ops.size === 0) boardOperations.delete(boardId);
        resolveDone();
      }
    })();
  }

  /** The reads of each board going on. A board read also writes (the Jobs state, migrations), so a deletion waits for them. */
  const boardReads = new Map<string, Set<Promise<unknown>>>();

  /** Runs a read of the board, refused once the board is being deleted, and kept until it ends so that a deletion waits for it. */
  function trackBoardRead<T>(boardId: string, read: () => Promise<T>): Promise<T> {
    if (deletingBoards.has(boardId)) return Promise.reject(new RequestError(409, `Board "${boardId}" is being deleted.`));
    const reading = read();
    let reads = boardReads.get(boardId);
    if (reads === undefined) {
      reads = new Set();
      boardReads.set(boardId, reads);
    }
    const ownReads = reads;
    ownReads.add(reading);
    void reading
      .finally(() => {
        ownReads.delete(reading);
        if (ownReads.size === 0 && boardReads.get(boardId) === ownReads) boardReads.delete(boardId);
      })
      .catch(() => {});
    return reading;
  }

  async function abortBoardOperations(boardId: string): Promise<void> {
    const ops = boardOperations.get(boardId);
    if (ops === undefined || ops.size === 0) return;
    const snapshot = [...ops];
    for (const op of snapshot) op.controller.abort();
    await Promise.allSettled(snapshot.map((op) => op.done));
  }
  setup.events.on(SETUP_CHANGED, (report: AgentProgramSetupReport) => {
    if (isTerminalSetupPhase(report.phase)) statusCache.invalidate(report.agentProgram);
  });
  const closingController = new AbortController();
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const appOrigin = `http://${host}`;

  const readBoard = (boardId: string): Promise<BoardReport> => trackBoardRead(boardId, () => readBoardUntracked(boardId));
  /** The revision of the last board read; a read that starts later sees every change made before it started. */
  let lastBoardRevision = 0;
  const readBoardUntracked = async (boardId: string): Promise<BoardReport> => {
    await jobs.migrateAnalysisSuggestionCards(boardId);
    // Starting from the clock keeps revisions growing when the server starts again under an open window.
    const revision = (lastBoardRevision = Math.max(Date.now(), lastBoardRevision + 1));
    const startUpQuestions = runs.readStartUpQuestions(boardId);
    const firstAnalysisStartsAt = runs.readFirstAnalysisStart(boardId);
    const board = {
      revision,
      ...(await store.readBoard(
        boardId,
        runs.readRunReport(boardId),
        runs.readTargetedRunReports(boardId),
        runs.readActiveExportProcesses(boardId),
        runs.readLastExport(boardId),
        await jobs.readJobs(boardId, readSpecRuns(boardId)),
      )),
    };
    if (startUpQuestions.length === 0) return board;
    const boardFolder = await store.boardFolder(boardId);
    const [answers, firstAnalysisRun] = await Promise.all([store.readStartUpAnswers(boardFolder), store.readFirstAnalysisRun(boardFolder)]);
    return {
      ...board,
      activeProcesses: [...runs.readFirstAnalysisWaitProcesses(boardId), ...board.activeProcesses],
      startUpQuestions: reportStartUpQuestions(startUpQuestions, answers, firstAnalysisRun?.startUpAnswersLines),
      ...(firstAnalysisStartsAt === undefined ? {} : { firstAnalysisStartsAt }),
    };
  };

  /** The records of the user leaving a board that are being written, which a read of what changed and closing the server wait for. */
  const lastVisitWrites = new Set<Promise<void>>();

  /** Records now as when the user last left the board, unless the board is being deleted or is gone. */
  function recordLeaving(boardId: string): Promise<void> {
    const writing = trackBoardOperation(boardId, () => store.recordLastVisit(boardId)).catch((error: unknown) => {
      if (!(error instanceof BoardNotFound) && !(error instanceof RequestError)) console.error(`Recording that the user left board "${boardId}" failed:`, error);
    });
    lastVisitWrites.add(writing);
    void writing.finally(() => lastVisitWrites.delete(writing));
    return writing;
  }

  /** What changed on the board since the user last left it; null when nothing did, or the user never left it. */
  async function readSinceLastVisit(boardId: string): Promise<SinceLastVisitReport | null> {
    await Promise.all(lastVisitWrites);
    const lastVisit = await store.readLastVisit(boardId);
    if (lastVisit === undefined) return null;
    const board = await readBoard(boardId);
    const [cardRecords, findingsVersions, specAddedTimes, failedSpecRuns, endOfRunMessageWrittenAt] = await Promise.all([
      store.readCardRecordTimes(boardId, board.cards.map((card) => card.id)),
      store.listMemoryVersions(boardId, "findings"),
      jobs.readAddedTimes(boardId),
      jobs.readFailedRuns(boardId),
      store.readEndOfRunMessageTime(boardId),
    ]);
    return describeChangesSince(lastVisit, {
      board,
      cardRecords,
      findingsVersions,
      specAddedTimes,
      failedSpecRuns,
      endOfRunMessageWrittenAt,
      startUpQuestionsAskedAt: runs.readStartUpQuestionsAskedAt(boardId),
    });
  }

  /** The runs of specs going on the board, by spec id. */
  function readSpecRuns(boardId: string): Map<string, QueuedJobReport["run"]> {
    return new Map(
      runs
        .readTargetedRunReports(boardId)
        .filter((report) => report.kind === "spec" && report.specId !== undefined && report.startedAt !== undefined)
        .map((report) => [
          report.specId!,
          { id: report.id, startedAt: report.startedAt!, ...(report.overtimeSince === undefined ? {} : { overtimeSince: report.overtimeSince }) },
        ]),
    );
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", appOrigin);
    } catch {
      throw new RequestError(400, "The address is not valid.");
    }
    const method = request.method;
    // Only the window may talk to the server: this refuses cards (whose origin is opaque, so the
    // browser marks their requests cross-site), other web pages and DNS rebinding. The browser
    // marks the window's first load "none"; requests without these headers come from outside a browser.
    const fetchSite = request.headers["sec-fetch-site"];
    const isFirstLoad = fetchSite === "none" && method === "GET" && url.pathname === "/";
    if (request.headers.host !== host) throw new RequestError(403, "Wrong host.");
    if ((fetchSite !== undefined && fetchSite !== "same-origin" && !isFirstLoad) ||
      (request.headers.origin !== undefined && request.headers.origin !== appOrigin)) {
      throw new RequestError(403, "Requests are accepted only from the app window.");
    }
    const parts = url.pathname.split("/").slice(1).map(decodePathPart);

    if (method === "GET" && url.pathname === "/") {
      const queryToken = url.searchParams.get("token") ?? undefined;
      const hasValidQuery = isValidToken(queryToken);
      const hasValidHeader = isValidToken(readHeaderToken(request));
      const hasValidCookie = isValidToken(readCookieToken(request));
      if (!hasValidQuery && !hasValidHeader && !hasValidCookie) {
        throw new RequestError(403, "Requests require the per-launch app token.");
      }
      const page = await readFile(path.join(options.rendererFolder, "index.html"), "utf8");
      const { theme } = await settings.read();
      let html = page.replace(THEME_PLACEHOLDER, theme);
      if (options.embedTokenInHtml !== false) {
        html = html.replace("</head>", `<meta name="deep-dive-api-token" content="${apiToken}">\n</head>`);
      }
      const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": APP_CONTENT_SECURITY_POLICY,
        "Cache-Control": "no-store",
      };
      if (hasValidQuery || hasValidHeader) {
        headers["Set-Cookie"] = sessionCookieHeader;
      }
      response.writeHead(200, headers);
      response.end(html);
      return;
    }
    const rendererFile = RENDERER_FILES[url.pathname];
    if (method === "GET" && rendererFile !== undefined) {
      const body = await readFile(path.join(options.rendererFolder, rendererFile.file));
      response.writeHead(200, { "Content-Type": rendererFile.type, "X-Content-Type-Options": "nosniff" });
      response.end(body);
      return;
    }
    if (method === "GET" && parts.length === 2 && parts[0] === "assets" && parts[1] !== undefined) {
      const assetName = parts[1];
      const assetType = RENDERER_ASSET_TYPES[path.extname(assetName).toLowerCase()];
      if (!SAFE_ASSET_NAME.test(assetName) || assetName.includes("..") || assetType === undefined) {
        throw new RequestError(404, "Not found.");
      }
      try {
        const assetPath = path.join(options.rendererFolder, "assets", assetName);
        if (!(await lstat(assetPath)).isFile()) throw new RequestError(404, "Not found.");
        const body = await readFile(assetPath);
        const headers: Record<string, string> = {
          "Content-Type": assetType,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "public, max-age=31536000, immutable",
        };
        if (assetType === "image/svg+xml") {
          headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
        }
        response.writeHead(200, headers);
        response.end(body);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RequestError(404, "Not found.");
        throw error;
      }
    }
    if (parts[0] !== "api") throw new RequestError(404, "Not found.");

    // Authenticate every /api request with the per-launch secret. SSE streams and card iframe HTML loads
    // cannot send custom headers from standard browser APIs, so they accept the HttpOnly SameSite=Strict
    // session cookie as well as the header; every JSON API read and every mutation strictly requires the header.
    const isBrowserStreamOrFrame =
      method === "GET" &&
      (url.pathname === "/api/agent-programs/events" ||
        (parts.length === 4 && parts[1] === "boards" && parts[3] === "events") ||
        (parts.length === 6 && parts[1] === "agent-programs" && parts[3] === "setup" && parts[5] === "events") ||
        (parts.length === 5 && parts[1] === "boards" && parts[3] === "cards") ||
        (parts.length === 5 && parts[1] === "v2" && parts[2] === "projects" && parts[4] === "events") ||
        (parts.length === 7 && parts[1] === "v2" && parts[2] === "projects" && parts[4] === "checks" && parts[6] === "figure"));
    const headerAuthorized = isValidToken(readHeaderToken(request));
    const cookieAuthorized = isBrowserStreamOrFrame && isValidToken(readCookieToken(request));
    if (!headerAuthorized && !cookieAuthorized) {
      throw new RequestError(403, "Requests require the per-launch app token.");
    }

    if (parts[1] === "v2") {
      if (await v2Router.handle(request, response, url)) return;
      throw new RequestError(404, "Not found.");
    }

    if (url.pathname === "/api/settings" && method === "GET") {
      return sendJson(response, await settings.read());
    }
    if (url.pathname === "/api/settings" && method === "PUT") {
      await settings.writeTheme(await readJsonBody(request));
      return sendJson(response, await settings.read());
    }
    if (url.pathname === "/api/git" && method === "GET") {
      const status: GitStatus = { isInstalled: (await findWorkingGit(options.gitLookup)) !== undefined };
      return sendJson(response, status);
    }
    if (url.pathname === "/api/app-update" && method === "GET") {
      return sendJson(response, await releaseChecker.check());
    }
    if (url.pathname === "/api/app-update/open" && method === "POST") {
      let releaseUrl = releaseChecker.readCachedReleaseUrl();
      if (releaseUrl === null) {
        const fresh = await releaseChecker.check();
        releaseUrl = fresh.updateAvailable ? releaseChecker.readCachedReleaseUrl() : null;
      }
      if (releaseUrl === null) throw new RequestError(404, "No release update is available.");
      await options.openExternalLink(releaseUrl);
      response.writeHead(204, API_HEADERS);
      response.end();
      return;
    }
    if (url.pathname === "/api/agent-programs" && method === "GET") {
      const snapshot = await statusCache.getSnapshot({ forceRefresh: url.searchParams.get("refresh") === "1" });
      return sendJson(response, snapshot.agentPrograms, 200, { [AGENT_PROGRAMS_REVISION_HEADER]: String(snapshot.revision) });
    }
    if (url.pathname === "/api/agent-programs/limits" && method === "GET") {
      const snapshot = await limitsCache.getSnapshot({ forceRefresh: url.searchParams.get("refresh") === "1" });
      return sendJson(response, snapshot);
    }
    if (url.pathname === "/api/agent-programs/limits/refresh" && method === "POST") {
      const snapshot = await limitsCache.getSnapshot({ forceRefresh: true });
      return sendJson(response, snapshot);
    }
    if (url.pathname === "/api/agent-programs/events" && method === "GET") {
      return sendAgentProgramEvents(request, response);
    }
    if (parts[1] === "agent-programs") {
      const [, , agentProgramName, resource, operationId, subResource] = parts;
      if (agentProgramName === undefined || resource !== "setup") throw new RequestError(404, "Not found.");
      if (parts.length === 4 && method === "POST") {
        const { action } = parseStartSetupRequest(await readJsonBody(request));
        return sendJson(response, setup.start(agentProgramName, action), 201);
      }
      if (operationId === undefined) throw new RequestError(404, "Not found.");
      if (parts.length === 5 && method === "GET") return sendJson(response, setup.read(agentProgramName, operationId));
      if (parts.length === 5 && method === "DELETE") return sendJson(response, await setup.cancel(agentProgramName, operationId));
      if (parts.length === 6 && subResource === "events" && method === "GET") {
        return sendSetupEvents(request, response, agentProgramName, operationId);
      }
      if (parts.length === 6 && subResource === "code" && method === "POST") {
        const { code } = parseSubmitSetupCodeRequest(await readJsonBody(request));
        return sendJson(response, await setup.submitCode(agentProgramName, operationId, code));
      }
      throw new RequestError(404, "Not found.");
    }
    if (parts[1] === "boards" && !areBoardsReady) {
      const worker = readFilesystemWorkerStatus();
      if (worker.status === "installing") throw new NotReadyYet(worker.message);
      await boardsReady;
    }
    if (url.pathname === "/api/boards" && method === "GET") return sendJson(response, await store.listBoards());
    if (url.pathname === "/api/skipped-board-folders" && method === "GET") return sendJson(response, await store.listSkippedBoardFolders());
    if (url.pathname === "/api/boards" && method === "POST") {
      const createRequest = parseCreateBoardRequest(await readJsonBody(request), options.agentPrograms);
      const { id: boardId, sourceNames } = await store.createBoard(createRequest);
      if (createRequest.agentProgramChoice !== undefined) {
        await store.writeAgentProgramChoice(boardId, createRequest.agentProgramChoice);
        await settings.writeLastAgentProgramChoice(createRequest.agentProgramChoice);
      } else {
        // None is written when no agent program is available, so that the first run fails with the reason.
        const newBoardChoice = await runs.chooseForNewBoard((await settings.read()).lastAgentProgramChoice);
        if (newBoardChoice !== undefined) await store.writeAgentProgramChoice(boardId, newBoardChoice);
      }
      const boardFolder = await store.boardFolder(boardId);
      // Started first, so that the first analysis run, which follows the source ingests, also waits for the start-up questions.
      await runs.startStartUpQuestions(boardId, boardFolder);
      await runs.startSourceIngestionBatch(boardId, boardFolder, sourceNames, runs.readStopGeneration(boardId));
      return sendJson(response, await readBoard(boardId), 201);
    }

    const [, section, boardId, item, cardId, cardItem] = parts;
    if (section !== "boards" || boardId === undefined) throw new RequestError(404, "Not found.");
    if (deletingBoards.has(boardId)) {
      throw new RequestError(409, `Board "${boardId}" is being deleted.`);
    }
    if (method === "DELETE" && parts.length === 3) {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const boardFolder = await store.boardFolder(boardId);
      if (deletingBoards.has(boardId)) {
        throw new RequestError(409, `Board "${boardId}" is being deleted.`);
      }
      deletingBoards.add(boardId);
      runs.markBoardDeleting(boardId);
      try {
        await Promise.all([
          abortBoardOperations(boardId),
          Promise.allSettled(boardReads.get(boardId) ?? []),
          runs.stopAllBoardRuns(boardId),
        ]);
        await runs.closeBoardSessions(boardFolder);
        await store.deleteBoard(boardId);
        runs.clearDeletedBoardState(boardId);
      } finally {
        runs.clearBoardDeleting(boardId);
        deletingBoards.delete(boardId);
      }
      runs.events.emit(BOARD_CHANGED, boardId);
      response.writeHead(204, API_HEADERS);
      response.end();
      return;
    }
    // Custom panel added directly by the user (note, uploaded image/figure, or both).
    if (method === "POST" && parts.length === 4 && item === "cards") {
      const cardRequest = parseCreateUserCardRequest(
        await readJsonBody(request, MAX_USER_CARD_BODY_BYTES, "The uploaded panel is too large (maximum image size is 20 MiB)."),
      );
      const skipBoardMirror = runs.isDeferringCardOrderMirror(boardId);
      const createdCardId = await store.createUserCard(boardId, cardRequest, { skipBoardMirror });
      await runs.recordConcurrentUserCard(boardId, createdCardId, skipBoardMirror);
      runs.events.emit(BOARD_CHANGED, boardId);
      return sendJson(response, await readBoard(boardId), 201);
    }
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "actions") {
      const action = parseCardActionRequest(await readJsonBody(request)).action;
      await store.recordCardAction(boardId, cardId, action);
      if (action === "thumbs-down") await runs.stopTargetedRunsForCard(boardId, cardId);
      runs.events.emit(BOARD_CHANGED, boardId);
      return sendJson(response, await readBoard(boardId));
    }
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "thumbs-down") {
      const { reason, acrossBoard } = parseOptionalReasonRequest(await readOptionalJsonBody(request));
      await store.recordThumbsDown(boardId, cardId, reason, acrossBoard);
      await runs.stopTargetedRunsForCard(boardId, cardId);
      runs.events.emit(BOARD_CHANGED, boardId);
      return sendJson(response, await readBoard(boardId));
    }
    // The user's answer to an open question card, or a changed answer to one answered before: a statement the interest profile learns.
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "answer") {
      const stopGen = runs.readStopGeneration(boardId);
      const { answer, cardVersion } = parseAnswerQuestionRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const lineNumber = await store.recordAnswer(boardId, cardId, answer, cardVersion, findStartUpQuestion(runs.readStartUpQuestions(boardId), cardId)?.question);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        await runs.receiveStartUpAnswers(boardId);
        await runs.learnStatement(boardId, await store.boardFolder(boardId), lineNumber, stopGen);
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId));
      });
    }
    // The user's choice about the cards made with the earlier answer to a question card: Redo these, which remakes them in one run, or Keep them.
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "earlier-answer-cards") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      const { choice } = parseEarlierAnswerChoiceRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const waiting = await store.readCardsOfEarlierAnswer(boardId, cardId);
        if (waiting === undefined) throw new RequestError(404, `No cards made with an earlier answer to "${cardId}" wait for a choice on board "${boardId}".`);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        const boardFolder = await store.boardFolder(boardId);
        const cardIds = waiting.cards.map((card) => card.id);
        const refuseWhileRedoGoing = (isRecorded: boolean) => {
          if (!isRecorded) throw new RequestError(409, "Redo these is still going for this answer. Choose about these cards when it ends.");
        };
        if (choice === "redo") {
          const label = `Redo the cards made with the earlier answer to "${waiting.question}"`;
          // Recorded before the run starts, so that its end, however soon, finds it; taken back when the run does not start.
          refuseWhileRedoGoing(await store.recordEarlierAnswerChoice(boardFolder, waiting.lineNumber, cardIds, label));
          try {
            await runs.startTargetedRun(
              boardId,
              boardFolder,
              {
                kind: "redo-cards",
                targetCards: waiting.cards,
                restsOn: waiting.restsOn,
                label,
                question: waiting.question,
                answer: waiting.answer,
                answerLineNumber: waiting.lineNumber,
              },
              { expectedStopGeneration: stopGen },
            );
          } catch (error) {
            await store.endEarlierAnswerRedo(boardFolder, waiting.lineNumber, false);
            throw error;
          }
        } else {
          refuseWhileRedoGoing(await store.recordEarlierAnswerChoice(boardFolder, waiting.lineNumber, cardIds));
        }
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId), choice === "redo" ? 201 : 200);
      });
    }
    if (method === "POST" && parts.length === 5 && item === "start-up-questions" && cardId === "accept-recommended") {
      const stopGen = runs.readStopGeneration(boardId);
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const lineNumber = await store.recordRecommendedStartUpAnswers(boardId, runs.readStartUpQuestions(boardId));
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        if (lineNumber !== undefined) {
          await runs.receiveStartUpAnswers(boardId);
          await runs.learnStatement(boardId, await store.boardFolder(boardId), lineNumber, stopGen);
          runs.events.emit(BOARD_CHANGED, boardId);
        }
        return sendJson(response, await readBoard(boardId));
      });
    }
    // Decline in the start-up window: a decline of a start-up question that is not yet a card, which settles it as an answer does.
    if (method === "POST" && parts.length === 6 && item === "start-up-questions" && cardId !== undefined && cardItem === "decline") {
      const startUpQuestion = findStartUpQuestion(runs.readStartUpQuestions(boardId), cardId);
      if (startUpQuestion === undefined) {
        throw new RequestError(404, `No start-up question "${cardId}" is shown on board "${boardId}".`);
      }
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await store.recordStartUpQuestionDecline(boardId, cardId, startUpQuestion.question);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        await runs.receiveStartUpAnswers(boardId);
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId));
      });
    }
    if (method === "POST" && parts.length === 5 && item === "start-up-questions" && cardId === "start-first-analysis") {
      runs.startFirstAnalysisNow(boardId);
      return sendJson(response, await readBoard(boardId));
    }
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "send-to-end") {
      const { reason, acrossBoard } = parseOptionalReasonRequest(await readOptionalJsonBody(request));
      await store.recordSendToEnd(boardId, cardId, reason, acrossBoard);
      runs.events.emit(BOARD_CHANGED, boardId);
      return sendJson(response, await readBoard(boardId));
    }
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "remake") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      const { feedback, acrossBoard } = parseRemakeCardRequest(await readJsonBody(request));
      const trimmedFeedback = feedback.trim();
      if (trimmedFeedback === "") throw new InvalidBoardRequest("Remaking a card needs feedback.");
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await store.readRemakeCardTitle(boardId, cardId);
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        const remakeKey = `${boardId}\0${cardId}`;
        if (startingRemakes.has(remakeKey) || runs.hasActiveTargetedRunForCard(boardId, cardId)) {
          throw new TargetedRunAlreadyGoing(`A targeted run for card "${cardId}" is already running on board "${boardId}".`);
        }
        startingRemakes.add(remakeKey);
        try {
          const { lineNumber, title } = await store.recordRemakeCard(boardId, cardId, trimmedFeedback, acrossBoard);
          if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
          if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
          await runs.startTargetedRun(
            boardId,
            await store.boardFolder(boardId),
            {
              kind: "remake-card",
              targetCardId: cardId,
              label: title ?? cardId,
              feedback: trimmedFeedback,
              logLineNumber: lineNumber,
            },
            { expectedStopGeneration: stopGen },
          );
        } finally {
          startingRemakes.delete(remakeKey);
        }
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201);
      });
    }
    // The button of an enlarged extracted card, or of a computed card that recreates a figure: the source at
    // the page its card record names.
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "source-page") {
      const { filePath, page } = await store.readSourcePage(boardId, cardId, parseCardVersion(await readOptionalJsonBody(request)));
      await options.openSourcePage(filePath, page);
      response.writeHead(204, API_HEADERS);
      response.end();
      return;
    }
    // Opens the validated http/https link of a paper suggestion card in the user's default browser.
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "link") {
      const link = await store.readSuggestionLink(boardId, cardId, parseCardVersion(await readOptionalJsonBody(request)));
      await options.openExternalLink(link);
      response.writeHead(204, API_HEADERS);
      response.end();
      return;
    }
    // "Add as source" on a paper or web resource suggestion card: downloads an open-access PDF or saves a
    // clean Markdown web snapshot into sources/ and requests a run, or reports that the window must ask for a file.
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "add-source") {
      const stopGen = runs.readStopGeneration(boardId);
      const { allowWebSnapshot, cardVersion } = parseAddSuggestedPaperRequest(await readOptionalJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const clientDisconnected = new AbortController();
        const onResponseClose = () => {
          if (!response.writableEnded) clientDisconnected.abort();
        };
        response.on("close", onResponseClose);
        if (response.destroyed || response.closed) clientDisconnected.abort();
        let downloaded;
        try {
          const link = await store.readSuggestionLink(boardId, cardId, cardVersion);
          if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
          if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
          if (clientDisconnected.signal.aborted) return;
          const signal = AbortSignal.any([closingController.signal, clientDisconnected.signal, deleteSignal]);
          downloaded = await downloadSuggestedPaper(link, cardId, signal, options.paperDownload ?? DEFAULT_PAPER_DOWNLOAD, {
            allowWebSnapshot,
          });
        } finally {
          response.off("close", onResponseClose);
        }
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        if (clientDisconnected.signal.aborted) return;
        if (!downloaded.ok) {
          const result: AddSuggestedPaperResponse = {
            status: "needs-file",
            reason: downloaded.reason,
            ...(downloaded.canSaveWebSnapshot ? { canSaveWebSnapshot: true } : {}),
          };
          return sendJson(response, result);
        }
        const sourceName = await store.addDownloadedSource(boardId, downloaded.fileName, downloaded.bytes);
        await store.recordSuggestionSources(boardId, cardId, [sourceName]);
        // A paper downloaded after Stop all stays a source, and no run starts for it.
        await runs.requestRun(boardId, await store.boardFolder(boardId), stopGen);
        const result: AddSuggestedPaperResponse = {
          status: "added",
          sourceName,
          sourceKind: downloaded.sourceKind,
          board: await readBoard(boardId),
        };
        return sendJson(response, result, 201);
      });
    }
    // Dismiss the last finished/failed background export notice on this board.
    if (parts.length === 5 && item === "export-pinned" && cardId === "last" && method === "DELETE") {
      await store.boardFolder(boardId);
      runs.dismissLastExport(boardId);
      return sendJson(response, await readBoard(boardId));
    }
    // Export all pinned cards into a self-contained reproducible repository and scientific report.
    if (parts.length === 4 && item === "export-pinned" && method === "POST") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      const exportRequest = parseExportPinnedRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const boardFolder = await store.boardFolder(boardId);
        const boardReport = await readBoard(boardId);
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        if (exportRequest.async === true) {
          checkSomePinnedCardIsShown(boardReport);
          await validateExportDestinationFolder(exportRequest.destinationFolder, [
            boardFolder,
            options.boardsFolder,
            options.uvSetup.dataFolder,
          ]);
          if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
          if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
          const synthesize = exportRequest.synthesizeReport === true;
          if (synthesize && runs.hasActiveExportSynthesis(boardId)) {
            throw new RunAlreadyGoing("An export narrative synthesis is already running for this board.");
          }
          const rawTitle = (exportRequest.title ?? boardReport.name).replace(/\s+/g, " ").trim() || boardReport.name;
          const jobLabel = `Export: ${rawTitle.length > 36 ? `${rawTitle.slice(0, 35).trimEnd()}…` : rawTitle}`;
          if (runs.readStopGeneration(boardId) !== stopGen) throw new RequestError(409, `Processes on board "${boardId}" were stopped while starting this export.`);
          const jobId = runs.startBackgroundExport(
            boardId,
            jobLabel,
            (jobSignal, reportProgress) => {
              const combinedSignal = AbortSignal.any([closingController.signal, jobSignal]);
              return exportPinnedCards({
                boardId,
                boardFolder,
                boardsFolder: options.boardsFolder,
                boardReport,
                appDataFolder: options.uvSetup.dataFolder,
                request: exportRequest,
                signal: combinedSignal,
                ...(options.gitLookup === undefined ? {} : { gitLookup: options.gitLookup }),
                synthesizeNarrative: (instruction, pinnedCards, interestProfile, sourcePaths) => {
                  reportProgress("Synthesizing narrative report…");
                  return runs.runExportReportSynthesis(
                    boardId,
                    boardFolder,
                    pinnedCards,
                    interestProfile,
                    sourcePaths,
                    instruction,
                    combinedSignal,
                    reportProgress,
                  );
                },
              });
            },
            (exportFolder) => options.onExportCreated?.(exportFolder),
            synthesize,
          );
          const started: StartExportPinnedResponse = {
            jobId,
            board: await readBoard(boardId),
          };
          return sendJson(response, started, 202);
        }
        const clientDisconnected = new AbortController();
        const onResponseClose = () => {
          if (!response.writableEnded) clientDisconnected.abort();
        };
        response.on("close", onResponseClose);
        if (response.destroyed || response.closed) clientDisconnected.abort();
        try {
          const signal = AbortSignal.any([closingController.signal, clientDisconnected.signal, deleteSignal]);
          let result;
          try {
            result = await exportPinnedCards({
              boardId,
              boardFolder,
              boardsFolder: options.boardsFolder,
              boardReport,
              appDataFolder: options.uvSetup.dataFolder,
              request: exportRequest,
              signal,
              ...(options.gitLookup === undefined ? {} : { gitLookup: options.gitLookup }),
              synthesizeNarrative: (instruction, pinnedCards, interestProfile, sourcePaths) =>
                runs.runExportReportSynthesis(boardId, boardFolder, pinnedCards, interestProfile, sourcePaths, instruction, signal),
            });
          } catch (error) {
            if (error instanceof ExportAbortedError) {
              if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
              if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
              return;
            }
            throw error;
          }
          if (closingController.signal.aborted || clientDisconnected.signal.aborted || deleteSignal.aborted) {
            await rm(result.exportFolder, { recursive: true, force: true }).catch(() => {});
            if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
            if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
            return;
          }
          options.onExportCreated?.(result.exportFolder);
          return sendJson(response, result, 201);
        } finally {
          response.off("close", onResponseClose);
        }
      });
    }
    // Sources dropped on the board or chosen with "+": 2+ sources run parallel per-source ingestion followed by synthesis;
    // 1 source uses the single board-run path (or queues one waiting run if a board run is already going).
    if (parts.length === 4 && item === "sources" && method === "POST") {
      const stopGen = runs.readStopGeneration(boardId);
      const { sourcePaths, suggestionCardId } = parseAddSourcesRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        if (suggestionCardId !== undefined) {
          await store.readSuggestionLink(boardId, suggestionCardId, undefined);
          if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        }
        const addedSources = await store.addSources(boardId, sourcePaths);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        if (suggestionCardId !== undefined) {
          await store.recordSuggestionSources(boardId, suggestionCardId, addedSources);
          if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        }
        const boardFolder = await store.boardFolder(boardId);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        if (addedSources.length >= 2) {
          await runs.startSourceIngestionBatch(boardId, boardFolder, addedSources, stopGen);
        } else {
          await runs.requestRun(boardId, boardFolder, stopGen);
        }
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201, {
          [ADDED_SOURCES_HEADER]: serializeAsciiJsonHeader(addedSources),
        });
      });
    }
    // Remove a confined source file from sources/ (e.g. "Remove source" on a paper suggestion card).
    if (parts.length === 5 && item === "sources" && cardId !== undefined && method === "DELETE") {
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await store.boardFolder(boardId);
        await runs.stopSourceIngestForSource(boardId, cardId);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        await store.removeSource(boardId, cardId);
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId));
      });
    }
    // The run going on a board: POST starts one ("Update board"), DELETE (or POST /run/stop) stops it ("Stop").
    if (parts.length === 4 && item === "run" && method === "POST") {
      const stopGen = runs.readStopGeneration(boardId);
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const boardFolder = await store.boardFolder(boardId);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        await runs.startRun(boardId, boardFolder, stopGen);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201);
      });
    }
    if (
      (parts.length === 4 && item === "run" && method === "DELETE") ||
      (parts.length === 5 && item === "run" && cardId === "stop" && method === "POST")
    ) {
      await store.boardFolder(boardId);
      await runs.stopRun(boardId);
      return sendJson(response, await readBoard(boardId));
    }
    // Stop one active targeted subagent run or background export job by id.
    if (parts.length === 6 && item === "runs" && cardId !== undefined && cardItem === "stop" && method === "POST") {
      await store.boardFolder(boardId);
      const stopped = (await runs.stopTargetedRun(boardId, cardId)) || (await runs.stopExportJob(boardId, cardId));
      if (!stopped) throw new RequestError(404, `No active targeted run "${cardId}" on board "${boardId}".`);
      return sendJson(response, await readBoard(boardId));
    }
    // Stop all active processes on the board (general run, targeted runs, spec runs and exports).
    if (parts.length === 5 && item === "processes" && cardId === "stop-all" && method === "POST") {
      await store.boardFolder(boardId);
      await runs.stopAllBoardRuns(boardId);
      return sendJson(response, await readBoard(boardId));
    }
    // A prompt, for the whole board or from an enlarged card, runs immediately in parallel as its own process.
    if (parts.length === 4 && item === "prompts" && method === "POST") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      const prompt = parsePromptRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        const { lineNumber } = await store.recordPrompt(boardId, prompt.text, prompt.cardId);
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        const trimmedPrompt = prompt.text.trim();
        const label = buildPromptProcessLabel(trimmedPrompt);
        await runs.startTargetedRun(
          boardId,
          await store.boardFolder(boardId),
          {
            kind: "prompt",
            label,
            promptText: trimmedPrompt,
            ...(prompt.cardId === undefined ? {} : { targetCardId: prompt.cardId }),
            logLineNumber: lineNumber,
          },
          { expectedStopGeneration: stopGen },
        );
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201);
      });
    }
    // Parallel targeted web search for external papers and online resources.
    if (parts.length === 4 && item === "web-search" && method === "POST") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      const { query } = parseWebSearchRequest(await readOptionalJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        const { lineNumber, query: trimmedQuery } = await store.recordWebSearch(boardId, query);
        if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        const label =
          trimmedQuery === undefined
            ? "Find related papers & resources"
            : `Web search: ${trimmedQuery.length > MAX_WEB_SEARCH_LABEL_CHARS ? `${trimmedQuery.slice(0, MAX_WEB_SEARCH_LABEL_CHARS - 1)}…` : trimmedQuery}`;
        await runs.startTargetedRun(
          boardId,
          await store.boardFolder(boardId),
          {
            kind: "web-search",
            label,
            ...(trimmedQuery === undefined ? {} : { query: trimmedQuery }),
            logLineNumber: lineNumber,
          },
          { expectedStopGeneration: stopGen },
        );
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201);
      });
    }
    // The picker: the choice counts from the next run that starts, also when a run is going.
    if (parts.length === 4 && item === "agent-program-choice" && method === "PUT") {
      const choice = parseAgentProgramChoice(await readJsonBody(request), options.agentPrograms);
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const boardFolder = await store.boardFolder(boardId);
        const previousChoice = await readAgentProgramChoice(boardFolder, store.defaultAgentProgramChoice, store.appDataFolder);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        await store.writeAgentProgramChoice(boardId, choice);
        if (
          previousChoice.agentProgram !== choice.agentProgram ||
          previousChoice.model !== choice.model ||
          previousChoice.effort !== choice.effort
        ) {
          await runs.closeBoardSessionsIfIdle(boardId, boardFolder);
        }
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        // Sent before the settings file is written, so that the board's change is reported also when that write fails.
        runs.events.emit(BOARD_CHANGED, boardId);
        await settings.writeLastAgentProgramChoice(choice);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId));
      });
    }
    // A spec in the Jobs queue: PUT saves the user's edit, POST .../dismiss takes it out of the queue, POST .../run starts it.
    if (parts.length === 5 && item === "jobs" && cardId !== undefined && method === "PUT") {
      const { text } = parseWriteSpecRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await jobs.writeSpecText(boardId, cardId, text);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId));
      });
    }
    if (parts.length === 6 && item === "jobs" && cardId !== undefined && cardItem === "dismiss" && method === "POST") {
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await jobs.dismissSpec(boardId, cardId);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId));
      });
    }
    // Run starts one agent run that carries out the spec; its earlier runs and their outputs stay.
    if (parts.length === 6 && item === "jobs" && cardId !== undefined && cardItem === "run" && method === "POST") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        const boardFolder = await store.boardFolder(boardId);
        const runId = runs.allocateTargetedRunId(boardId);
        const started = await jobs.startSpecRun(boardId, cardId, runId);
        const startedAt = new Date().toISOString();
        try {
          await runs.startTargetedRun(
            boardId,
            boardFolder,
            {
              kind: "spec",
              specId: cardId,
              label: started.title,
              runFolder: started.runFolder,
              estimateOutOfDate: started.estimateOutOfDate,
              overtimeAfterMs: started.overtimeAfterMs,
              recordEnd: (ending) => jobs.finishSpecRun(boardId, cardId, started, ending),
            },
            { runId, expectedStopGeneration: stopGen },
          );
        } catch (error) {
          const stoppedByGeneration =
            error instanceof TargetedRunAlreadyGoing && stopGen !== runs.readStopGeneration(boardId);
          // A run refused before it was launched never records its end; one launched has recorded it, and this does nothing.
          await jobs.finishSpecRun(boardId, cardId, started, {
            runId,
            startedAt,
            outcome: stoppedByGeneration ? "stopped" : "failed",
            agentProgram: null,
            model: null,
            cardIds: [],
          });
          runs.events.emit(BOARD_CHANGED, boardId);
          throw error;
        }
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201);
      });
    }
    // Keep going: the run of the spec that went on 3 times as long as its estimate goes on as long again.
    if (parts.length === 6 && item === "jobs" && cardId !== undefined && cardItem === "keep-going" && method === "POST") {
      await store.boardFolder(boardId);
      if (!runs.keepSpecRunGoing(boardId, cardId)) throw new RequestError(404, `No run of the analysis plan "${cardId}" is waiting for an answer.`);
      return sendJson(response, await readBoard(boardId));
    }
    // A run may read the interest profile or the findings note at its start and rewrite it at its end, which would lose an edit saved in between.
    if (parts.length === 4 && (item === "interest-profile" || item === "findings") && method === "PUT") {
      const edit = parseMemoryFileRequest(await readJsonBody(request));
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await runs.saveMemoryFile(boardId, item, edit);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        runs.events.emit(BOARD_CHANGED, boardId);
        return sendJson(response, await readBoard(boardId));
      });
    }
    // Keep in the board memory drawer: the user keeps the stated line that a run proposed to change.
    if (parts.length === 6 && item === "stated-line-proposals" && cardId !== undefined && cardItem === "keep" && method === "POST") {
      await store.keepStatedLineProposal(boardId, cardId);
      runs.events.emit(BOARD_CHANGED, boardId);
      return sendJson(response, await readBoard(boardId));
    }
    // "Rebuild from cards" in the findings tab: a run that only rebuilds the findings note from the cards.
    if (parts.length === 5 && item === "findings" && cardId === "rebuild" && method === "POST") {
      if (closingController.signal.aborted) throw new RequestError(503, "The server is closing.");
      const stopGen = runs.readStopGeneration(boardId);
      return await trackBoardOperation(boardId, async (deleteSignal) => {
        await runs.startFindingsRebuild(boardId, await store.boardFolder(boardId), stopGen);
        if (deleteSignal.aborted) throw new RequestError(409, `Board "${boardId}" is being deleted.`);
        return sendJson(response, await readBoard(boardId), 201);
      });
    }
    // Dismissing what changed since the last visit makes now the time of the last visit.
    if (method === "POST" && parts.length === 4 && item === "last-visit") {
      await trackBoardOperation(boardId, () => store.recordLastVisit(boardId));
      response.writeHead(204, API_HEADERS);
      response.end();
      return;
    }
    if (method !== "GET") throw new RequestError(404, "Not found.");
    if (parts.length === 3) return sendJson(response, await readBoard(boardId));
    if (parts.length === 4 && item === "since-last-visit") return sendJson(response, await trackBoardRead(boardId, () => readSinceLastVisit(boardId)));
    if (parts.length === 4 && item === "events") return sendBoardEvents(request, response, boardId);
    if (parts.length === 5 && (item === "interest-profile" || item === "findings") && cardId === "versions") {
      const report: MemoryVersionsReport = { versions: await store.listMemoryVersions(boardId, item) };
      return sendJson(response, report);
    }
    if (parts.length === 5 && item === "jobs" && cardId !== undefined) {
      const report: SpecTextReport = { text: await trackBoardRead(boardId, () => jobs.readSpecText(boardId, cardId)) };
      return sendJson(response, report);
    }
    if (parts.length === 5 && item === "cards" && cardId !== undefined) {
      const { html: cardHtml, record } = await store.readCardPage(boardId, cardId, url.searchParams.get("version") ?? undefined);
      const isComputed = record.kind === "computed";
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": CARD_CONTENT_SECURITY_POLICY,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      response.end(addCardBridge(isComputed ? addFigureScript(cardHtml) : cardHtml, cardFontStyle));
      return;
    }
    if (parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "record") {
      const record = await store.readCardRecord(boardId, cardId, url.searchParams.get("version") ?? undefined);
      const askedPrompt = await store.readAskedPromptForCard(boardId, cardId);
      const report: CardRecordReport = {
        lineOfOrigin: writeLineOfOrigin(record),
        ...(askedPrompt === undefined ? {} : { askedPrompt }),
        record,
      };
      return sendJson(response, report);
    }
    throw new RequestError(404, "Not found.");
  }

  /** Streams the board as server-sent events: once at once, then each time it changes. */
  async function sendBoardEvents(request: IncomingMessage, response: ServerResponse, boardId: string): Promise<void> {
    let isClosed = false;
    let trackedBoardFolder: string | undefined;
    const onBoardChanged = (changedBoardId: string) => {
      if (changedBoardId === boardId) sendBoard();
    };
    request.on("close", () => {
      isClosed = true;
      runs.events.off(BOARD_CHANGED, onBoardChanged);
      if (trackedBoardFolder !== undefined) {
        const remaining = (boardEventListeners.get(boardId) ?? 1) - 1;
        if (remaining <= 0) {
          boardEventListeners.delete(boardId);
          // Leaving the board (Back, switching boards, or closing the window) retires idle hot spares without interrupting
          // active runs, and ends the user's visit.
          if (!closingController.signal.aborted) {
            void runs.retireBoardSpares(trackedBoardFolder);
            void recordLeaving(boardId);
          }
        } else {
          boardEventListeners.set(boardId, remaining);
        }
      }
    });
    const boardFolder = await store.boardFolder(boardId);
    if (isClosed) return;
    trackedBoardFolder = boardFolder;
    boardEventListeners.set(boardId, (boardEventListeners.get(boardId) ?? 0) + 1);
    response.writeHead(200, { ...API_HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    let sending = Promise.resolve();
    let isSendWaiting = false;
    const sendBoard = () => {
      // A change that comes while a send waits to start is in what that send reads.
      if (isSendWaiting || isClosed || closingController.signal.aborted || deletingBoards.has(boardId)) return;
      isSendWaiting = true;
      const pending = sending
        .then(async () => {
          isSendWaiting = false;
          if (isClosed || closingController.signal.aborted || deletingBoards.has(boardId)) return;
          const report = await readBoard(boardId);
          if (isClosed || closingController.signal.aborted || deletingBoards.has(boardId)) return;
          response.write(`data: ${JSON.stringify(report)}\n\n`);
        })
        .catch((error: unknown) => {
          isClosed = true;
          runs.events.off(BOARD_CHANGED, onBoardChanged);
          if (closingController.signal.aborted) {
            response.destroy();
            return;
          }
          if (!(error instanceof BoardNotFound)) console.error(`Reading board "${boardId}" failed:`, error);
          // The window says why it could not read the board; the browser then opens the stream again.
          response.end(`event: read-failed\ndata: ${JSON.stringify({ error: clientErrorMessage(error, errorStatus(error)) })}\n\n`);
        })
        .finally(() => {
          inFlightSseReads.delete(pending);
        });
      inFlightSseReads.add(pending);
      sending = pending;
    };
    runs.events.on(BOARD_CHANGED, onBoardChanged);
    sendBoard();
  }

  /** Streams install or sign-in updates as SSE; cancels the operation if the client disconnects mid-flow. */
  function sendSetupEvents(request: IncomingMessage, response: ServerResponse, agentProgramName: string, operationId: string): void {
    const initial = setup.attachStream(agentProgramName, operationId);
    response.writeHead(200, { ...API_HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    response.write(`data: ${JSON.stringify(initial)}\n\n`);
    if (isTerminalSetupPhase(initial.phase)) {
      setup.detachStream(agentProgramName, operationId);
      response.end();
      return;
    }
    let isClosed = false;
    let isTerminal = false;
    const onSetupChanged = (report: AgentProgramSetupReport) => {
      if (isClosed || report.operationId !== operationId) return;
      response.write(`data: ${JSON.stringify(report)}\n\n`);
      if (isTerminalSetupPhase(report.phase)) {
        isTerminal = true;
        cleanup();
        response.end();
      }
    };
    const cleanup = () => {
      if (isClosed) return;
      isClosed = true;
      setup.events.off(SETUP_CHANGED, onSetupChanged);
    };
    request.on("close", () => {
      cleanup();
      if (!isTerminal) setup.detachStream(agentProgramName, operationId);
    });
    setup.events.on(SETUP_CHANGED, onSetupChanged);
  }

  /** Streams revision-stamped agent program snapshots on connect (when warm and fingerprint-valid) and on background updates. */
  async function sendAgentProgramEvents(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let isClosed = false;
    let headersSent = false;
    let buffered: AgentProgramSnapshot | undefined;
    const writeSnapshot = (snapshot: AgentProgramSnapshot) => {
      if (isClosed) return;
      if (!headersSent) {
        buffered = snapshot;
        return;
      }
      response.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    };
    const onChanged = (snapshot: AgentProgramSnapshot) => writeSnapshot(snapshot);
    request.on("close", () => {
      isClosed = true;
      statusCache.events.off(AGENT_PROGRAMS_CHANGED, onChanged);
    });
    statusCache.events.on(AGENT_PROGRAMS_CHANGED, onChanged);
    const current = await statusCache.readWarmSnapshot();
    if (isClosed) return;
    response.writeHead(200, { ...API_HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    headersSent = true;
    const initial =
      buffered !== undefined && (current === undefined || buffered.revision >= current.revision) ? buffered : current;
    if (initial !== undefined) {
      response.write(`data: ${JSON.stringify(initial)}\n\n`);
    } else {
      response.write(": connected\n\n");
    }
  }

  server.on("request", (request, response) => {
    route(request, response).catch((error: unknown) => {
      const status = errorStatus(error);
      if (status === 500) console.error(`${request.method} ${request.url} failed:`, error);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const retryAfter = error instanceof NotReadyYet ? { "Retry-After": String(NotReadyYet.RETRY_AFTER_SECONDS) } : undefined;
      sendJson(response, { error: clientErrorMessage(error, status) }, status, retryAfter);
    });
  });

  let closing: Promise<void> | undefined;
  return {
    url: `${appOrigin}/`,
    launchUrl: `${appOrigin}/?token=${apiToken}`,
    token: apiToken,
    authHeaders: { [API_TOKEN_HEADER]: apiToken },
    // A second close, as from a signal during the first, waits for the first.
    close: () => {
      closing ??= (async () => {
        // Closing the app leaves the boards that are open.
        await Promise.all([...boardEventListeners.keys()].map(recordLeaving));
        closingController.abort();
        statusCache.close();
        limitsCache.close();
        releaseChecker.close();
        await Promise.all([runs.stopRuns(), setup.cancelAll(), v2Router.close()]);
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
        await Promise.allSettled([...inFlightSseReads, ...lastVisitWrites]);
        await releaseFilesystemWorker();
      })();
      return closing;
    },
  };
}

function decodePathPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch (error) {
    if (error instanceof URIError) throw new RequestError(400, "The address is not valid.");
    throw error;
  }
}

async function readRawBody(request: IncomingMessage, maxBytes: number, tooLargeMessage: string): Promise<string> {
  const declaredLength = Number(request.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    request.resume();
    throw new RequestError(413, tooLargeMessage);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      chunks.length = 0;
      request.resume();
      throw new RequestError(413, tooLargeMessage);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
  tooLargeMessage = `The request body is too large (maximum size is ${Math.round(maxBytes / (1024 * 1024))} MiB).`,
): Promise<unknown> {
  const raw = await readRawBody(request, maxBytes, tooLargeMessage);
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError(400, "The request body is not JSON.");
    throw error;
  }
}

function parseCreateUserCardRequest(body: unknown): CreateUserCardRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "A new panel needs a JSON object with a title and a note or image.");
  }
  const request = body as Record<string, unknown>;
  if (typeof request.title !== "string") {
    throw new RequestError(400, "A panel needs a title.");
  }
  if (request.note !== undefined && typeof request.note !== "string") {
    throw new RequestError(400, "A panel note must be text.");
  }
  if (request.width !== undefined && !CARD_WIDTHS.includes(request.width as CardWidth)) {
    throw new RequestError(400, "Card width must be 1, 2, 3, or 4.");
  }
  let image: CreateUserCardImage | undefined;
  if (request.image !== undefined) {
    if (typeof request.image !== "object" || request.image === null || Array.isArray(request.image)) {
      throw new RequestError(400, "The uploaded image must be an object with name, mimeType, and dataBase64.");
    }
    const rawImage = request.image as Record<string, unknown>;
    if (
      typeof rawImage.name !== "string" ||
      typeof rawImage.mimeType !== "string" ||
      typeof rawImage.dataBase64 !== "string"
    ) {
      throw new RequestError(400, "The uploaded image needs name, mimeType, and dataBase64.");
    }
    image = { name: rawImage.name, mimeType: rawImage.mimeType, dataBase64: rawImage.dataBase64 };
  }
  return {
    title: request.title,
    ...(request.note === undefined ? {} : { note: request.note }),
    ...(request.width === undefined ? {} : { width: request.width as CardWidth }),
    ...(image === undefined ? {} : { image }),
  };
}

async function readOptionalJsonBody(request: IncomingMessage, maxBytes = DEFAULT_MAX_JSON_BODY_BYTES): Promise<unknown> {
  const raw = await readRawBody(
    request,
    maxBytes,
    `The request body is too large (maximum size is ${Math.round(maxBytes / (1024 * 1024))} MiB).`,
  );
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError(400, "The request body is not JSON.");
    throw error;
  }
}

function parseCreateBoardRequest(body: unknown, agentPrograms: AgentProgram[]): CreateBoardRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "A new board needs a name, source paths and an interest line.");
  }
  const request = body as Partial<CreateBoardRequest>;
  const isValid =
    typeof request.name === "string" &&
    typeof request.interestLine === "string" &&
    Array.isArray(request.sourcePaths) &&
    request.sourcePaths.every((sourcePath) => typeof sourcePath === "string");
  if (!isValid) throw new RequestError(400, "A new board needs a name, source paths and an interest line.");
  const agentProgramChoice =
    request.agentProgramChoice === undefined ? undefined : parseAgentProgramChoice(request.agentProgramChoice, agentPrograms);
  return {
    name: request.name!,
    sourcePaths: request.sourcePaths!,
    interestLine: request.interestLine!,
    ...(agentProgramChoice === undefined ? {} : { agentProgramChoice }),
  };
}

function parseAddSourcesRequest(body: unknown): AddSourcesRequest {
  const request = body as Partial<AddSourcesRequest> | null;
  const sourcePaths = request?.sourcePaths;
  if (!Array.isArray(sourcePaths) || !sourcePaths.every((sourcePath) => typeof sourcePath === "string")) {
    throw new RequestError(400, "Adding sources needs a list of source paths.");
  }
  const suggestionCardId = request?.suggestionCardId;
  if (suggestionCardId !== undefined && typeof suggestionCardId !== "string") {
    throw new RequestError(400, "suggestionCardId must be text.");
  }
  return suggestionCardId === undefined ? { sourcePaths } : { sourcePaths, suggestionCardId };
}

function parseCardActionRequest(body: unknown): CardActionRequest {
  const action = (body as Partial<CardActionRequest> | null)?.action;
  if (!CARD_ACTIONS.includes(action as CardAction)) throw new RequestError(400, `A card action is one of: ${CARD_ACTIONS.join(", ")}.`);
  return { action: action as CardAction };
}

function parseOptionalReasonRequest(body: unknown): ThumbsDownRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "The request body must be a JSON object.");
  }
  const reason = (body as Partial<ThumbsDownRequest>).reason;
  if (reason !== undefined && typeof reason !== "string") {
    throw new RequestError(400, "The reason must be text.");
  }
  return { ...(reason === undefined ? {} : { reason }), acrossBoard: parseAcrossBoard(body) };
}

function parseAcrossBoard(body: object): boolean {
  const acrossBoard = (body as AcrossBoardRequest).acrossBoard;
  if (acrossBoard !== undefined && typeof acrossBoard !== "boolean") throw new RequestError(400, '"acrossBoard" must be true or false.');
  return acrossBoard === true;
}

function parseAnswerQuestionRequest(body: unknown): AnswerQuestionRequest {
  const answer = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Partial<AnswerQuestionRequest>).answer : undefined;
  if (typeof answer !== "string") throw new RequestError(400, "An answer needs text.");
  const cardVersion = parseCardVersion(body);
  return cardVersion === undefined ? { answer } : { answer, cardVersion };
}

/** The version of the card the user saw, which a request about the card may name. */
function parseEarlierAnswerChoiceRequest(body: unknown): EarlierAnswerChoiceRequest {
  const choice = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Partial<EarlierAnswerChoiceRequest>).choice : undefined;
  if (choice !== "redo" && choice !== "keep") throw new RequestError(400, 'The choice about the cards made with the earlier answer is "redo" or "keep".');
  return { choice };
}

function parseCardVersion(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RequestError(400, "The request body must be a JSON object.");
  const cardVersion = (body as CardVersionRequest).cardVersion;
  if (cardVersion !== undefined && typeof cardVersion !== "string") throw new RequestError(400, '"cardVersion" must be text.');
  return cardVersion;
}

function parseRemakeCardRequest(body: unknown): RemakeCardRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "Remaking a card needs feedback.");
  }
  const feedback = (body as Partial<RemakeCardRequest>).feedback;
  if (typeof feedback !== "string") throw new RequestError(400, "Remaking a card needs feedback.");
  return { feedback, acrossBoard: parseAcrossBoard(body) };
}

const MAX_WEB_SEARCH_QUERY_CHARS = 500;
const MAX_WEB_SEARCH_LABEL_CHARS = 48;
const MAX_PROMPT_LABEL_CHARS = 48;

function buildPromptProcessLabel(promptText: string): string {
  const oneLine = promptText.replace(/\s+/g, " ").trim();
  if (oneLine.length <= MAX_PROMPT_LABEL_CHARS) return oneLine;
  return `${oneLine.slice(0, MAX_PROMPT_LABEL_CHARS - 1).trimEnd()}…`;
}

function parseWebSearchRequest(body: unknown): WebSearchRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "The request body must be a JSON object.");
  }
  const query = (body as Partial<WebSearchRequest>).query;
  if (query !== undefined && typeof query !== "string") {
    throw new RequestError(400, "The web search query must be text.");
  }
  if (query !== undefined && query.trim().length > MAX_WEB_SEARCH_QUERY_CHARS) {
    throw new RequestError(400, `The web search query must be at most ${MAX_WEB_SEARCH_QUERY_CHARS} characters.`);
  }
  return query === undefined ? {} : { query };
}

function parseAddSuggestedPaperRequest(body: unknown): AddSuggestedPaperRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "The request body must be a JSON object.");
  }
  const allowWebSnapshot = (body as Partial<AddSuggestedPaperRequest>).allowWebSnapshot;
  if (allowWebSnapshot !== undefined && typeof allowWebSnapshot !== "boolean") {
    throw new RequestError(400, "allowWebSnapshot must be a boolean.");
  }
  const cardVersion = parseCardVersion(body);
  return { ...(allowWebSnapshot === undefined ? {} : { allowWebSnapshot }), ...(cardVersion === undefined ? {} : { cardVersion }) };
}

function parsePromptRequest(body: unknown): PromptRequest {
  const request = body as Partial<PromptRequest> | null;
  if (typeof request?.text !== "string") throw new RequestError(400, "A prompt needs text.");
  if (request.cardId !== undefined && typeof request.cardId !== "string") throw new RequestError(400, "The card of a prompt is named by its card id.");
  return { text: request.text, cardId: request.cardId };
}

function parseStartSetupRequest(body: unknown): StartAgentProgramSetupRequest {
  const action = (body as Partial<StartAgentProgramSetupRequest> | null)?.action;
  if (!AGENT_PROGRAM_SETUP_ACTIONS.includes(action as AgentProgramSetupAction)) {
    throw new RequestError(400, `A setup action is one of: ${AGENT_PROGRAM_SETUP_ACTIONS.join(", ")}.`);
  }
  return { action: action as AgentProgramSetupAction };
}

function parseSubmitSetupCodeRequest(body: unknown): SubmitAgentProgramSetupCodeRequest {
  const code = (body as Partial<SubmitAgentProgramSetupCodeRequest> | null)?.code;
  if (typeof code !== "string") throw new RequestError(400, "Paste the sign-in code, then try again.");
  return { code };
}

/** The model and effort level are checked against what the agent program offers when a run starts. */
function parseAgentProgramChoice(body: unknown, agentPrograms: AgentProgram[]): AgentProgramChoice {
  const names = agentPrograms.map((agentProgram) => agentProgram.name);
  if (!isAgentProgramChoice(body) || !names.includes(body.agentProgram)) {
    throw new RequestError(400, `A choice names one of the agent programs ${names.join(", ")}, a model and, when the model offers effort levels, an effort level.`);
  }
  return body;
}

function parseExportPinnedRequest(body: unknown): ExportPinnedRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new RequestError(400, "Exporting pinned cards needs a JSON object with a destinationFolder.");
  }
  const request = body as Record<string, unknown>;
  if (typeof request.destinationFolder !== "string" || request.destinationFolder.trim() === "") {
    throw new RequestError(400, "Choose a destination folder for the export.");
  }
  if (request.title !== undefined && typeof request.title !== "string") {
    throw new RequestError(400, "The report title must be text.");
  }
  if (request.notes !== undefined && typeof request.notes !== "string") {
    throw new RequestError(400, "Research notes must be text.");
  }
  if (request.initGit !== undefined && typeof request.initGit !== "boolean") {
    throw new RequestError(400, "initGit must be true or false.");
  }
  if (request.synthesizeReport !== undefined && typeof request.synthesizeReport !== "boolean") {
    throw new RequestError(400, "synthesizeReport must be true or false.");
  }
  if (request.async !== undefined && typeof request.async !== "boolean") {
    throw new RequestError(400, "async must be true or false.");
  }
  return {
    destinationFolder: request.destinationFolder,
    ...(request.title === undefined ? {} : { title: request.title }),
    ...(request.notes === undefined ? {} : { notes: request.notes }),
    ...(request.initGit === undefined ? {} : { initGit: request.initGit }),
    ...(request.synthesizeReport === undefined ? {} : { synthesizeReport: request.synthesizeReport }),
    ...(request.async === undefined ? {} : { async: request.async }),
  };
}

function parseWriteSpecRequest(body: unknown): WriteSpecRequest {
  const text = (body as Partial<WriteSpecRequest> | null)?.text;
  if (typeof text !== "string") throw new RequestError(400, "An analysis plan needs text.");
  return { text };
}

function parseMemoryFileRequest(body: unknown): MemoryFileRequest {
  const { text, goBackTo, acceptProposal, version } = (body ?? {}) as { text?: unknown; goBackTo?: unknown; acceptProposal?: unknown; version?: unknown };
  if (typeof text === "string") return { text };
  if (Number.isInteger(goBackTo)) return { goBackTo: goBackTo as number };
  if (typeof acceptProposal === "string" && Number.isInteger(version)) return { acceptProposal, version: version as number };
  throw new RequestError(400, "The edit needs text, the number of a version to go back to, or a proposal to accept with the number of the version it applies to.");
}

function errorStatus(error: unknown): number {
  if (error instanceof RequestError) return error.status;
  if (
    error instanceof InvalidBoardRequest ||
    error instanceof InvalidUserCardRequest ||
    error instanceof InvalidExportRequest ||
    error instanceof InvalidSettings ||
    error instanceof SetupBadRequest
  ) {
    return 400;
  }
  if (error instanceof BoardNotFound || error instanceof SetupNotFound) return 404;
  if (error instanceof FilesystemWorkerUnavailable) return 503;
  if (
    error instanceof RunAlreadyGoing ||
    error instanceof TargetedRunAlreadyGoing ||
    error instanceof BoardBeingDeleted ||
    error instanceof BoardRecordsConflict ||
    error instanceof CardChanged ||
    error instanceof SpecIsRunning ||
    error instanceof SetupConflict
  ) {
    return 409;
  }
  return 500;
}

function clientErrorMessage(error: unknown, status: number): string {
  if (status !== 500 || error instanceof RequestError) {
    return error instanceof Error ? error.message : String(error);
  }
  return "The server could not complete the request.";
}

function serializeAsciiJsonHeader(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function sendJson(response: ServerResponse, body: unknown, status = 200, extraHeaders?: Record<string, string>): void {
  response.writeHead(status, { ...API_HEADERS, ...extraHeaders, "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
