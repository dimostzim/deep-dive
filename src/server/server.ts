// The built-in local server. The window sends the user's actions here and reads boards from here;
// the board folders hold all board state.

import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { json } from "node:stream/consumers";
import type { AgentProgram } from "../agent-programs/agent-program.ts";
import { CARD_ACTIONS, type BoardReport, type CardAction, type CardActionRequest, type CreateBoardRequest } from "../shared/api.ts";
import { BoardNotFound, BoardStore, InvalidBoardRequest } from "./board-store.ts";
import { addCardBridge, CARD_CONTENT_SECURITY_POLICY } from "./card-page.ts";
import { BOARD_CHANGED, RunController } from "./run-controller.ts";
import { InvalidSettings, readSettings, writeSettings } from "./settings-store.ts";

export interface ServerOptions {
  boardsFolder: string;
  settingsFile: string;
  /** Folder holding the built window: index.html, app.js and app.css. */
  rendererFolder: string;
  agentProgram: AgentProgram;
}

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

const RENDERER_FILES: Record<string, { file: string; type: string }> = {
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};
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
  const store = new BoardStore(options.boardsFolder);
  const runs = new RunController(options.agentProgram);
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const appOrigin = `http://${host}`;

  const readBoard = (boardId: string): Promise<BoardReport> => store.readBoard(boardId, runs.isRunning(boardId));

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", appOrigin);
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
      const page = await readFile(path.join(options.rendererFolder, "index.html"), "utf8");
      const { theme } = await readSettings(options.settingsFile);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": APP_CONTENT_SECURITY_POLICY });
      response.end(page.replace(THEME_PLACEHOLDER, theme));
      return;
    }
    const rendererFile = RENDERER_FILES[url.pathname];
    if (method === "GET" && rendererFile !== undefined) {
      const body = await readFile(path.join(options.rendererFolder, rendererFile.file));
      response.writeHead(200, { "Content-Type": rendererFile.type, "X-Content-Type-Options": "nosniff" });
      response.end(body);
      return;
    }
    if (parts[0] !== "api") throw new RequestError(404, "Not found.");

    if (url.pathname === "/api/settings" && method === "PUT") {
      await writeSettings(options.settingsFile, await readJsonBody(request));
      return sendJson(response, await readSettings(options.settingsFile));
    }
    if (url.pathname === "/api/boards" && method === "GET") return sendJson(response, await store.listBoards());
    if (url.pathname === "/api/boards" && method === "POST") {
      const boardId = await store.createBoard(parseCreateBoardRequest(await readJsonBody(request)));
      runs.startRun(boardId, await store.boardFolder(boardId));
      return sendJson(response, await readBoard(boardId), 201);
    }

    const [, section, boardId, item, cardId, cardItem] = parts;
    if (section !== "boards" || boardId === undefined) throw new RequestError(404, "Not found.");
    if (method === "POST" && parts.length === 6 && item === "cards" && cardId !== undefined && cardItem === "actions") {
      await store.recordCardAction(boardId, cardId, parseCardActionRequest(await readJsonBody(request)).action);
      runs.events.emit(BOARD_CHANGED, boardId);
      return sendJson(response, await readBoard(boardId));
    }
    if (method !== "GET") throw new RequestError(404, "Not found.");
    if (parts.length === 3) return sendJson(response, await readBoard(boardId));
    if (parts.length === 4 && item === "events") return sendBoardEvents(request, response, boardId);
    if (parts.length === 5 && item === "cards" && cardId !== undefined) {
      const cardHtml = await store.readCardHtml(boardId, cardId);
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": CARD_CONTENT_SECURITY_POLICY,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      response.end(addCardBridge(cardHtml));
      return;
    }
    throw new RequestError(404, "Not found.");
  }

  /** Streams the board as server-sent events: once at once, then each time it changes. */
  async function sendBoardEvents(request: IncomingMessage, response: ServerResponse, boardId: string): Promise<void> {
    await store.boardFolder(boardId);
    response.writeHead(200, { ...API_HEADERS, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    let sending = Promise.resolve();
    const sendBoard = () => {
      sending = sending
        .then(async () => {
          response.write(`data: ${JSON.stringify(await readBoard(boardId))}\n\n`);
        })
        .catch((error: unknown) => {
          console.error(`Reading board "${boardId}" failed:`, error);
          response.destroy();
        });
    };
    const onBoardChanged = (changedBoardId: string) => {
      if (changedBoardId === boardId) sendBoard();
    };
    runs.events.on(BOARD_CHANGED, onBoardChanged);
    request.on("close", () => runs.events.off(BOARD_CHANGED, onBoardChanged));
    sendBoard();
  }

  server.on("request", (request, response) => {
    route(request, response).catch((error: unknown) => {
      const status = errorStatus(error);
      if (status === 500) console.error(`${request.method} ${request.url} failed:`, error);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(response, { error: error instanceof Error ? error.message : String(error) }, status);
    });
  });

  return {
    url: `${appOrigin}/`,
    close: async () => {
      await runs.stopRuns();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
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

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  try {
    return await json(request);
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError(400, "The request body is not JSON.");
    throw error;
  }
}

function parseCreateBoardRequest(body: unknown): CreateBoardRequest {
  const request = body as Partial<CreateBoardRequest> | null;
  const isValid =
    typeof request?.name === "string" &&
    typeof request.interestLine === "string" &&
    Array.isArray(request.sourcePaths) &&
    request.sourcePaths.every((sourcePath) => typeof sourcePath === "string");
  if (!isValid) throw new RequestError(400, "A new board needs a name, source paths and an interest line.");
  return request as CreateBoardRequest;
}

function parseCardActionRequest(body: unknown): CardActionRequest {
  const action = (body as Partial<CardActionRequest> | null)?.action;
  if (!CARD_ACTIONS.includes(action as CardAction)) throw new RequestError(400, `A card action is one of: ${CARD_ACTIONS.join(", ")}.`);
  return { action: action as CardAction };
}

function errorStatus(error: unknown): number {
  if (error instanceof RequestError) return error.status;
  if (error instanceof InvalidBoardRequest || error instanceof InvalidSettings) return 400;
  if (error instanceof BoardNotFound) return 404;
  return 500;
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { ...API_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
