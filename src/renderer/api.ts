// Calls from the window to the built-in server.

import type {
  AddSourcesRequest,
  AddSuggestedPaperRequest,
  AddSuggestedPaperResponse,
  AgentProgramChoice,
  AgentProgramReport,
  AgentProgramSetupAction,
  AgentProgramSetupReport,
  AnswerQuestionRequest,
  EarlierAnswerChoiceRequest,
  AppUpdateReport,
  BoardReport,
  BoardSummary,
  CardAction,
  CardRecordReport,
  CardVersionRequest,
  CreateBoardRequest,
  CreateUserCardRequest,
  ExportPinnedRequest,
  ExportPinnedResponse,
  GitStatus,
  LimitsSnapshotReport,
  MemoryFileRequest,
  MemoryVersionsReport,
  PromptRequest,
  RemakeCardRequest,
  SendToEndRequest,
  Settings,
  SinceLastVisitReport,
  SpecTextReport,
  StartExportPinnedResponse,
  ThumbsDownRequest,
  WebSearchRequest,
} from "../shared/api.ts";
import type { MemoryFileKind } from "../shared/board-memory.ts";

const API_TOKEN_HEADER = "X-Deep-Dive-Token";
const ADDED_SOURCES_HEADER = "X-Deep-Dive-Added-Sources";

let cachedApiToken: string | undefined;

function readApiToken(): string {
  if (cachedApiToken !== undefined) return cachedApiToken;
  const fromPreload = typeof window !== "undefined" ? window.deepDive?.apiToken : undefined;
  if (typeof fromPreload === "string" && fromPreload !== "") {
    cachedApiToken = fromPreload;
    return cachedApiToken;
  }
  if (typeof document !== "undefined") {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="deep-dive-api-token"]');
    if (meta !== null) {
      const value = meta.content;
      meta.remove();
      if (value !== "") {
        cachedApiToken = value;
        if (typeof window !== "undefined" && window.location.search.includes("token=")) {
          const cleaned = new URL(window.location.href);
          cleaned.searchParams.delete("token");
          window.history.replaceState(null, "", cleaned.pathname + cleaned.search + cleaned.hash);
        }
        return cachedApiToken;
      }
    }
  }
  cachedApiToken = "";
  return cachedApiToken;
}

function withAuthHeaders(init: RequestInit = {}): RequestInit {
  const token = readApiToken();
  if (token === "") return init;
  const headers = new Headers(init.headers);
  headers.set(API_TOKEN_HEADER, token);
  return { ...init, headers };
}

export class ApiError extends Error {
  readonly status: number;
  /** The server is not ready yet and asks to be asked again (Retry-After), as while the app installs Python; not a failure. */
  readonly isNotReadyYet: boolean;

  constructor(status: number, message: string, isNotReadyYet = false) {
    super(message);
    this.status = status;
    this.isNotReadyYet = isNotReadyYet;
  }
}

async function fetchJsonWithResponse<T>(urlPath: string, init: RequestInit = {}): Promise<{ response: Response; body: T }> {
  const response = await fetch(urlPath, withAuthHeaders(init));
  if (response.status === 204) return { response, body: undefined as T };
  const body = await response.json();
  if (!response.ok) throw new ApiError(response.status, body.error, response.status === 503 && response.headers.has("Retry-After"));
  return { response, body: body as T };
}

async function requestJson<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
  return (await fetchJsonWithResponse<T>(urlPath, init)).body;
}

export function boardPath(boardId: string): string {
  return `/api/boards/${encodeURIComponent(boardId)}`;
}

export function cardPath(boardId: string, cardId: string): string {
  return `${boardPath(boardId)}/cards/${encodeURIComponent(cardId)}`;
}

function specPath(boardId: string, specId: string): string {
  return `${boardPath(boardId)}/jobs/${encodeURIComponent(specId)}`;
}

export const AGENT_PROGRAMS_EVENTS_PATH = "/api/agent-programs/events";

export function agentProgramSetupEventsPath(agentProgram: string, operationId: string): string {
  return `/api/agent-programs/${encodeURIComponent(agentProgram)}/setup/${encodeURIComponent(operationId)}/events`;
}

export const readSettings = () => requestJson<Settings>("/api/settings");
export const writeSettings = (settings: Settings) =>
  requestJson<Settings>("/api/settings", { method: "PUT", body: JSON.stringify(settings) });
