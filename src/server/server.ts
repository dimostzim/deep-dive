// The built-in local server: serves the window, settings, provider status/setup/limits,
// update checks, and Deep Dive v2 project routes.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { AgentProgram } from "../agent-programs/agent-program.ts";
import {
  AGENT_PROGRAM_SETUP_ACTIONS,
  type AgentProgramSetupAction,
  type AgentProgramSetupReport,
  type StartAgentProgramSetupRequest,
  type SubmitAgentProgramSetupCodeRequest,
} from "../shared/api.ts";
import { ensureV2PythonEnv } from "../v2/python-env.ts";
import { createV2ServerRouter } from "../v2/server-routes.ts";
import type { CheckEnvironmentSpec } from "../v2/types.ts";
import { InvalidExportRequest } from "./export-destination.ts";
import { ProviderLimitsCache, type ProviderLimitsCacheOptions } from "./limits-cache.ts";
import { installedPdfToolsFolder } from "./pdf-tools.ts";
import { findSystemCommand } from "./platform.ts";
import {
  AGENT_PROGRAMS_CHANGED,
  AGENT_PROGRAMS_REVISION_HEADER,
  ProviderStatusCache,
  type AgentProgramSnapshot,
} from "./provider-status-cache.ts";
import { BoardPythonManager, findUv, nameUvCopyFolder, type UvSetup } from "./python-environment.ts";
import { DisabledReleaseChecker, type ReleaseCheckerLike } from "./release-checker.ts";
import { InvalidSettings, SettingsStore } from "./settings-store.ts";
import { isTerminalSetupPhase, SETUP_CHANGED, SetupBadRequest, SetupConflict, SetupController, SetupNotFound } from "./setup-controller.ts";

export interface ServerOptions {
  boardsFolder: string;
  settingsFile: string;
  /** Folder holding the built window: index.html, app.js and app.css. */
  rendererFolder: string;
  /** The agent programs a project can choose from, in the order the picker lists them; the first one is the default. */
  agentPrograms: AgentProgram[];
  /** Shows the user a source file at a page, outside the window. */
  openSourcePage(filePath: string, page: number): Promise<void>;
  /** Opens an http or https link in the user's default browser. */
  openExternalLink(url: string): Promise<void>;
  /** Opens a validated sign-in link in the user's default browser; must never log any part of the link. */
  openSignInLink(url: string): Promise<void>;
  /** Grace period for a picker setup operation to attach its SSE stream before being cancelled. */
  setupAttachGraceMs?: number;
  /** Called with the canonical path of each export folder created by a v2 project export. */
  onExportCreated?(exportFolder: string): void;
  /** Whether authenticated `GET /` responses embed the API token in `<meta>` for standalone browsers (false in Electron, where preload supplies it). Defaults to true. */
  embedTokenInHtml?: boolean;
  /** Optional GitHub Release update checker (provided by the Electron main process; disabled by default in tests). */
  releaseChecker?: ReleaseCheckerLike;
  /** Optional cache/timeout tuning for live provider usage limits queries. */
  limitsCacheOptions?: ProviderLimitsCacheOptions;
  /** Where uv is found or put, and the data folder that holds the package cache folder, shared by all projects. */
  uvSetup: UvSetup;
}

export const API_TOKEN_HEADER = "X-Deep-Dive-Token";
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

  const settings = new SettingsStore(options.settingsFile);
  const python = new BoardPythonManager(options.uvSetup);
  const setup = new SetupController(options.agentPrograms, options.openSignInLink, options.setupAttachGraceMs);
  const statusCache = new ProviderStatusCache(options.agentPrograms, path.join(options.uvSetup.dataFolder, "provider-status-cache.json"));
  const limitsCache = new ProviderLimitsCache(options.agentPrograms, options.limitsCacheOptions);
  const closingController = new AbortController();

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

  setup.events.on(SETUP_CHANGED, (report: AgentProgramSetupReport) => {
    if (isTerminalSetupPhase(report.phase)) statusCache.invalidate(report.agentProgram);
  });

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const appOrigin = `http://${host}`;

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", appOrigin);
    } catch {
      throw new RequestError(400, "The address is not valid.");
    }
    const method = request.method;
    // Only the window may talk to the server: refuses cross-site requests and DNS rebinding.
    const fetchSite = request.headers["sec-fetch-site"];
    const isFirstLoad = fetchSite === "none" && method === "GET" && url.pathname === "/";
    if (request.headers.host !== host) throw new RequestError(403, "Wrong host.");
    if (
      (fetchSite !== undefined && fetchSite !== "same-origin" && !isFirstLoad) ||
      (request.headers.origin !== undefined && request.headers.origin !== appOrigin)
    ) {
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

    // Authenticate every /api request with the per-launch secret. SSE streams and figure loads
    // cannot send custom headers from standard browser APIs, so they accept the HttpOnly SameSite=Strict
    // session cookie as well as the header; every JSON API read and every mutation strictly requires the header.
    const isBrowserStreamOrFrame =
      method === "GET" &&
      (url.pathname === "/api/agent-programs/events" ||
        (parts.length === 6 && parts[1] === "agent-programs" && parts[3] === "setup" && parts[5] === "events") ||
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
    throw new RequestError(404, "Not found.");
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
      sendJson(response, { error: clientErrorMessage(error, status) }, status);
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
        closingController.abort();
        statusCache.close();
        limitsCache.close();
        releaseChecker.close();
        try {
          await Promise.all([setup.cancelAll(), v2Router.close()]);
        } finally {
          await Promise.allSettled(options.agentPrograms.map((p) => p.close?.()));
        }
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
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

function errorStatus(error: unknown): number {
  if (error instanceof RequestError) return error.status;
  if (error instanceof InvalidExportRequest || error instanceof InvalidSettings || error instanceof SetupBadRequest) {
    return 400;
  }
  if (error instanceof SetupNotFound) return 404;
  if (error instanceof SetupConflict) return 409;
  return 500;
}

function clientErrorMessage(error: unknown, status: number): string {
  if (status !== 500 || error instanceof RequestError) {
    return error instanceof Error ? error.message : String(error);
  }
  return "The server could not complete the request.";
}

function sendJson(response: ServerResponse, body: unknown, status = 200, extraHeaders?: Record<string, string>): void {
  response.writeHead(status, { ...API_HEADERS, ...extraHeaders, "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
