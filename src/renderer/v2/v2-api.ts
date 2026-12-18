// HTTP & SSE client for Deep Dive v2 Living Results Draft endpoints.

import type { AgentProgramChoice } from "../../shared/api.ts";
import type {
  V2AddClaimRequest,
  V2AskRequest,
  V2AutopilotConfig,
  V2BreakItRequest,
  V2CheckDetailResponse,
  V2CreateProjectRequest,
  V2EditClaimRequest,
  V2ExportRequest,
  V2ExportResponse,
  V2GuidanceRequest,
  V2OpenSourceRequest,
  V2ProjectStateResponse,
  V2ProjectSummary,
  V2QuickConfoundRequest,
  V2RejectChangeRequest,
  V2UndoFullAutoResponse,
  V2UpdateMetaRequest,
  V2UpdateParamsRequest,
  V2UpdateParamsResponse,
} from "../../v2/api-types.ts";

const API_TOKEN_HEADER = "X-Deep-Dive-Token";

let cachedV2ApiToken: string | undefined;

/**
 * Reads the per-launch API token from Electron preload or the meta tag without
 * removing the meta tag so `src/renderer/api.ts` can also read it cleanly.
 */
function readV2ApiToken(): string {
  if (cachedV2ApiToken !== undefined && cachedV2ApiToken !== "") return cachedV2ApiToken;
  const fromPreload = typeof window !== "undefined" ? window.deepDive?.apiToken : undefined;
  if (typeof fromPreload === "string" && fromPreload !== "") {
    cachedV2ApiToken = fromPreload;
    return cachedV2ApiToken;
  }
  if (typeof document !== "undefined") {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="deep-dive-api-token"]');
    if (meta !== null && meta.content !== "") {
      cachedV2ApiToken = meta.content;
      return cachedV2ApiToken;
    }
  }
  return cachedV2ApiToken ?? "";
}

// Capture the meta token eagerly before other modules remove the meta element.
if (typeof document !== "undefined" || typeof window !== "undefined") {
  readV2ApiToken();
}

function withV2AuthHeaders(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  const token = readV2ApiToken();
  if (token !== "") {
    headers.set(API_TOKEN_HEADER, token);
  }
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return { ...init, headers };
}

export class V2ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function requestV2Json<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(urlPath, withV2AuthHeaders(init));
  if (response.status === 204) return undefined as T;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (!response.ok) {
      throw new V2ApiError(response.status, `Request failed with status ${response.status}`);
    }
    return undefined as T;
  }
  if (!response.ok) {
    const errorMessage =
      typeof body === "object" && body !== null && "error" in body && typeof (body as { error: unknown }).error === "string"
        ? (body as { error: string }).error
        : `Request failed with status ${response.status}`;
    throw new V2ApiError(response.status, errorMessage);
  }
  return body as T;
}

function unwrapProjectState(
  payload: V2ProjectStateResponse | { state: V2ProjectStateResponse },
): V2ProjectStateResponse {
  if ("state" in payload && typeof payload.state === "object" && payload.state !== null) {
    return payload.state;
  }
  return payload as V2ProjectStateResponse;
}

export function v2ProjectPath(id: string): string {
  return `/api/v2/projects/${encodeURIComponent(id)}`;
}

export const listV2Projects = (): Promise<V2ProjectSummary[]> =>
  requestV2Json<V2ProjectSummary[]>("/api/v2/projects");

export const createV2Project = (req: V2CreateProjectRequest): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>("/api/v2/projects", {
    method: "POST",
    body: JSON.stringify(req),
  });

export const deleteV2Project = (id: string): Promise<void> =>
  requestV2Json<void>(v2ProjectPath(id), { method: "DELETE" });

export const readV2Project = (id: string): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(v2ProjectPath(id));

export const updateV2Meta = (id: string, req: V2UpdateMetaRequest): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/meta`, {
    method: "PATCH",
    body: JSON.stringify(req),
  });

export const addV2Sources = (id: string, filePaths: string[]): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/sources`, {
    method: "POST",
    body: JSON.stringify({ sourcePaths: filePaths }),
  });

export const startV2Intake = (id: string, choice?: AgentProgramChoice): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/intake`, {
    method: "POST",
    body: JSON.stringify(choice !== undefined ? { choice } : {}),
  });

export const addV2Claim = (id: string, req: V2AddClaimRequest): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/claims`, {
    method: "POST",
    body: JSON.stringify(req),
  });

export const editV2Claim = (id: string, claimId: string, req: V2EditClaimRequest): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}`, {
    method: "PATCH",
    body: JSON.stringify(req),
  });

export const confirmV2Claim = async (id: string, claimId: string): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}/confirm`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
  return unwrapProjectState(payload);
};