export const listAgentPrograms = () => requestJson<AgentProgramReport[]>("/api/agent-programs");
export async function listAgentProgramsSnapshot(): Promise<{ revision: number; agentPrograms: AgentProgramReport[] }> {
  const { response, body } = await fetchJsonWithResponse<AgentProgramReport[]>("/api/agent-programs");
  const revisionHeader = Number(response.headers.get("X-Agent-Programs-Revision"));
  return {
    revision: Number.isFinite(revisionHeader) ? revisionHeader : 0,
    agentPrograms: body,
  };
}
export const startAgentProgramSetup = (agentProgram: string, action: AgentProgramSetupAction) =>
  requestJson<AgentProgramSetupReport>(`/api/agent-programs/${encodeURIComponent(agentProgram)}/setup`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
export const readAgentProgramSetup = (agentProgram: string, operationId: string) =>
  requestJson<AgentProgramSetupReport>(
    `/api/agent-programs/${encodeURIComponent(agentProgram)}/setup/${encodeURIComponent(operationId)}`,
  );
export const submitAgentProgramSetupCode = (agentProgram: string, operationId: string, code: string) =>
  requestJson<AgentProgramSetupReport>(
    `/api/agent-programs/${encodeURIComponent(agentProgram)}/setup/${encodeURIComponent(operationId)}/code`,
    { method: "POST", body: JSON.stringify({ code }) },
  );
export const cancelAgentProgramSetup = (agentProgram: string, operationId: string) =>
  requestJson<AgentProgramSetupReport>(
    `/api/agent-programs/${encodeURIComponent(agentProgram)}/setup/${encodeURIComponent(operationId)}`,
    { method: "DELETE", keepalive: true },
  );
export const listBoards = () => requestJson<BoardSummary[]>("/api/boards");
export const listSkippedBoardFolders = () => requestJson<string[]>("/api/skipped-board-folders");
export const readGitStatus = () => requestJson<GitStatus>("/api/git");
export const createBoard = (request: CreateBoardRequest) =>
  requestJson<BoardReport>("/api/boards", { method: "POST", body: JSON.stringify(request) });
export const deleteBoard = (boardId: string) =>
  requestJson<void>(boardPath(boardId), { method: "DELETE" });
export const addSources = (boardId: string, request: AddSourcesRequest) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/sources`, { method: "POST", body: JSON.stringify(request) });
export async function addSourcesWithNames(
  boardId: string,
  request: AddSourcesRequest,
): Promise<{ board: BoardReport; addedSources: string[] }> {
  const { response, body } = await fetchJsonWithResponse<BoardReport>(`${boardPath(boardId)}/sources`, {
    method: "POST",
    body: JSON.stringify(request),
  });
  const header = response.headers.get(ADDED_SOURCES_HEADER);
  if (header === null) return { board: body, addedSources: [] };
  const parsed: unknown = JSON.parse(header);
  if (!Array.isArray(parsed) || !parsed.every((name): name is string => typeof name === "string")) {
    throw new Error(`Invalid ${ADDED_SOURCES_HEADER} response header.`);
  }
  return { board: body, addedSources: parsed };
}
export const removeSource = (boardId: string, sourceName: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/sources/${encodeURIComponent(sourceName)}`, { method: "DELETE" });
export const createUserCard = (boardId: string, request: CreateUserCardRequest) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/cards`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
export const exportPinned = (boardId: string, request: ExportPinnedRequest, signal?: AbortSignal) =>
  requestJson<ExportPinnedResponse>(`${boardPath(boardId)}/export-pinned`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    ...(signal === undefined ? {} : { signal }),
  });
export const startExportPinned = (boardId: string, request: ExportPinnedRequest) =>
  requestJson<StartExportPinnedResponse>(`${boardPath(boardId)}/export-pinned`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...request, async: true }),
  });
export const dismissLastExport = (boardId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/export-pinned/last`, { method: "DELETE" });
export const startRun = (boardId: string) => requestJson<BoardReport>(`${boardPath(boardId)}/run`, { method: "POST" });
export const stopRun = (boardId: string) => requestJson<BoardReport>(`${boardPath(boardId)}/run`, { method: "DELETE" });
export const stopTargetedRun = (boardId: string, runId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/runs/${encodeURIComponent(runId)}/stop`, { method: "POST" });
export const readBoard = (boardId: string) => requestJson<BoardReport>(boardPath(boardId));
export const stopAllProcesses = (boardId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/processes/stop-all`, { method: "POST" });
export const sendCardAction = (boardId: string, cardId: string, action: CardAction) =>
  requestJson<BoardReport>(`${cardPath(boardId, cardId)}/actions`, { method: "POST", body: JSON.stringify({ action }) });
export const thumbsDownCard = (boardId: string, cardId: string, request?: ThumbsDownRequest) =>
  requestJson<BoardReport>(`${cardPath(boardId, cardId)}/thumbs-down`, { method: "POST", body: JSON.stringify(request ?? {}) });
export const sendCardToEnd = (boardId: string, cardId: string, request?: SendToEndRequest) =>
  requestJson<BoardReport>(`${cardPath(boardId, cardId)}/send-to-end`, { method: "POST", body: JSON.stringify(request ?? {}) });
