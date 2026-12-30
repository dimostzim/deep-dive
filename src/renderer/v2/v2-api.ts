// HTTP & SSE client for Deep Dive v2 project endpoints.

import type { AgentProgramChoice } from "../../shared/api.ts";
import type {
  V2AddClaimRequest,
  V2AddQuestionRequest,
  V2AskRequest,
  V2AutopilotConfig,
  V2BreakItRequest,
  V2CheckDetailResponse,
  V2ConfirmClaimWordingRequest,
  V2CreateProjectRequest,
  V2DismissClaimRequest,
  V2EditClaimRequest,
  V2EditQuestionRequest,
  V2ExportRequest,
  V2ExportResponse,
  V2GuidanceRequest,
  V2OpenSourceRequest,
  V2PinClaimRequest,
  V2ProgressSseEvent,
  V2ProjectStateResponse,
  V2ProjectSummary,
  V2QuestionSuggestionRequest,
  V2QuickConfoundRequest,
  V2ReadNewSourcesRequest,
  V2RefreshQuestionAnswerRequest,
  V2RejectChangeRequest,
  V2RemoveSourceRequest,
  V2ResolveDirectionRequest,
  V2RestoreClaimRequest,
  V2SearchRequest,
  V2SearchSettingsRequest,
  V2SelectQuestionRequest,
  V2StartDirectionRequest,
  V2TestAllRequest,
  V2UndoFullAutoResponse,
  V2UpdateMetaRequest,
  V2UpdateParamsRequest,
  V2UpdateParamsResponse,
  V2UpsertSourceSamplingRecordRequest,
  V2UpsertSourceSamplingRecordResponse,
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
  readonly detail?: string;
  readonly stderrTail?: string;
  readonly stdoutTail?: string;
  readonly exitCode?: number;

  constructor(
    status: number,
    message: string,
    extra?: { detail?: string; stderrTail?: string; stdoutTail?: string; exitCode?: number },
  ) {
    super(message);
    this.status = status;
    if (extra?.detail !== undefined) this.detail = extra.detail;
    if (extra?.stderrTail !== undefined) this.stderrTail = extra.stderrTail;
    if (extra?.stdoutTail !== undefined) this.stdoutTail = extra.stdoutTail;
    if (extra?.exitCode !== undefined) this.exitCode = extra.exitCode;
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
    const obj = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
    const errorMessage =
      obj !== undefined && typeof obj.error === "string"
        ? obj.error
        : `Request failed with status ${response.status}`;
    const detail = obj !== undefined && typeof obj.detail === "string" ? obj.detail : undefined;
    const stderrTail = obj !== undefined && typeof obj.stderrTail === "string" ? obj.stderrTail : undefined;
    const stdoutTail = obj !== undefined && typeof obj.stdoutTail === "string" ? obj.stdoutTail : undefined;
    const exitCode = obj !== undefined && typeof obj.exitCode === "number" ? obj.exitCode : undefined;
    throw new V2ApiError(response.status, errorMessage, {
      ...(detail !== undefined ? { detail } : {}),
      ...(stderrTail !== undefined ? { stderrTail } : {}),
      ...(stdoutTail !== undefined ? { stdoutTail } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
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

export interface V2AddSourcesResult {
  state: V2ProjectStateResponse;
  addedFiles: string[];
}

export interface V2RunLaunchResult {
  runId?: string;
  state: V2ProjectStateResponse;
}

function fileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] ?? filePath;
}

export const addV2Sources = async (id: string, filePaths: string[]): Promise<V2AddSourcesResult> => {
  const payload = await requestV2Json<
    | (V2ProjectStateResponse & { addedFiles?: unknown })
    | { state: V2ProjectStateResponse; addedFiles?: unknown }
  >(`${v2ProjectPath(id)}/sources`, {
    method: "POST",
    body: JSON.stringify({ sourcePaths: filePaths }),
  });
  const serverAddedFiles =
    typeof payload === "object" &&
    payload !== null &&
    "addedFiles" in payload &&
    Array.isArray(payload.addedFiles)
      ? payload.addedFiles.filter((item): item is string => typeof item === "string")
      : undefined;
  const addedFiles = serverAddedFiles ?? filePaths.map(fileBasename);

  if ("state" in payload && typeof payload.state === "object" && payload.state !== null) {
    return { state: payload.state, addedFiles };
  }

  const { addedFiles: _stripped, ...cleanState } = payload as V2ProjectStateResponse & {
    addedFiles?: unknown;
  };
  return { state: cleanState as V2ProjectStateResponse, addedFiles };
};

export const removeV2Source = async (id: string, sourceName: string): Promise<V2ProjectStateResponse> => {
  const body: V2RemoveSourceRequest = { sourceName };
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/sources`,
    {
      method: "DELETE",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const saveV2SourceSamplingRecord = async (
  projectId: string,
  sourceName: string,
  req: V2UpsertSourceSamplingRecordRequest,
): Promise<V2UpsertSourceSamplingRecordResponse> => {
  const body: V2UpsertSourceSamplingRecordRequest = {
    ...(req.sourceHash !== undefined ? { sourceHash: req.sourceHash } : {}),
    sampledPopulation: req.sampledPopulation,
    sampleIdSystem: req.sampleIdSystem,
    ...(req.sampleIdColumn !== undefined ? { sampleIdColumn: req.sampleIdColumn } : {}),
    cohortId: req.cohortId,
  };
  return requestV2Json<V2UpsertSourceSamplingRecordResponse>(
    `${v2ProjectPath(projectId)}/sources/${encodeURIComponent(sourceName)}/sampling-record`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
};

export const readNewV2Sources = async (
  id: string,
  sourceNames: string[],
  choice?: AgentProgramChoice,
): Promise<V2RunLaunchResult> => {
  const body: V2ReadNewSourcesRequest = {
    sourceNames,
    ...(choice !== undefined ? { choice } : {}),
  };
  const payload = await requestV2Json<
    V2ProjectStateResponse | { runId?: string; state: V2ProjectStateResponse }
  >(`${v2ProjectPath(id)}/sources/read-new`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if ("state" in payload && typeof payload.state === "object" && payload.state !== null) {
    return {
      ...(typeof payload.runId === "string" ? { runId: payload.runId } : {}),
      state: payload.state,
    };
  }
  return { state: payload as V2ProjectStateResponse };
};

export const pinV2Claim = async (
  id: string,
  claimId: string,
  pinned: boolean,
): Promise<V2ProjectStateResponse> => {
  const body: V2PinClaimRequest = { claimId, pinned };
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/pin`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const dismissV2Claim = async (
  id: string,
  claimId: string,
  reason?: string,
): Promise<V2ProjectStateResponse> => {
  const trimmed = reason?.trim();
  const body: V2DismissClaimRequest = trimmed !== undefined && trimmed !== "" ? { reason: trimmed } : {};
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}/dismiss`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const restoreV2Claim = async (
  projectId: string,
  claimId: string,
  req?: V2RestoreClaimRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/claims/${encodeURIComponent(claimId)}/restore`,
    {
      method: "POST",
      body: JSON.stringify(req ?? {}),
    },
  );
  return unwrapProjectState(payload);
};

export const confirmV2ClaimWording = async (
  projectId: string,
  claimId: string,
  req: V2ConfirmClaimWordingRequest & { expectedBasis: string },
): Promise<V2ProjectStateResponse> => {
  const expectedBasis = req.expectedBasis.trim();
  if (expectedBasis === "") {
    throw new Error("expectedBasis is required to confirm claim wording.");
  }
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/claims/${encodeURIComponent(claimId)}/confirm-wording`,
    {
      method: "POST",
      body: JSON.stringify({ expectedBasis }),
    },
  );
  return unwrapProjectState(payload);
};

export interface V2RefreshQuestionAnswerResponse {
  state: V2ProjectStateResponse;
  clearedStaleReason?: boolean;
  synthesisError?: string;
  stopped?: boolean;
}

export const refreshV2QuestionAnswer = async (
  projectId: string,
  questionId: string,
  req?: V2RefreshQuestionAnswerRequest,
): Promise<V2RefreshQuestionAnswerResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | V2RefreshQuestionAnswerResponse>(
    `${v2ProjectPath(projectId)}/questions/${encodeURIComponent(questionId)}/refresh-answer`,
    {
      method: "POST",
      body: JSON.stringify(req ?? {}),
    },
  );
  if ("state" in payload && typeof payload.state === "object" && payload.state !== null) {
    return payload;
  }
  return { state: payload as V2ProjectStateResponse };
};

export const selectV2Question = async (
  id: string,
  req: V2SelectQuestionRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/question/select`,
    {
      method: "POST",
      body: JSON.stringify(req),
    },
  );
  return unwrapProjectState(payload);
};

export const searchV2Sources = async (
  id: string,
  req: V2SearchRequest,
): Promise<V2RunLaunchResult> => {
  const payload = await requestV2Json<
    V2ProjectStateResponse | { runId?: string; state: V2ProjectStateResponse }
  >(`${v2ProjectPath(id)}/search`, {
    method: "POST",
    body: JSON.stringify(req),
  });
  if ("state" in payload && typeof payload.state === "object" && payload.state !== null) {
    return {
      ...(typeof payload.runId === "string" ? { runId: payload.runId } : {}),
      state: payload.state,
    };
  }
  return { state: payload as V2ProjectStateResponse };
};

export const testAllV2NextTests = async (
  id: string,
  req?: V2TestAllRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/test-all`,
    {
      method: "POST",
      body: JSON.stringify(req ?? {}),
    },
  );
  return unwrapProjectState(payload);
};

export const addV2Recommendation = async (
  id: string,
  recommendationId: string,
  req?: { analyze?: boolean; questionId?: string; choice?: AgentProgramChoice },
): Promise<{
  ok: boolean;
  relPath?: string;
  alreadyLocal?: boolean;
  reason?: string;
  queuedForAnalysis?: boolean;
  analysisStarted?: boolean;
  analysisError?: string;
  state: V2ProjectStateResponse;
}> => {
  return requestV2Json<{
    ok: boolean;
    relPath?: string;
    alreadyLocal?: boolean;
    reason?: string;
    queuedForAnalysis?: boolean;
    analysisStarted?: boolean;
    analysisError?: string;
    state: V2ProjectStateResponse;
  }>(
    `${v2ProjectPath(id)}/recommendations/${encodeURIComponent(recommendationId)}/add`,
    {
      method: "POST",
      body: JSON.stringify(req ?? {}),
    },
  );
};

export const dismissV2Recommendation = async (
  id: string,
  recommendationId: string,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/recommendations/${encodeURIComponent(recommendationId)}`,
    {
      method: "DELETE",
    },
  );
  return unwrapProjectState(payload);
};

