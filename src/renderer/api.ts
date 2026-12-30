// Calls from the window to the built-in server for settings, provider setup/limits, and app updates.

import type {
  AgentProgramReport,
  AgentProgramSetupAction,
  AgentProgramSetupReport,
  AppUpdateReport,
  LimitsSnapshotReport,
  Settings,
} from "../shared/api.ts";

const API_TOKEN_HEADER = "X-Deep-Dive-Token";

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

export const AGENT_PROGRAMS_EVENTS_PATH = "/api/agent-programs/events";

export function agentProgramSetupEventsPath(agentProgram: string, operationId: string): string {
  return `/api/agent-programs/${encodeURIComponent(agentProgram)}/setup/${encodeURIComponent(operationId)}/events`;
}

export const readSettings = () => requestJson<Settings>("/api/settings");
export const writeSettings = (settings: Settings) =>
  requestJson<Settings>("/api/settings", { method: "PUT", body: JSON.stringify(settings) });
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
export const readAppUpdate = () => requestJson<AppUpdateReport>("/api/app-update");
export const openAppUpdateRelease = () => requestJson<void>("/api/app-update/open", { method: "POST" });
export const readProviderLimits = () => requestJson<LimitsSnapshotReport>("/api/agent-programs/limits");
export const refreshProviderLimits = () => requestJson<LimitsSnapshotReport>("/api/agent-programs/limits/refresh", { method: "POST" });