export const answerQuestion = (boardId: string, cardId: string, request: AnswerQuestionRequest) =>
  requestJson<BoardReport>(`${cardPath(boardId, cardId)}/answer`, { method: "POST", body: JSON.stringify(request) });
export const chooseAboutEarlierAnswerCards = (boardId: string, cardId: string, request: EarlierAnswerChoiceRequest) =>
  requestJson<BoardReport>(`${cardPath(boardId, cardId)}/earlier-answer-cards`, { method: "POST", body: JSON.stringify(request) });
export const acceptRecommendedStartUpAnswers = (boardId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/start-up-questions/accept-recommended`, { method: "POST" });
export const declineStartUpQuestion = (boardId: string, cardId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/start-up-questions/${encodeURIComponent(cardId)}/decline`, { method: "POST" });
export const startFirstAnalysis = (boardId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/start-up-questions/start-first-analysis`, { method: "POST" });
export const remakeCard = (boardId: string, cardId: string, request: RemakeCardRequest) =>
  requestJson<BoardReport>(`${cardPath(boardId, cardId)}/remake`, { method: "POST", body: JSON.stringify(request) });
export const readCardRecord = (boardId: string, cardId: string, version: string) =>
  requestJson<CardRecordReport>(`${cardPath(boardId, cardId)}/record?version=${encodeURIComponent(version)}`);
export const openSourcePage = (boardId: string, cardId: string, request: CardVersionRequest) =>
  requestJson<void>(`${cardPath(boardId, cardId)}/source-page`, { method: "POST", body: JSON.stringify(request) });
export const openSuggestionLink = (boardId: string, cardId: string, request: CardVersionRequest) =>
  requestJson<void>(`${cardPath(boardId, cardId)}/link`, { method: "POST", body: JSON.stringify(request) });
export const addSuggestedPaper = (boardId: string, cardId: string, request: AddSuggestedPaperRequest) =>
  requestJson<AddSuggestedPaperResponse>(`${cardPath(boardId, cardId)}/add-source`, { method: "POST", body: JSON.stringify(request) });
export const startWebSearch = (boardId: string, request?: WebSearchRequest) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/web-search`, {
    method: "POST",
    body: JSON.stringify(request ?? {}),
  });
export const readSpecText = (boardId: string, specId: string) => requestJson<SpecTextReport>(specPath(boardId, specId));
export const writeSpecText = (boardId: string, specId: string, text: string) =>
  requestJson<BoardReport>(specPath(boardId, specId), { method: "PUT", body: JSON.stringify({ text }) });
export const runSpec = (boardId: string, specId: string) =>
  requestJson<BoardReport>(`${specPath(boardId, specId)}/run`, { method: "POST" });
export const dismissSpec = (boardId: string, specId: string) =>
  requestJson<BoardReport>(`${specPath(boardId, specId)}/dismiss`, { method: "POST" });
export const keepSpecRunGoing = (boardId: string, specId: string) =>
  requestJson<BoardReport>(`${specPath(boardId, specId)}/keep-going`, { method: "POST" });
export const sendPrompt = (boardId: string, prompt: PromptRequest) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/prompts`, { method: "POST", body: JSON.stringify(prompt) });
export const writeMemoryFile = (boardId: string, kind: MemoryFileKind, edit: MemoryFileRequest) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/${kind}`, { method: "PUT", body: JSON.stringify(edit) });
export const keepStatedLine = (boardId: string, proposalId: string) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/stated-line-proposals/${encodeURIComponent(proposalId)}/keep`, { method: "POST" });
export const rebuildFindings = (boardId: string) => requestJson<BoardReport>(`${boardPath(boardId)}/findings/rebuild`, { method: "POST" });
export const readSinceLastVisit = (boardId: string) => requestJson<SinceLastVisitReport | null>(`${boardPath(boardId)}/since-last-visit`);
export const recordLastVisit = (boardId: string) => requestJson<void>(`${boardPath(boardId)}/last-visit`, { method: "POST" });
export const readMemoryVersions = (boardId: string, kind: MemoryFileKind) =>
  requestJson<MemoryVersionsReport>(`${boardPath(boardId)}/${kind}/versions`);
export const writeAgentProgramChoice = (boardId: string, choice: AgentProgramChoice) =>
  requestJson<BoardReport>(`${boardPath(boardId)}/agent-program-choice`, { method: "PUT", body: JSON.stringify(choice) });
export const readAppUpdate = () => requestJson<AppUpdateReport>("/api/app-update");
export const openAppUpdateRelease = () => requestJson<void>("/api/app-update/open", { method: "POST" });
export const readProviderLimits = () => requestJson<LimitsSnapshotReport>("/api/agent-programs/limits");
export const refreshProviderLimits = () => requestJson<LimitsSnapshotReport>("/api/agent-programs/limits/refresh", { method: "POST" });