export const triggerV2Rivals = async (
  id: string,
  claimId: string,
  choice?: AgentProgramChoice,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}/rivals`,
    {
      method: "POST",
      body: JSON.stringify(choice !== undefined ? { choice } : {}),
    },
  );
  return unwrapProjectState(payload);
};

export const runV2QuickConfound = async (
  id: string,
  claimId: string,
  column: string,
): Promise<V2ProjectStateResponse> => {
  const body: V2QuickConfoundRequest = { column };
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}/quick-confound`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const addV2Guidance = async (
  id: string,
  req: V2GuidanceRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/guidance`,
    {
      method: "POST",
      body: JSON.stringify(req),
    },
  );
  return unwrapProjectState(payload);
};

export const deleteV2Guidance = async (
  id: string,
  guidanceId: string,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/guidance/${encodeURIComponent(guidanceId)}`,
    { method: "DELETE" },
  );
  return unwrapProjectState(payload);
};

export const undoV2FullAuto = (id: string): Promise<V2UndoFullAutoResponse> =>
  requestV2Json<V2UndoFullAutoResponse>(`${v2ProjectPath(id)}/undo-full-auto`, {
    method: "POST",
    body: JSON.stringify({}),
  });

export const updateV2CheckParams = (
  id: string,
  checkId: string,
  paramsPatch: Record<string, unknown>,
): Promise<V2UpdateParamsResponse> => {
  const payload: V2UpdateParamsRequest = { paramsPatch };
  return requestV2Json<V2UpdateParamsResponse>(
    `${v2ProjectPath(id)}/checks/${encodeURIComponent(checkId)}/params`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
  );
};

export const readV2CheckDetail = (id: string, checkId: string): Promise<V2CheckDetailResponse> =>
  requestV2Json<V2CheckDetailResponse>(`${v2ProjectPath(id)}/checks/${encodeURIComponent(checkId)}`);

export const acceptV2Change = async (id: string, changeId: string): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/changes/${encodeURIComponent(changeId)}/accept`,
    { method: "POST" },
  );
  return unwrapProjectState(payload);
};

export const rejectV2Change = async (
  id: string,
  changeId: string,
  reason?: string,
): Promise<V2ProjectStateResponse> => {
  const trimmed = reason?.trim();
  const body: V2RejectChangeRequest = trimmed !== undefined && trimmed !== "" ? { reason: trimmed } : {};
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/changes/${encodeURIComponent(changeId)}/reject`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const askV2Project = (id: string, req: V2AskRequest): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/ask`, {
    method: "POST",
    body: JSON.stringify(req),
  });

export const triggerV2BreakIt = (
  id: string,
  claimId: string,
  req: V2BreakItRequest,
): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}/break-it`, {
    method: "POST",
    body: JSON.stringify(req),
  });

export const stopV2Run = (id: string, runId?: string): Promise<V2ProjectStateResponse> => {
  const path =
    runId !== undefined
      ? `${v2ProjectPath(id)}/runs/${encodeURIComponent(runId)}/stop`
      : `${v2ProjectPath(id)}/runs/stop`;
  return requestV2Json<V2ProjectStateResponse>(path, { method: "POST" });
};

export const startV2Autopilot = (id: string, config: V2AutopilotConfig): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/autopilot/start`, {
    method: "POST",
    body: JSON.stringify(config),
  });

export const stopV2Autopilot = (id: string): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/autopilot/stop`, { method: "POST" });

export const openV2SourcePage = (id: string, sourceFile: string, page: number): Promise<void> => {
  const payload: V2OpenSourceRequest = { sourceFile, page };
  return requestV2Json<void>(`${v2ProjectPath(id)}/open-source`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
};

export const exportV2Project = (
  id: string,
  destinationFolder: string,
  tolerance?: number,
): Promise<V2ExportResponse> => {
  const payload: V2ExportRequest = {
    destinationFolder,
    ...(tolerance !== undefined ? { tolerance } : {}),
  };
  return requestV2Json<V2ExportResponse>(`${v2ProjectPath(id)}/export`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
};

export function subscribeV2ProjectEvents(
  id: string,
  onState: (state: V2ProjectStateResponse) => void,
  onError?: (error: Event) => void,
): () => void {
  const url = `${v2ProjectPath(id)}/events`;
  const source = new EventSource(url);

  const handleMessage = (event: MessageEvent) => {
    if (typeof event.data !== "string" || event.data.trim() === "") return;
    try {
      const parsed = JSON.parse(event.data) as V2ProjectStateResponse;
      if (typeof parsed === "object" && parsed !== null && "evaluated" in parsed) {
        onState(parsed);
      }
    } catch {
      // Ignore malformed keepalive/heartbeat frames.
    }
  };

  source.onmessage = handleMessage;
  source.addEventListener("state", handleMessage as EventListener);
  source.onerror = (event) => {
    onError?.(event);
  };

  return () => {
    source.removeEventListener("state", handleMessage as EventListener);
    source.close();
  };
}
