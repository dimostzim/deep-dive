// Calls from the window to the built-in server.

import type { AddSourcesRequest, BoardReport, BoardSummary, CardAction, CreateBoardRequest, Settings } from "../shared/api.ts";

async function requestJson<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(urlPath, init);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body as T;
}

export function boardPath(boardId: string): string {
  return `/api/boards/${encodeURIComponent(boardId)}`;
}

export const writeSettings = (settings: Settings) =>
  requestJson<Settings>("/api/settings", { method: "PUT", body: JSON.stringify(settings) });
export const listBoards = () => requestJson<BoardSummary[]>("/api/boards");
export const createBoard = (request: CreateBoardRequest) =>
  requestJson<BoardReport>("/api/boards", { method: "POST", body: JSON.stringify(request) });
export const addSources = (boardId: string, request: AddSourcesRequest) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/sources`, { method: "POST", body: JSON.stringify(request) });
export const startRun = (boardId: string) => requestJson<BoardReport>(`${boardPath(boardId)}/run`, { method: "POST" });
export const stopRun = (boardId: string) => requestJson<BoardReport>(`${boardPath(boardId)}/run`, { method: "DELETE" });
export const sendCardAction = (boardId: string, cardId: string, action: CardAction) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/cards/${encodeURIComponent(cardId)}/actions`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
export const sendPrompt = (boardId: string, text: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/prompts`, { method: "POST", body: JSON.stringify({ text }) });
export const writeInterestProfile = (boardId: string, text: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/interest-profile`, { method: "PUT", body: JSON.stringify({ text }) });