export const updateV2SearchSettings = async (
  id: string,
  allowWebSearch: boolean,
): Promise<V2ProjectStateResponse> => {
  const body: V2SearchSettingsRequest = { allowWebSearch };
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/search-settings`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const startV2Intake = (id: string, choice?: AgentProgramChoice): Promise<V2ProjectStateResponse> =>
  requestV2Json<V2ProjectStateResponse>(`${v2ProjectPath(id)}/intake`, {
    method: "POST",
    body: JSON.stringify(choice !== undefined ? { choice } : {}),
  });

export const startV2DirectionGrill = async (
  projectId: string,
  req?: V2StartDirectionRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/direction`,
    {
      method: "POST",
      body: JSON.stringify(req ?? {}),
    },
  );
  return unwrapProjectState(payload);
};

export const resolveV2DirectionGrill = async (
  projectId: string,
  req: V2ResolveDirectionRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/direction/resolve`,
    {
      method: "POST",
      body: JSON.stringify(req),
    },
  );
  return unwrapProjectState(payload);
};

export const addV2ProjectQuestion = async (
  projectId: string,
  body: V2AddQuestionRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/questions`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const editV2ProjectQuestion = async (
  projectId: string,
  questionId: string,
  body: V2EditQuestionRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/questions/${encodeURIComponent(questionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const resolveV2QuestionSuggestion = async (
  projectId: string,
  body: V2QuestionSuggestionRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(projectId)}/question-suggestion`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return unwrapProjectState(payload);
};

export const addV2Claim = async (id: string, req: V2AddClaimRequest): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/claims`,
    {
      method: "POST",
      body: JSON.stringify(req),
    },
  );
  return unwrapProjectState(payload);
};

export const editV2Claim = async (
  id: string,
  claimId: string,
  req: V2EditClaimRequest,
): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/claims/${encodeURIComponent(claimId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(req),
    },
  );
  return unwrapProjectState(payload);
};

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

export const askV2Project = async (id: string, req: V2AskRequest): Promise<V2ProjectStateResponse> => {
  const payload = await requestV2Json<V2ProjectStateResponse | { state: V2ProjectStateResponse }>(
    `${v2ProjectPath(id)}/ask`,
    {
      method: "POST",
      body: JSON.stringify(req),
    },
  );
  return unwrapProjectState(payload);
};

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
  onProgress?: (progress: V2ProgressSseEvent) => void,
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

  const handleProgress = (event: MessageEvent) => {
    if (onProgress === undefined || typeof event.data !== "string" || event.data.trim() === "") return;
    try {
      const parsed = JSON.parse(event.data) as Partial<V2ProgressSseEvent>;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof parsed.revision === "number" &&
        Array.isArray(parsed.activeRuns)
      ) {
        onProgress({
          ...(typeof parsed.runId === "string" ? { runId: parsed.runId } : {}),
          revision: parsed.revision,
          activeRuns: parsed.activeRuns,
        });
      }
    } catch {
      // Ignore malformed progress frames.
    }
  };

  source.onmessage = handleMessage;
  source.addEventListener("state", handleMessage as EventListener);
  source.addEventListener("progress", handleProgress as EventListener);
  source.onerror = (event) => {
    onError?.(event);
  };

  return () => {
    source.removeEventListener("state", handleMessage as EventListener);
    source.removeEventListener("progress", handleProgress as EventListener);
    source.close();
  };
}
