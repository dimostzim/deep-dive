// HTTP & SSE route handler for Deep Dive v2 Living Results Draft projects.
// Mounts under /api/v2/* behind src/server/server.ts's host, origin, Sec-Fetch-Site, and token/cookie auth checks.

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { AgentProgramUnavailable, type AgentProgram } from "../agent-programs/agent-program.ts";
import { InvalidExportRequest, validateExportDestinationFolder } from "../server/export-destination.ts";
import { isAgentProgramChoice, type AgentProgramChoice } from "../shared/api.ts";
import { scrubFocusNotesForWebSearch } from "./agent-prompts.ts";
import {
  buildDataUnitForInputs,
  countSourcesQuick,
  DeterministicBreakItConflictError,
  extractCheckSlotDiscriminator,
  getDeterministicBreakItSlotDiscriminator,
  inspectSourcesQuick,
  mergePreservedDeterministicBreakItParams,
  V2AgentRunner,
  type CachedTabularExtraction,
  type IngestAgentProposalResult,
  type V2LaunchedRun,
  type V2PythonEnvResolver,
  type V2RunOutcome,
} from "./agent-runner.ts";
import type {
  V2ActiveRunReport,
  V2AddClaimRequest,
  V2AddQuestionRequest,
  V2AddRecommendationRequest,
  V2AskRequest,
  V2AutopilotConfig,
  V2AutopilotScope,
  V2AutopilotStopWhen,
  V2BreakItRequest,
  V2CheckDetailResponse,
  V2ConfirmClaimWordingRequest,
  V2CreateProjectRequest,
  V2DeterministicBreakItKind,
  V2DismissClaimRequest,
  V2EditClaimRequest,
  V2EditQuestionRequest,
  V2ExportRequest,
  V2ExportResponse,
  V2FigureItem,
  V2GuidanceRequest,
  V2OpenSourceRequest,
  V2PinClaimRequest,
  V2ProgressSseEvent,
  V2ProjectIdMismatch,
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
  V2SourceInfo,
  V2StartDirectionRequest,
  V2TestAllRequest,
  V2UndoFullAutoResponse,
  V2UpdateMetaRequest,
  V2UpdateParamsRequest,
  V2UpdateParamsResponse,
  V2UpsertSourceSamplingRecordRequest,
  V2UpsertSourceSamplingRecordResponse,
} from "./api-types.ts";
import {
  collectPlannedBreakItDeclaredInputs,
  computeDeterministicBreakItHashes,
  deterministicCheckMatchesKind,
  findSupersedableDeterministicCheckId,
  hasFreshMatchingDeterministicBreakIt,
  V2AutopilotController,
  type AutopilotLimitsCache,
} from "./autopilot.ts";
import { planDeterministicBreakIts, type PlannedBreakIt } from "./break-it-plan.ts";
import {
  buildPersistedBriefing,
  formatCompactRunSummary,
  readPersistedBriefing,
  writePersistedBriefing,
} from "./briefing.ts";
import {
  CheckRerunFailedError,
  deriveRequiredFactorColumnsFromDesign,
  RESOLVED_REQUIREMENTS_LOCK_FILE,
} from "./check-runner.ts";
import { countLiveClaimBuckets, createEmptyDisplayStatusCounts } from "./claim-buckets.ts";
import {
  MAX_CSV_PROFILE_FULL_BYTES,
  profileCsvFile,
  profileCsvFileStreaming,
  readCsvHeaderStreaming,
  type CsvProfile,
} from "./csv-profile.ts";
import {
  computeClaimWordingBasis,
  isHypothesisClaim,
  renderDraftMarkdown,
  resolveTextWithLiveValues,
} from "./draft-renderer.ts";
import { computeSupersededCheckIdsForClaim, computeTargetCheckRunHash, evaluateProject } from "./evaluator.ts";
import { exportReproducibleBundle } from "./export-runner.ts";
import { runWithConcurrency } from "./orchestrator.ts";
import {
  SandboxUnavailableError,
  updateCheckParamsAndRerunSandboxed,
  type V2SandboxMode,
} from "./sandbox-runner.ts";
import {
  addBlockedSourceUnlocked,
  dismissRecommendedSource,
  readSearchState,
  removeBlockedSourceUnlocked,
  removeRecommendedSource,
  setAllowWebSearch,
  setLastAutoRecommendFingerprint,
  withSearchStateLock,
} from "./search-log.ts";
import {
  consumeAllOtherSnapshots,
  createRunSnapshot,
  discardUnfinalizedSnapshot,
  finalizeRunSnapshot,
  getLatestUndoableSnapshot,
  inspectRunDiskDelta,
  SnapshotStaleError,
  undoFullAutoSnapshot,
} from "./snapshot.ts";
import { filterRecommendationsAgainstLocalSources, removeProjectSourceFile } from "./source-fetch.ts";
import {
  addProjectQuestionToProject,
  assertSafeRelativePath,
  assertValidId,
  createProjectFolder,
  DEFAULT_QUESTION_ID,
  detectTabularDelimiter,
  editProjectQuestionInProject,
  getClaimQuestionIds,
  getNormalizedProjectQuestions,
  isCorruptCheckPlaceholder,
  isQuestionAnswerBasisStale,
  isValidId,
  normalizeQuestionSuggestionKey,
  ProjectNotFoundError,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectFileNoSymlink,
  resolveSafeProjectPath,
  sanitizePlannedTests,
  sha256File,
  syncPrimaryQuestionMirrors,
  updateProjectMeta,
  validateClaim,
  validateSourceSamplingRecord,
  withProjectLock,
  writeProject,
} from "./store.ts";
import {
  acceptChange,
  applyDirectRunPolicy,
  computeBriefingDiff,
  confirmClaim,
  dismissClaim,
  isSubstantiveClaimTextChange,
  pinClaim,
  rejectChange,
  restoreDismissedClaim,
  TrackedChangeConflictError,
} from "./tracked-changes.ts";
import {
  checkQuotedTsvFieldStart,
  classifyInputFileFromPath,
  detectTabularLayout,
  isNumericMissingValueSentinel,
  MAX_TABULAR_FIELD_CHARS,
  normalizeTabularHeaders,
  readTabularPrefixDecoded,
  sniffTabularDelimiter,
  streamDecodedTextChunks,
  type TabularDelimiter,
  type TabularTextEncoding,
  Utf8StreamDecodeError,
} from "./tabular-format.ts";
import type {
  BriefingDiff,
  Check,
  CheckRole,
  Claim,
  ClaimPrimaryStatus,
  DataUnit,
  DirectionAnswer,
  DraftProject,
  EvaluatedProject,
  PlannedTest,
  ProjectDirectionBrief,
  ProjectGuidanceItem,
  QuestionAnswerStaleReason,
  SourceSamplingRecord,
} from "./types.ts";

const API_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "frame-ancestors 'none'",
};
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_FILE_BYTES = 500 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 25_000;
const SSE_PROGRESS_THROTTLE_MS = 250;
const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const SOURCES_DIR = "sources";
const CHECKS_DIR = "checks";
const DEFAULT_SCRIPT_FILE = "script.py";
const DEFAULT_OUT_DIR = "out";
const WORK_CHOICE_REL = "work/v2-agent-choice.json";
const MAX_NOTE_LENGTH = 500;
const MAX_AUTO_DETERMINISTIC_CHECKS_PER_RUN = 6;
const MAX_AUTO_RETRIES_PER_CLAIM_KIND = 2;
const DIRECTION_FALLBACK_ERROR =
  "Could not generate direction questions from your files — continuing directly with analysis.";
const DIRECTION_FAILURE_ERROR = "Could not generate direction questions from your files.";

function autoSkipOpenDirectionBrief(project: DraftProject, now: string): DraftProject {
  if (project.directionBrief?.status !== "awaiting-user") {
    return project;
  }
  return {
    ...project,
    directionBrief: {
      ...project.directionBrief,
      status: "skipped",
      resolvedAt: now,
    },
    updatedAt: now,
  };
}

const WEB_SEARCH_NEGATION =
  /\b(?:do\s+not|don['’]?t|dont|never|without|no|not\s+to)\b[^.!?\n]{0,50}\b(?:(?:search(?:ing)?|look\s+(?:up|online)|lookup|fetch(?:ing)?|download(?:ing)?|brows(?:e|ing))|(?:find|get(?!\s+why\b)|pull|retrieve)\b[^.!?\n]{0,40}\b(?:online|web|internet|external|remote|pubmed|biorxiv|medrxiv|arxiv|openalex|europe\s*pmc|scholar|papers?|studies|preprints?|articles?|literature|datasets?|data|csvs?|tsvs?|tables?))\b/i;
const CROSS_LINE_WEB_SEARCH_NEGATION =
  /\b(?:do\s+not|don['’]?t|dont|never|without|no|not\s+to)\s+(?:(?:search(?:ing)?|look\s+(?:up|online)|lookup|fetch(?:ing)?|download(?:ing)?|brows(?:e|ing))|(?:find|get(?!\s+why\b)|pull|retrieve)\s+(?:(?:more|related|relevant|additional|recent|public|open(?:-access)?|online|published|external|other|any|new|some|the|a)\s+){0,3}(?:online|web|internet|external|remote|pubmed|biorxiv|medrxiv|arxiv|openalex|europe\s*pmc|scholar|papers?|studies|preprints?|articles?|literature|datasets?|data|csvs?|tsvs?|tables?))\b/i;
const WEB_ACCESS_PROHIBITION =
  /\b(?:do\s+not|don['’]?t|dont|never|without|no|avoid|refuse|not\s+to)\b[^.!?\n]{0,40}\b(?:use\s+|using\s+|go\s+|going\s+)?(?:any\s+|the\s+)?(?:web|online|internet|external|remote)\b|\b(?:offline\s+only|local\s+only|locally\s+only)\b/i;
const CROSS_LINE_WEB_ACCESS_PROHIBITION =
  /\b(?:do\s+not|don['’]?t|dont|never|without|no|avoid|refuse|not\s+to)\s+(?:use\s+|using\s+|go\s+|going\s+)?(?:any\s+|the\s+)?(?:web|online|internet|external|remote)\b|\b(?:offline\s+only|local\s+only|locally\s+only)\b/i;
const WEB_SEARCH_LOCAL_FILE =
  /\b(?:in|from|inside|within|across)\s+(?:the|this|these|our|my|attached|local|uploaded)\s+(?:attached\s+|local\s+|uploaded\s+)?(?:pdf|pdfs|paper|papers|csv|tsv|table|tables|file|files|data|datasets?|sources?)\b|\b(?:my|our|the\s+attached|attached|local|uploaded|these|this)\s+(?:attached\s+|local\s+|uploaded\s+)?(?:pdf|pdfs|paper|papers|csv|tsv|table|tables|file|files|data|datasets?)\b/i;
const WEB_SEARCH_PAPERS_INTENT =
  /\bsearch\s+(?:pubmed|biorxiv|medrxiv|arxiv|openalex|europe\s*pmc|scholar|literature)\b|\b(?:find|search(?:\s+for)?|look\s+up|lookup)\s+(?:more\s+|related\s+|relevant\s+|additional\s+|recent\s+)?(?:papers?|studies|articles|preprints?|literature)\s+(?:online|on\s+the\s+web|on\s+(?:pubmed|biorxiv|medrxiv|arxiv|openalex|europe\s*pmc))\b|\b(?:find|search(?:\s+for)?|look\s+up|lookup)\s+(?:more\s+|related\s+|relevant\s+|additional\s+)?(?:online|public|open(?:-access)?|published)\s+(?:papers?|studies|articles|preprints?|literature)\b|\b(?:find|search(?:\s+for)?|look\s+up|lookup)\s+(?:more\s+|related\s+|relevant\s+|additional\s+|recent\s+)?(?:papers?|preprints?|articles?|literature)(?:\s+(?:on|about|for|regarding)\b|\s*$)|\b(?:fetch|download)\s+(?:a\s+|the\s+|more\s+|some\s+)?(?:public\s+|open(?:-access)?\s+|online\s+|published\s+)?(?:papers?|preprints?|articles?)\b/i;
const WEB_SEARCH_DATA_INTENT =
  /\b(?:find|search(?:\s+for)?|look\s+up|lookup)\s+(?:more\s+)?(?:public|online|open|external)\s+(?:data|datasets?|csvs?|tsvs?|tables?)\b|\b(?:find|search(?:\s+for)?|look\s+up|lookup)\s+(?:more\s+)?(?:data|datasets?|csvs?|tsvs?|tables?)\s+(?:online|on\s+the\s+web)\b|\b(?:fetch|download)\s+(?:a\s+|the\s+|more\s+|some\s+)?(?:public\s+|open\s+|online\s+|external\s+)?(?:datasets?|data|csvs?|tsvs?|tables?)\b|\bdownload\s+public\b/i;
const WEB_SEARCH_ANY_INTENT =
  /\b(?:search\s+(?:online|the\s+web)|find\s+online|look\s+online|browse\s+the\s+web)\b/i;
const HYPOTHESIS_INTENT = /^(?:i\s+think\b|hypothesis\s*:|my\s+hypothesis\b|what\s+if\b)/i;

/**
 * Returns true when a prompt explicitly prohibits web access or online search, including
 * multi-line prohibitions split directly between the negator and the verb/noun ("Never\nuse the web").
 */
export function detectAskWebAccessProhibition(prompt: string): boolean {
  const raw = prompt.trim();
  if (raw.length === 0) return false;
  const collapsed = raw.replace(/\s+/g, " ");
  return (
    WEB_SEARCH_NEGATION.test(raw) ||
    CROSS_LINE_WEB_SEARCH_NEGATION.test(collapsed) ||
    WEB_ACCESS_PROHIBITION.test(raw) ||
    CROSS_LINE_WEB_ACCESS_PROHIBITION.test(collapsed)
  );
}

export function detectAskWebSearchIntent(
  prompt: string,
): { isSearch: true; kind: "papers" | "data" | "any" } | { isSearch: false } {
  const raw = prompt.trim();
  if (raw.length === 0) {
    return { isSearch: false };
  }
  if (detectAskWebAccessProhibition(raw)) {
    return { isSearch: false };
  }
  const collapsed = raw.replace(/\s+/g, " ");
  if (WEB_SEARCH_LOCAL_FILE.test(collapsed)) {
    return { isSearch: false };
  }
  if (WEB_SEARCH_PAPERS_INTENT.test(collapsed)) {
    return { isSearch: true, kind: "papers" };
  }
  if (WEB_SEARCH_DATA_INTENT.test(collapsed)) {
    return { isSearch: true, kind: "data" };
  }
  if (WEB_SEARCH_ANY_INTENT.test(collapsed)) {
    return { isSearch: true, kind: "any" };
  }
  return { isSearch: false };
}

function detectHypothesisIntent(prompt: string): boolean {
  return HYPOTHESIS_INTENT.test(prompt.trim());
}

function normalizeAutoRecommendText(raw: string): string {
  return raw.replace(/\{\{[^}]+\}\}/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function computeAutoRecommendFingerprint(
  project: DraftProject,
  evaluated: EvaluatedProject,
  sources: readonly V2SourceInfo[] = [],
  questionId?: string,
): string {
  const normalizedQuestions = getNormalizedProjectQuestions(project);
  const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
  const targetQuestion =
    questionId !== undefined ? normalizedQuestions.find((q) => q.id === questionId) : undefined;
  const question = normalizeAutoRecommendText(targetQuestion?.text ?? project.question);
  const focus = scrubFocusNotesForWebSearch(project.guidance, sources)
    .map((note) => normalizeAutoRecommendText(note))
    .filter((note) => note !== "")
    .sort();
  const gapItems = new Set<string>();
  for (const ev of evaluated.claims) {
    if (ev.claim.retiredAt !== undefined) continue;
    if (questionId !== undefined && !getClaimQuestionIds(ev.claim, primaryQuestionId).includes(questionId)) {
      continue;
    }
    const needsData = ev.claim.needsData !== undefined ? normalizeAutoRecommendText(ev.claim.needsData) : "";
    if (needsData !== "") {
      gapItems.add(`needs:${needsData}`);
    }
  }
  const payload = JSON.stringify({
    ...(questionId !== undefined ? { questionId } : {}),
    question,
    focus,
    gaps: Array.from(gapItems).sort(),
  });
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24);
}

function detectProjectIdMismatch(folderId: string, storedId: string): V2ProjectIdMismatch | undefined {
  return folderId !== storedId ? { folderId, storedId } : undefined;
}

function formatProjectIdMismatchMessage(mismatch: V2ProjectIdMismatch): string {
  return (
    `Project folder "${mismatch.folderId}" appears to be a copy of "${mismatch.storedId}" ` +
    `(project.json "id" "${mismatch.storedId}" does not match folder name "${mismatch.folderId}"). ` +
    `Changes and deletion are disabled to protect the original project. ` +
    `To work on this copy safely, either set "id" in "${mismatch.folderId}/project.json" to match the folder name ("${mismatch.folderId}"), ` +
    `or rename the folder to a new unique lowercase name and set "id" in project.json to that same folder name.`
  );
}

function markQuestionsAnswerStale(
  project: DraftProject,
  affectedQuestionIds: ReadonlySet<string>,
  reason: QuestionAnswerStaleReason,
  now: string,
): DraftProject {
  if (affectedQuestionIds.size === 0) return project;
  const normalizedQuestions = getNormalizedProjectQuestions(project);
  if (normalizedQuestions.length === 0) return project;
  let anyChanged = false;
  const nextQuestions = normalizedQuestions.map((q) => {
    if (!affectedQuestionIds.has(q.id)) return q;
    if (q.answerSummary === undefined || q.answerSummary.trim().length === 0) return q;
    anyChanged = true;
    return {
      ...q,
      answerStaleReason: reason,
      updatedAt: now,
    };
  });
  if (!anyChanged) return project;
  return syncPrimaryQuestionMirrors({
    ...project,
    questions: nextQuestions,
    updatedAt: now,
  });
}

const FIGURE_CONTENT_TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export interface V2ServerRouterOptions {
  boardsFolder: string;
  agentPrograms: readonly AgentProgram[];
  packageCacheFolder: string;
  pythonsFolder: string;
  uvPath: string;
  pdfToolsFolder?: string;
  pythonCommand?: string;
  resolvePythonEnv?: V2PythonEnvResolver;
  requireFigure?: boolean;
  sandboxMode?: V2SandboxMode;
  limitsCache?: AutopilotLimitsCache;
  openSourcePage(filePath: string, page: number): Promise<void>;
  onExportCreated?(exportFolder: string): void;
  appDataFolder?: string;
  writeLastAgentProgramChoice?(choice: AgentProgramChoice): Promise<void>;
}

export interface V2ServerRouter {
  handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
  close(): Promise<void>;
}

class V2HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch (err) {
    if (err instanceof URIError) {
      throw new V2HttpError(400, "Invalid URL encoding in path.");
    }
    throw err;
  }
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, {
    ...API_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

async function readRawBody(request: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<string> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    request.resume();
    throw new V2HttpError(413, `Request body exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MiB).`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      chunks.length = 0;
      request.resume();
      throw new V2HttpError(413, `Request body exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MiB).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(request);
  try {
    return JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new V2HttpError(400, "Request body must be valid JSON.");
    }
    throw err;
  }
}

async function readOptionalJsonBody(request: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(request);
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new V2HttpError(400, "Request body must be valid JSON.");
    }
    throw err;
  }
}

function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "draft";
}

function isValidSourceBasename(name: string): boolean {
  if (name.length === 0 || name === "." || name === "..") return false;
  if (name.startsWith(".")) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return true;
}

async function validateExternalSourcePaths(sourcePaths: readonly string[]): Promise<Array<{ absPath: string; basename: string }>> {
  const validated: Array<{ absPath: string; basename: string }> = [];
  for (const rawPath of sourcePaths) {
    if (typeof rawPath !== "string" || rawPath.trim() === "" || rawPath.includes("\0")) {
      throw new V2HttpError(400, "Each source path must be a non-empty file path.");
    }
    if (!path.isAbsolute(rawPath)) {
      throw new V2HttpError(400, `Source path "${rawPath}" must be an absolute path.`);
    }
    let info;
    try {
      info = await lstat(rawPath);
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        throw new V2HttpError(400, `Source file "${rawPath}" does not exist.`);
      }
      throw new V2HttpError(400, `Cannot access source file "${rawPath}".`);
    }
    if (info.isSymbolicLink()) {
      throw new V2HttpError(400, `Source file "${rawPath}" must not be a symbolic link.`);
    }
    if (!info.isFile()) {
      throw new V2HttpError(400, `Source path "${rawPath}" must be a regular file, not a directory.`);
    }
    if (info.size > MAX_SOURCE_FILE_BYTES) {
      const sizeMiB = (info.size / (1024 * 1024)).toFixed(1);
      throw new V2HttpError(
        400,
        `Source file "${path.basename(rawPath)}" is ${sizeMiB} MiB, which exceeds the 500 MiB single-file import limit.`,
      );
    }
    const basename = path.basename(rawPath);
    if (!isValidSourceBasename(basename)) {
      throw new V2HttpError(400, `Invalid source filename "${basename}".`);
    }
    validated.push({ absPath: rawPath, basename });
  }
  return validated;
}

function allocateUniqueFilename(basename: string, takenLower: Set<string>): string {
  const ext = path.extname(basename);
  const stem = ext.length > 0 ? basename.slice(0, -ext.length) : basename;
  if (!takenLower.has(basename.toLowerCase())) {
    takenLower.add(basename.toLowerCase());
    return basename;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}-${suffix}${ext}`;
    if (!takenLower.has(candidate.toLowerCase())) {
      takenLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

async function copyValidatedSourcesIntoProject(
  projectDir: string,
  sources: ReadonlyArray<{ absPath: string; basename: string }>,
): Promise<string[]> {
  if (sources.length === 0) return [];
  const sourcesDir = await resolveSafeProjectPath(projectDir, SOURCES_DIR, SOURCES_DIR);
  await mkdir(sourcesDir, { recursive: true });
  const existingEntries = await readdir(sourcesDir).catch(() => [] as string[]);
  const takenLower = new Set(existingEntries.map((entry) => entry.toLowerCase()));

  const copied: string[] = [];
  for (const source of sources) {
    while (true) {
      const destName = allocateUniqueFilename(source.basename, takenLower);
      const destPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${destName}`, `source("${destName}")`);
      try {
        try {
          await copyFile(
            source.absPath,
            destPath,
            (constants.COPYFILE_FICLONE ?? 0) | constants.COPYFILE_EXCL,
          );
        } catch (cloneErr) {
          if (isErrnoWithCode(cloneErr, "EEXIST")) {
            throw cloneErr;
          }
          await copyFile(source.absPath, destPath, constants.COPYFILE_EXCL);
        }
        copied.push(destName);
        break;
      } catch (err) {
        if (isErrnoWithCode(err, "EEXIST")) {
          // Another file appeared concurrently; mark taken and allocate the next suffix.
          takenLower.add(destName.toLowerCase());
          continue;
        }
        throw err;
      }
    }
  }
  return copied;
}

function buildFigureUrl(projectId: string, checkId: string, cacheKey?: string): string {
  const base = `/api/v2/projects/${encodeURIComponent(projectId)}/checks/${encodeURIComponent(checkId)}/figure`;
  return cacheKey ? `${base}?v=${encodeURIComponent(cacheKey)}` : base;
}

async function computeFigureCacheKey(projectDir: string, check: Check): Promise<string | undefined> {
  try {
    if (check.kind === "data" && check.result?.figurePath) {
      const outRel = assertSafeRelativePath(check.outDir ?? `${CHECKS_DIR}/${check.id}/${DEFAULT_OUT_DIR}`, "outDir");
      if (outRel.startsWith(`${CHECKS_DIR}/${check.id}/`)) {
        const outDirFull = await resolveSafeProjectPath(projectDir, outRel, "outDir");
        const figureFullPath = await resolveStrictFileInside(outDirFull, check.result.figurePath, "figurePath");
        return (await sha256File(figureFullPath)).slice(0, 12);
      }
    } else if (check.kind === "passage" && check.passage?.cropPath) {
      const cropFullPath = await resolveStrictFileInside(projectDir, check.passage.cropPath, "cropPath");
      return (await sha256File(cropFullPath)).slice(0, 12);
    }
  } catch {
    // Fall back to run metadata when figure file cannot be hashed directly.
  }
  if (check.kind === "data") {
    return check.lastRun?.ranAt ?? check.lastRun?.resultHash?.slice(0, 12);
  }
  return check.passage?.sourceHash?.slice(0, 12);
}

async function collectFigures(
  projectId: string,
  projectDir: string,
  project: DraftProject,
): Promise<V2FigureItem[]> {
  const claimIdsByCheck = new Map<string, string[]>();
  for (const claim of project.claims) {
    for (const link of claim.evidence) {
      const list = claimIdsByCheck.get(link.checkId);
      if (list) {
        if (!list.includes(claim.id)) list.push(claim.id);
      } else {
        claimIdsByCheck.set(link.checkId, [claim.id]);
      }
    }
  }

  const orderedChecks = Object.values(project.checks).sort((a, b) => {
    const timeCmp = a.createdAt.localeCompare(b.createdAt);
    return timeCmp !== 0 ? timeCmp : a.id.localeCompare(b.id);
  });

  const figureChecks = orderedChecks.filter(
    (check) =>
      (check.kind === "data" && Boolean(check.result?.figurePath)) ||
      (check.kind === "passage" && Boolean(check.passage?.cropPath)),
  );
  const settledKeys = await runWithConcurrency(figureChecks, 8, (check) => computeFigureCacheKey(projectDir, check));

  const figures: V2FigureItem[] = [];
  for (let i = 0; i < figureChecks.length; i += 1) {
    const check = figureChecks[i]!;
    const settled = settledKeys[i];
    const cacheKey = settled?.status === "fulfilled" ? settled.value : undefined;
    if (check.kind === "data" && check.result?.figurePath) {
      figures.push({
        checkId: check.id,
        checkTitle: check.title,
        kind: "data",
        claimIds: claimIdsByCheck.get(check.id) ?? [],
        sourceFiles: [...check.declaredInputs],
        figureUrl: buildFigureUrl(projectId, check.id, cacheKey),
        caption: check.result.summary || check.summary,
      });
    } else if (check.kind === "passage" && check.passage?.cropPath) {
      figures.push({
        checkId: check.id,
        checkTitle: check.title,
        kind: "passage",
        claimIds: claimIdsByCheck.get(check.id) ?? [],
        sourceFiles: [check.passage.sourceFile],
        figureUrl: buildFigureUrl(projectId, check.id, cacheKey),
        caption: check.passage.figureOrTable
          ? `${check.passage.figureOrTable}: ${check.summary}`
          : check.summary,
        page: check.passage.page,
      });
    }
  }
  return figures;
}

function makeEmptyStatusCounts(): Record<ClaimPrimaryStatus, number> {
  return {
    contradicted: 0,
    stale: 0,
    fragile: 0,
    replicated: 0,
    observed: 0,
    untested: 0,
  };
}

function stripCheckRowFingerprints(check: Check): Check {
  return {
    ...check,
    dataUnit: {
      ...check.dataUnit,
      rowFingerprintCounts: {},
    },
  };
}

function stripRowFingerprintsFromEvaluated(evaluated: EvaluatedProject): EvaluatedProject {
  const strippedChecks: Record<string, Check> = {};
  for (const [checkId, check] of Object.entries(evaluated.project.checks)) {
    strippedChecks[checkId] = stripCheckRowFingerprints(check);
  }
  return {
    ...evaluated,
    project: {
      ...evaluated.project,
      checks: strippedChecks,
    },
  };
}

function computeRunnerStructuralSignature(runs: readonly V2ActiveRunReport[]): string {
  if (runs.length === 0) return "";
  return runs
    .map((run) => {
      const workerPart =
        run.workers !== undefined ? run.workers.map((w) => `${w.id}:${w.status}`).join(",") : "";
      return `${run.id}|${run.kind}|${workerPart}`;
    })
    .sort()
    .join(";");
}

function generateNextClaimId(project: DraftProject): string {
  const taken = new Set<string>([
    ...project.claims.map((c) => c.id),
    ...project.trackedChanges.map((c) => c.claimId),
  ]);
  for (let n = 1; ; n += 1) {
    const candidate = `claim-${n}`;
    if (!taken.has(candidate)) {
      return assertValidId(candidate, "claimId");
    }
  }
}

async function resolveStrictFileInside(rootDir: string, relPath: string, label: string): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const rootReal = await realpath(rootDir);
  const segments = safeRel.split("/");
  let current = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const next = path.resolve(current, segments[i]!);
    if (!isSameOrInside(next, rootReal)) {
      throw new V2HttpError(400, `Invalid ${label}: escapes allowed directory.`);
    }
    let info;
    try {
      info = await lstat(next);
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        throw new V2HttpError(404, `${label} not found.`);
      }
      throw err;
    }
    if (info.isSymbolicLink()) {
      throw new V2HttpError(400, `Invalid ${label}: symbolic links are not allowed.`);
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw new V2HttpError(404, `${label} not found.`);
      }
    } else if (!info.isFile()) {
      throw new V2HttpError(404, `${label} is not a regular file.`);
    }
    current = next;
  }
  return current;
}

async function writeTextAtomicFile(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function writeDraftMarkdownFile(projectDir: string, project: DraftProject): Promise<void> {
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes);
  const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
  await writeTextAtomicFile(draftPath, renderDraftMarkdown(evaluated));
}

function validateAgentProgramChoice(choice: unknown, agentPrograms: readonly AgentProgram[]): AgentProgramChoice {
  if (!isAgentProgramChoice(choice)) {
    throw new V2HttpError(400, "Invalid agent program choice.");
  }
  const names = agentPrograms.map((p) => p.name);
  if (!names.includes(choice.agentProgram)) {
    throw new V2HttpError(
      400,
      `Unknown agent program "${choice.agentProgram}" (available: ${names.join(", ")}).`,
    );
  }
  return choice;
}

async function readSavedProjectChoice(projectDir: string): Promise<AgentProgramChoice | undefined> {
  try {
    const choicePath = await resolveSafeProjectPath(projectDir, WORK_CHOICE_REL, "agentChoice");
    const raw = await readFile(choicePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isAgentProgramChoice(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function writeSavedProjectChoice(projectDir: string, choice: AgentProgramChoice): Promise<void> {
  const choicePath = await resolveSafeProjectPath(projectDir, WORK_CHOICE_REL, "agentChoice");
  await mkdir(path.dirname(choicePath), { recursive: true });
  await writeFile(choicePath, `${JSON.stringify(choice, null, 2)}\n`, "utf8");
}

async function checkProjectSourceFileExists(projectDir: string, safeRel: string): Promise<boolean> {
  const rootReal = await realpath(projectDir);
  const sourcesDir = path.join(rootReal, SOURCES_DIR);
  const sourcesStat = await lstat(sourcesDir).catch((err: unknown) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (sourcesStat === undefined) return false;
  if (sourcesStat.isSymbolicLink() || !sourcesStat.isDirectory()) {
    throw new V2HttpError(400, `Invalid sourceName: sources directory is not a regular directory.`);
  }
  const sourcesRootReal = await realpath(sourcesDir);
  if (!sourcesRootReal.startsWith(rootReal + path.sep)) {
    throw new V2HttpError(400, `Invalid sourceName: sources directory escapes project root.`);
  }
  const segments = safeRel.split("/");
  let current = sourcesRootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const next = path.resolve(current, segments[i]!);
    if (!next.startsWith(sourcesRootReal + path.sep)) {
      throw new V2HttpError(400, `Invalid sourceName: resolved path escapes sources/.`);
    }
    const entryStat = await lstat(next).catch((err: unknown) => {
      if (isErrnoWithCode(err, "ENOENT")) return undefined;
      throw err;
    });
    if (entryStat === undefined) return false;
    if (entryStat.isSymbolicLink()) {
      throw new V2HttpError(400, `Invalid sourceName: symbolic links are not allowed.`);
    }
    if (i === segments.length - 1) {
      if (!entryStat.isFile()) {
        throw new V2HttpError(400, `Invalid sourceName: target is not a regular file.`);
      }
    } else if (!entryStat.isDirectory()) {
      return false;
    }
    current = next;
  }
  return true;
}

export function createV2ServerRouter(options: V2ServerRouterOptions): V2ServerRouter {
  const agentRunner = new V2AgentRunner({
    agentPrograms: options.agentPrograms,
    packageCacheFolder: options.packageCacheFolder,
    pythonsFolder: options.pythonsFolder,
    uvPath: options.uvPath,
    boardsFolder: options.boardsFolder,
    ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
    ...(options.pythonCommand !== undefined ? { pythonCommand: options.pythonCommand } : {}),
    ...(options.resolvePythonEnv !== undefined ? { resolvePythonEnv: options.resolvePythonEnv } : {}),
    ...(options.requireFigure !== undefined ? { requireFigure: options.requireFigure } : {}),
    ...(options.sandboxMode !== undefined ? { sandboxMode: options.sandboxMode } : {}),
    ...(options.appDataFolder !== undefined
      ? { scratchRootFolder: path.join(options.appDataFolder, "v2-agent-workspaces") }
      : {}),
  });

  const autopilot = new V2AutopilotController({
    agentRunner,
    ...(options.limitsCache !== undefined ? { limitsCache: options.limitsCache } : {}),
  });

  const events = new EventEmitter();
  events.setMaxListeners(100);

  const mutationRevisionByProject = new Map<string, number>();
  const getProjectRevision = (projectId: string): number => mutationRevisionByProject.get(projectId) ?? 1;
  const bumpProjectRevision = (projectId: string): number => {
    const next = getProjectRevision(projectId) + 1;
    mutationRevisionByProject.set(projectId, next);
    return next;
  };

  const lastBriefingByProject = new Map<string, BriefingDiff>();
  const lastRunSummaryByProject = new Map<string, string>();
  const lastErrorByProject = new Map<string, string>();
  const lastRunNoticeByProject = new Map<
    string,
    { id: string; tone: "info" | "warning" | "error"; text: string; detail?: string }
  >();
  let noticeSeq = 0;
  const choiceByProject = new Map<string, AgentProgramChoice>();
  const postProcessingRunsByProject = new Map<string, Map<string, V2ActiveRunReport>>();
  const postProcessingAbortByProject = new Map<string, Map<string, AbortController>>();
  const inFlightStateBuildByProject = new Map<string, { rev: number; promise: Promise<V2ProjectStateResponse> }>();
  const lastProgressBroadcastAtByProject = new Map<string, number>();
  const throttledEmitTimerByProject = new Map<string, ReturnType<typeof setTimeout>>();
  const lastRunnerSignatureByProject = new Map<string, string>();
  const activeOutermostRunByProject = new Map<string, string>();
  const activeDirectionGrillByProject = new Map<
    string,
    { token: string; launched: V2LaunchedRun; settled: Promise<void> }
  >();
  const scientistEditedDuringRunTokens = new Set<string>();
  const deletingProjects = new Set<string>();
  const inFlightOpsByProject = new Map<string, Set<Promise<unknown>>>();
  const activeSseConnections = new Set<{ projectId: string; close(): void }>();
  const autoRecommendRunIds = new Set<string>();
  const autoRecommendLaunchingProjects = new Set<string>();
  const lastAutoRecommendFingerprintByProject = new Map<string, Map<string, string>>();
  const autoRecommendPendingByProject = new Map<
    string,
    { projectDir: string; choice?: AgentProgramChoice; questionId?: string }
  >();
  class ReadQueueCancelledError extends Error {
    constructor() {
      super("Queued source read cancelled by Stop.");
      this.name = "ReadQueueCancelledError";
    }
  }

  interface QueuedReadSourcesBatch {
    projectDir: string;
    sourceNames: string[];
    questionId?: string;
    choice?: AgentProgramChoice;
  }
  const queuedReadSourcesByProject = new Map<string, QueuedReadSourcesBatch[]>();
  const readQueueEpochByProject = new Map<string, number>();
  const readQueueAbortByProject = new Map<string, AbortController>();

  function getReadQueueEpoch(projectId: string): number {
    return readQueueEpochByProject.get(projectId) ?? 0;
  }

  function getReadQueueSignal(projectId: string): AbortSignal {
    let controller = readQueueAbortByProject.get(projectId);
    if (controller === undefined) {
      controller = new AbortController();
      readQueueAbortByProject.set(projectId, controller);
    }
    return controller.signal;
  }

  function cancelPendingReadQueue(projectId: string): void {
    readQueueEpochByProject.set(projectId, getReadQueueEpoch(projectId) + 1);
    queuedReadSourcesByProject.delete(projectId);
    const controller = readQueueAbortByProject.get(projectId);
    readQueueAbortByProject.delete(projectId);
    controller?.abort("stopped-by-user");
  }
  const recommendationLockByProject = new Map<string, Promise<unknown>>();
  const recommendationDownloadAbortByProject = new Map<string, Set<AbortController>>();
  const serializedStateSseCache = new WeakMap<V2ProjectStateResponse, string>();
  const AUTO_RECOMMEND_TRIGGER_RUN_KINDS = new Set(["intake", "ask", "orchestrate"]);
  let isClosed = false;

  const abortProjectRecommendationDownloads = (projectId: string, reason = "web-search-disabled"): void => {
    const controllers = recommendationDownloadAbortByProject.get(projectId);
    if (!controllers) return;
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
  };

  async function withRecommendationLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = recommendationLockByProject.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    recommendationLockByProject.set(projectId, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (recommendationLockByProject.get(projectId) === chained) {
        recommendationLockByProject.delete(projectId);
      }
    }
  }

  const listMergedActiveRuns = (projectId: string): V2ActiveRunReport[] => {
    const runnerRuns = agentRunner.listActiveRuns(projectId);
    const seen = new Set(runnerRuns.map((r) => r.id));
    const postMap = postProcessingRunsByProject.get(projectId);
    if (!postMap || postMap.size === 0) return runnerRuns;
    const merged = [...runnerRuns];
    for (const [id, report] of postMap.entries()) {
      if (!seen.has(id)) {
        merged.push({
          ...report,
          ...(report.workers !== undefined ? { workers: report.workers.map((w) => ({ ...w })) } : {}),
        });
      }
    }
    return merged;
  };

  function buildRunNotice(
    outcome: V2RunOutcome,
  ): { id: string; tone: "info" | "warning" | "error"; text: string; detail?: string } | undefined {
    // Do not show a worker-failure warning for runs the user intentionally stopped.
    if (outcome.stopped) return undefined;
    const pf = outcome.partialFailures;
    const hasPartial = pf !== undefined && pf.failed > 0;
    const synthErr =
      typeof outcome.synthesisError === "string" && outcome.synthesisError.trim().length > 0
        ? outcome.synthesisError.trim()
        : undefined;
    if (!hasPartial && synthErr === undefined) return undefined;

    noticeSeq += 1;
    const id = `notice-${noticeSeq}`;
    if (hasPartial && synthErr !== undefined) {
      const total = pf.succeeded + pf.failed;
      const partialDetail = pf.errors.slice(0, 5).join("; ");
      const detailParts = [
        ...(partialDetail.length > 0 ? [`Failed analyses: ${partialDetail}`] : []),
        `Summary refresh: ${synthErr}`,
      ];
      return {
        id,
        tone: "warning",
        text: `${pf.succeeded} of ${total} analyses completed · ${pf.failed} failed · answer summary could not be refreshed.`,
        detail: detailParts.join(" | "),
      };
    }
    if (hasPartial) {
      const total = pf.succeeded + pf.failed;
      const detail = pf.errors.slice(0, 5).join("; ");
      return {
        id,
        tone: "warning",
        text: `${pf.succeeded} of ${total} analyses completed · ${pf.failed} failed`,
        ...(detail.length > 0 ? { detail } : {}),
      };
    }
    return {
      id,
      tone: "warning",
      text: "Findings were saved, but the answer summary could not be refreshed.",
      detail: synthErr!,
    };
  }

  function isOutermostRunActive(projectId: string): boolean {
    return (
      activeOutermostRunByProject.has(projectId) ||
      listMergedActiveRuns(projectId).some((r) => !r.background && !autoRecommendRunIds.has(r.id)) ||
      autopilot.readStatus(projectId).isRunning
    );
  }

  function hasForegroundRunActive(projectId: string): boolean {
    return (
      isOutermostRunActive(projectId) ||
      listMergedActiveRuns(projectId).some((r) => !r.background)
    );
  }

  function assertAndReserveOutermostRun(projectId: string, token: string): void {
    if (isOutermostRunActive(projectId)) {
      throw new V2HttpError(409, "Another analysis run is already in progress on this project.");
    }
    activeOutermostRunByProject.set(projectId, token);
  }

  function choicesEqual(a?: AgentProgramChoice, b?: AgentProgramChoice): boolean {
    if (a === undefined && b === undefined) return true;
    if (a === undefined || b === undefined) return false;
    return a.agentProgram === b.agentProgram && a.model === b.model && a.effort === b.effort;
  }

  function hasQueuedReadSources(projectId: string): boolean {
    const queue = queuedReadSourcesByProject.get(projectId);
    return queue !== undefined && queue.some((batch) => batch.sourceNames.length > 0);
  }

  function releaseOutermostRun(
    projectId: string,
    token: string,
    releaseOptions?: { allowDrain?: boolean },
  ): void {
    let released = false;
    if (activeOutermostRunByProject.get(projectId) === token) {
      activeOutermostRunByProject.delete(projectId);
      released = true;
    }
    scientistEditedDuringRunTokens.delete(token);
    if (
      released &&
      releaseOptions?.allowDrain !== false &&
      !isClosed &&
      !deletingProjects.has(projectId) &&
      !autopilot.readStatus(projectId).isRunning
    ) {
      maybeDrainQueuedReadSources(projectId);
    }
  }

  function enqueueReadSources(
    projectId: string,
    projectDir: string,
    sourceNames: readonly string[],
    questionId?: string,
    choice?: AgentProgramChoice,
    prepend = false,
  ): void {
    const uniqueNames = Array.from(new Set(sourceNames));
    if (uniqueNames.length === 0) return;
    let queue = queuedReadSourcesByProject.get(projectId);
    if (queue === undefined) {
      queue = [];
      queuedReadSourcesByProject.set(projectId, queue);
    }
    const matching = queue.find(
      (batch) =>
        batch.projectDir === projectDir &&
        batch.questionId === questionId &&
        choicesEqual(batch.choice, choice),
    );
    if (matching !== undefined) {
      for (const name of uniqueNames) {
        if (!matching.sourceNames.includes(name)) {
          matching.sourceNames.push(name);
        }
      }
      return;
    }
    const nextBatch: QueuedReadSourcesBatch = {
      projectDir,
      sourceNames: uniqueNames,
      ...(questionId !== undefined ? { questionId } : {}),
      ...(choice !== undefined ? { choice } : {}),
    };
    if (prepend) {
      queue.unshift(nextBatch);
    } else {
      queue.push(nextBatch);
    }
  }

  function maybeDrainQueuedReadSources(projectId: string): void {
    if (isClosed || deletingProjects.has(projectId)) return;
    const queue = queuedReadSourcesByProject.get(projectId);
    if (!queue || queue.length === 0) return;
    if (isOutermostRunActive(projectId)) return;
    const drainEpoch = getReadQueueEpoch(projectId);
    const drainSignal = getReadQueueSignal(projectId);
    const queued = queue.shift();
    if (queue.length === 0) {
      queuedReadSourcesByProject.delete(projectId);
    }
    if (!queued || queued.sourceNames.length === 0) return;
    const drainedNames = [...queued.sourceNames];
    const { projectDir, questionId, choice } = queued;

    void trackProjectOp(projectId, async () => {
      if (isClosed || deletingProjects.has(projectId) || drainSignal.aborted || getReadQueueEpoch(projectId) !== drainEpoch) {
        return;
      }
      const existingFiles: string[] = [];
      for (const name of drainedNames) {
        try {
          if (await checkProjectSourceFileExists(projectDir, name)) {
            existingFiles.push(name);
          }
        } catch {
          // Skip files removed or invalidated while queued.
        }
      }
      if (isClosed || deletingProjects.has(projectId) || drainSignal.aborted || getReadQueueEpoch(projectId) !== drainEpoch) {
        return;
      }
      if (existingFiles.length === 0) {
        maybeDrainQueuedReadSources(projectId);
        return;
      }
      const resolvedChoice = choice ?? (await resolveProjectChoice(projectId, projectDir));
      const project = await readProject(projectDir);
      if (isClosed || deletingProjects.has(projectId) || drainSignal.aborted || getReadQueueEpoch(projectId) !== drainEpoch) {
        return;
      }
      const hasExistingFindings = project.claims.some((c) => c.retiredAt === undefined);
      const hasQuestion = project.question.trim() !== "";
      if (isOutermostRunActive(projectId)) {
        enqueueReadSources(projectId, projectDir, existingFiles, questionId, choice, true);
        return;
      }
      try {
        if (hasExistingFindings) {
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "read-new-sources",
            ({ onWorkerIngested }) =>
              agentRunner.startReadNewSourcesRun(projectId, projectDir, existingFiles, {
                ...(resolvedChoice !== undefined ? { choice: resolvedChoice } : {}),
                ...(questionId !== undefined ? { questionId } : {}),
                signal: drainSignal,
                onWorkerIngested,
              }),
            {
              ...(questionId !== undefined ? { questionId } : {}),
              abortSignal: drainSignal,
            },
          );
        } else if (hasQuestion) {
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "intake",
            ({ onWorkerIngested }) =>
              agentRunner.startOrchestratedIntakeRun(projectId, projectDir, resolvedChoice, {
                ...(questionId !== undefined ? { questionId } : {}),
                signal: drainSignal,
                onWorkerIngested,
              }),
            {
              ...(questionId !== undefined ? { questionId } : {}),
              abortSignal: drainSignal,
            },
          );
        } else {
          await launchDirectionGrillRun(projectId, projectDir, resolvedChoice, {
            abortSignal: drainSignal,
          });
        }
      } catch (launchErr) {
        if (launchErr instanceof ReadQueueCancelledError || drainSignal.aborted || getReadQueueEpoch(projectId) !== drainEpoch) {
          return;
        }
        if (launchErr instanceof V2HttpError && launchErr.status === 409) {
          if (getReadQueueEpoch(projectId) === drainEpoch) {
            enqueueReadSources(projectId, projectDir, existingFiles, questionId, choice, true);
          }
          return;
        }
        throw launchErr;
      }
      emitChanged(projectId);
    }).catch((err) => {
      if (err instanceof ReadQueueCancelledError || drainSignal.aborted || getReadQueueEpoch(projectId) !== drainEpoch) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`Failed to drain queued read sources for project "${projectId}":`, err);
      lastErrorByProject.set(projectId, `Could not start reading queued source(s): ${msg}`);
      if (!deletingProjects.has(projectId)) {
        emitChanged(projectId);
      }
      // Continue draining any subsequent compatible batches rather than stranding them indefinitely.
      if (getReadQueueEpoch(projectId) === drainEpoch && hasQueuedReadSources(projectId)) {
        maybeDrainQueuedReadSources(projectId);
      }
    });
  }

  async function invalidateUndoForScientistEdit(projectId: string, projectDir: string): Promise<void> {
    const activeToken = activeOutermostRunByProject.get(projectId);
    if (activeToken !== undefined) {
      scientistEditedDuringRunTokens.add(activeToken);
    }
    await consumeAllOtherSnapshots(projectDir);
  }

  const clearThrottledEmit = (projectId: string): void => {
    const existing = throttledEmitTimerByProject.get(projectId);
    if (existing !== undefined) {
      clearTimeout(existing);
      throttledEmitTimerByProject.delete(projectId);
    }
  };

  const abortProjectPostProcessing = (projectId: string, runId?: string): void => {
    const map = postProcessingAbortByProject.get(projectId);
    if (!map) return;
    if (runId !== undefined) {
      map.get(runId)?.abort();
      return;
    }
    for (const controller of map.values()) {
      controller.abort();
    }
  };

  const emitProgressNow = (projectId: string): void => {
    if (isClosed || deletingProjects.has(projectId)) return;
    lastProgressBroadcastAtByProject.set(projectId, Date.now());
    const revision = getProjectRevision(projectId);
    const activeRuns = listMergedActiveRuns(projectId);
    const foregroundRun = activeRuns.find((r) => r.background !== true) ?? activeRuns[0];
    const payload: V2ProgressSseEvent = {
      ...(foregroundRun !== undefined ? { runId: foregroundRun.id } : {}),
      revision,
      activeRuns,
    };
    const serialized = `event: progress\ndata: ${JSON.stringify(payload)}\n\n`;
    events.emit("progress", projectId, payload, serialized);
  };

  const emitProgress = (projectId: string): void => {
    if (isClosed || deletingProjects.has(projectId)) return;
    const now = Date.now();
    const lastBroadcastAt = lastProgressBroadcastAtByProject.get(projectId) ?? 0;
    const elapsed = now - lastBroadcastAt;
    if (elapsed < SSE_PROGRESS_THROTTLE_MS) {
      if (!throttledEmitTimerByProject.has(projectId)) {
        const timer = setTimeout(() => {
          throttledEmitTimerByProject.delete(projectId);
          emitProgressNow(projectId);
        }, SSE_PROGRESS_THROTTLE_MS - elapsed);
        timer.unref?.();
        throttledEmitTimerByProject.set(projectId, timer);
      }
      return;
    }
    clearThrottledEmit(projectId);
    emitProgressNow(projectId);
  };

  const emitChanged = (projectId: string, emitOptions?: { bump?: boolean; throttle?: boolean }): void => {
    const shouldBump = emitOptions?.bump !== false;
    if (emitOptions?.throttle === true && !deletingProjects.has(projectId) && !isClosed) {
      const now = Date.now();
      const lastBroadcastAt = lastProgressBroadcastAtByProject.get(projectId) ?? 0;
      const elapsed = now - lastBroadcastAt;
      if (elapsed < SSE_PROGRESS_THROTTLE_MS) {
        if (!throttledEmitTimerByProject.has(projectId)) {
          const timer = setTimeout(() => {
            throttledEmitTimerByProject.delete(projectId);
            if (isClosed || deletingProjects.has(projectId)) return;
            lastProgressBroadcastAtByProject.set(projectId, Date.now());
            if (shouldBump) {
              bumpProjectRevision(projectId);
            }
            events.emit("changed", projectId);
          }, SSE_PROGRESS_THROTTLE_MS - elapsed);
          timer.unref?.();
          throttledEmitTimerByProject.set(projectId, timer);
        }
        return;
      }
    }

    clearThrottledEmit(projectId);
    lastProgressBroadcastAtByProject.set(projectId, Date.now());
    if (shouldBump && !deletingProjects.has(projectId)) {
      bumpProjectRevision(projectId);
    }
    events.emit("changed", projectId);
  };

  function trackProjectOp<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    if (deletingProjects.has(projectId)) {
      return Promise.reject(new V2HttpError(409, `Project "${projectId}" is being deleted.`));
    }
    let opSet = inFlightOpsByProject.get(projectId);
    if (!opSet) {
      opSet = new Set();
      inFlightOpsByProject.set(projectId, opSet);
    }
    const promise = fn();
    opSet.add(promise);
    const cleanup = () => {
      const current = inFlightOpsByProject.get(projectId);
      current?.delete(promise);
      if (current && current.size === 0) {
        inFlightOpsByProject.delete(projectId);
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  agentRunner.on("changed", (projectId: string) => {
    if (deletingProjects.has(projectId)) return;
    const runnerRuns = agentRunner.listActiveRuns(projectId);
    const sig = computeRunnerStructuralSignature(runnerRuns);
    const prevSig = lastRunnerSignatureByProject.get(projectId);
    lastRunnerSignatureByProject.set(projectId, sig);
    const isProgressOnlyBurst = runnerRuns.length > 0 && prevSig === sig;
    if (isProgressOnlyBurst) {
      emitProgress(projectId);
      return;
    }
    emitChanged(projectId);
  });

  autopilot.on("changed", (projectId: string) => {
    if (deletingProjects.has(projectId)) return;
    const status = autopilot.readStatus(projectId);
    if (!status.isRunning && status.lastBriefing !== undefined) {
      lastBriefingByProject.set(projectId, status.lastBriefing);
      lastRunSummaryByProject.delete(projectId);
    }
    emitChanged(projectId);
    if (!status.isRunning) {
      // handleStopAutopilot already called cancelPendingReadQueue once on Stop;
      // draining here lets any post-Stop Adds submitted during teardown run cleanly.
      maybeDrainQueuedReadSources(projectId);
    }
  });

  async function runAutoDeterministicRobustnessForClaims(
    projectId: string,
    projectDir: string,
    touchedClaimIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (touchedClaimIds.size === 0 || deletingProjects.has(projectId) || signal?.aborted) return;
    const project = await readProject(projectDir);
    if (signal?.aborted) return;
    const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
    const evaluated = evaluateProject(project, onDiskHashes);
    const profileCache = new Map<string, CsvProfile | null>();
    const sourceHashCache = new Map<string, string | null>();
    const runAttemptsByClaimKind = new Map<string, number>();
    const getSourceHashCached = async (relSource: string): Promise<string | undefined> => {
      const cached = sourceHashCache.get(relSource);
      if (cached !== undefined) return cached ?? undefined;
      try {
        const safeRel = assertSafeRelativePath(relSource, "declaredInput");
        const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeRel}`, "declaredInput");
        const hash = await sha256File(fullPath);
        sourceHashCache.set(relSource, hash);
        return hash;
      } catch {
        sourceHashCache.set(relSource, null);
        return undefined;
      }
    };
    interface PlannedAutoRobustnessTask {
      claimId: string;
      targetCheckId: string;
      expectedTargetRunHash: string;
      planned: PlannedBreakIt;
      profile: CsvProfile;
    }

    const perClaimQueues: Array<{ claimId: string; tasks: PlannedAutoRobustnessTask[]; cursor: number }> = [];
    for (const evalClaim of evaluated.claims) {
      if (!touchedClaimIds.has(evalClaim.claim.id)) continue;
      if (evalClaim.claim.retiredAt !== undefined || evalClaim.claim.needsData !== undefined) continue;
      const eligibleStatus =
        evalClaim.primaryStatus === "observed" ||
        evalClaim.primaryStatus === "replicated" ||
        (evalClaim.primaryStatus === "stale" && evalClaim.predicates.S && !evalClaim.predicates.D);
      if (!eligibleStatus) continue;

      const claimTasks: PlannedAutoRobustnessTask[] = [];
      const seenChecks = new Set<string>();
      for (const checkId of evalClaim.supportingCheckIds) {
        if (seenChecks.has(checkId)) continue;
        seenChecks.add(checkId);
        if (evaluated.checkFreshness[checkId]?.isStale === true) continue;
        const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
        if (!check || check.kind !== "data" || check.design === undefined) continue;
        const plannedTargetRunHash = computeTargetCheckRunHash(check);
        if (plannedTargetRunHash === undefined) continue;

        const design = check.design;
        let profile = profileCache.get(design.input_csv);
        if (profile === undefined) {
          try {
            const safeRel = assertSafeRelativePath(design.input_csv, "design.input_csv");
            const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeRel}`, "design.input_csv");
            profile = await profileCsvFile(fullPath, safeRel);
          } catch {
            profile = null;
          }
          profileCache.set(design.input_csv, profile);
        }
        if (profile === null) continue;

        const plannedList = planDeterministicBreakIts(design, profile);
        for (const planned of plannedList) {
          claimTasks.push({
            claimId: evalClaim.claim.id,
            targetCheckId: check.id,
            expectedTargetRunHash: plannedTargetRunHash,
            planned,
            profile,
          });
        }
      }

      if (claimTasks.length > 0) {
        perClaimQueues.push({ claimId: evalClaim.claim.id, tasks: claimTasks, cursor: 0 });
      }
    }

    if (perClaimQueues.length === 0) return;

    const getSlotTitle = (planned: PlannedBreakIt): string => {
      switch (planned.kind) {
        case "leave-one-group-out":
          return `Leave-one-group-out (${String(planned.params.group_column ?? "")})`;
        case "cutoff-sweep":
          return `Cutoff sweep (${String(planned.params.threshold_column ?? "")})`;
        case "duplicate-rows":
          return `Duplicate rows check (${String(planned.params.id_column ?? "")})`;
        case "label-permutation":
          return `Label permutation (${String(planned.params.n_permutations ?? 1000)} perms)`;
        case "negative-control":
          return `Negative control (${String(planned.params.control_label ?? "")})`;
        case "subgroup-reversal":
          return `Subgroup reversal (${String(planned.params.stratum_column ?? "")})`;
      }
    };

    // Distribute fallback automatic stress-test slots round-robin across eligible claims (1 per claim per round).
    let executedCount = 0;
    let madeProgress = true;
    while (
      executedCount < MAX_AUTO_DETERMINISTIC_CHECKS_PER_RUN &&
      madeProgress &&
      !deletingProjects.has(projectId) &&
      !signal?.aborted
    ) {
      madeProgress = false;
      for (const queue of perClaimQueues) {
        if (executedCount >= MAX_AUTO_DETERMINISTIC_CHECKS_PER_RUN || deletingProjects.has(projectId) || signal?.aborted) {
          break;
        }
        if (queue.cursor >= queue.tasks.length) continue;

        let executedForClaimThisRound = false;
        while (queue.cursor < queue.tasks.length && !executedForClaimThisRound) {
          if (deletingProjects.has(projectId) || signal?.aborted) break;
          const task = queue.tasks[queue.cursor]!;
          queue.cursor += 1;

          // Dedup against latest on-disk checks aligned with T4:
          // scriptHash, paramsHash, inputHashes, targetCheckRunHash, !isStale, verdict !== "failed", excluding superseded checks.
          const latestProject = await readProject(projectDir);
          if (signal?.aborted) break;
          const latestHashes = await readOnDiskCheckHashes(projectDir, latestProject);
          if (signal?.aborted) break;
          const latestEval = evaluateProject(latestProject, latestHashes);
          const latestClaim = latestProject.claims.find((c) => c.id === task.claimId);
          if (!latestClaim || latestClaim.retiredAt !== undefined) {
            queue.cursor = queue.tasks.length;
            break;
          }

          const latestTargetCheck = Object.hasOwn(latestProject.checks, task.targetCheckId)
            ? latestProject.checks[task.targetCheckId]
            : undefined;
          const latestTargetRunHash = computeTargetCheckRunHash(latestTargetCheck);
          if (latestTargetRunHash === undefined || latestTargetRunHash !== task.expectedTargetRunHash) {
            continue;
          }

          const checkRole: CheckRole = task.planned.kind === "negative-control" ? "control" : "break-it";
          const taskSlotDiscriminator = getDeterministicBreakItSlotDiscriminator(
            task.planned.kind,
            task.planned.params,
          );
          const candidateParamsByCheckId = new Map<string, Readonly<Record<string, unknown>>>();
          for (const link of latestClaim.evidence) {
            const linked = Object.hasOwn(latestProject.checks, link.checkId)
              ? latestProject.checks[link.checkId]
              : undefined;
            if (!linked || linked.kind !== "data") continue;
            if (!deterministicCheckMatchesKind(linked, task.planned.kind)) continue;
            if ((linked.targetCheckId ?? undefined) !== task.targetCheckId) continue;
            const isStale = latestEval.checkFreshness[linked.id]?.isStale === true || linked.verdict === "stale";
            const isFailed = linked.verdict === "failed";
            const isSourceRemoved = linked.sourceRemovedFiles !== undefined && linked.sourceRemovedFiles.length > 0;
            if (!isFailed && !isStale && !isSourceRemoved) continue;
            const saved = await readCheckParams(projectDir, linked.id).catch(() => undefined);
            if (saved !== undefined) {
              candidateParamsByCheckId.set(linked.id, saved);
            }
          }
          const supersedesCheckId = findSupersedableDeterministicCheckId(
            latestProject,
            latestClaim,
            latestEval.checkFreshness,
            {
              role: checkRole,
              kind: task.planned.kind,
              targetCheckId: task.targetCheckId,
              ...(taskSlotDiscriminator !== undefined ? { slotDiscriminator: taskSlotDiscriminator } : {}),
              paramsByCheckId: candidateParamsByCheckId,
            },
          );
          const oldCheck =
            supersedesCheckId !== undefined && Object.hasOwn(latestProject.checks, supersedesCheckId)
              ? latestProject.checks[supersedesCheckId]
              : undefined;
          const oldParams =
            supersedesCheckId !== undefined
              ? candidateParamsByCheckId.get(supersedesCheckId) ??
                (await readCheckParams(projectDir, supersedesCheckId).catch(() => undefined))
              : undefined;
          const targetDesignChanged =
            oldCheck?.targetCheckRunHash !== undefined && oldCheck.targetCheckRunHash !== task.expectedTargetRunHash;
          let mergedParams: Record<string, unknown>;
          try {
            mergedParams = mergePreservedDeterministicBreakItParams(
              task.planned.kind,
              oldParams,
              task.planned.params,
              targetDesignChanged,
              task.profile,
            );
          } catch (mergeErr) {
            console.warn(
              `[auto-robustness-fallback] skipping ${task.planned.kind} on ${task.claimId} (target ${task.targetCheckId}): ${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`,
            );
            continue;
          }
          const effectivePlanned: PlannedBreakIt = { ...task.planned, params: mergedParams };

          let hashes: { scriptHash: string; paramsHash: string };
          let declaredInputs: string[];
          try {
            hashes = computeDeterministicBreakItHashes(effectivePlanned);
            declaredInputs = collectPlannedBreakItDeclaredInputs(effectivePlanned);
          } catch {
            continue;
          }

          const expectedInputHashes: Record<string, string> = {};
          let allInputsHashed = true;
          for (const inp of declaredInputs) {
            const h = await getSourceHashCached(inp);
            if (h === undefined) {
              allInputsHashed = false;
              break;
            }
            expectedInputHashes[inp] = h;
          }
          if (!allInputsHashed) continue;

          const alreadyRan = hasFreshMatchingDeterministicBreakIt(
            latestClaim,
            latestProject,
            latestEval.checkFreshness,
            {
              scriptHash: hashes.scriptHash,
              paramsHash: hashes.paramsHash,
              expectedInputHashes,
              expectedTargetRunHash: task.expectedTargetRunHash,
              kind: effectivePlanned.kind,
              targetCheckId: task.targetCheckId,
              slotTitle: getSlotTitle(effectivePlanned),
            },
          );
          if (alreadyRan) continue;

          const effectiveSlotDiscriminator = getDeterministicBreakItSlotDiscriminator(
            effectivePlanned.kind,
            effectivePlanned.params,
          );
          const slotKey = `${task.claimId}::${effectivePlanned.kind}::${task.targetCheckId}::${effectiveSlotDiscriminator ?? ""}`;
          const supersededIds = computeSupersededCheckIdsForClaim(
            latestClaim,
            latestProject.checks,
            latestEval.checkFreshness,
          );
          const priorFailedForSlot = latestClaim.evidence.filter((link) => {
            if (supersededIds.has(link.checkId)) return false;
            const linked = Object.hasOwn(latestProject.checks, link.checkId)
              ? latestProject.checks[link.checkId]
              : undefined;
            if (!linked || linked.verdict !== "failed") return false;
            if (!deterministicCheckMatchesKind(linked, effectivePlanned.kind)) return false;
            if ((linked.targetCheckId ?? undefined) !== task.targetCheckId) return false;
            if (effectiveSlotDiscriminator !== undefined) {
              const linkedSlot = extractCheckSlotDiscriminator(
                linked,
                effectivePlanned.kind,
                candidateParamsByCheckId.get(linked.id),
              );
              if (linkedSlot !== effectiveSlotDiscriminator) return false;
            }
            return true;
          }).length;
          const localAttempts = runAttemptsByClaimKind.get(slotKey) ?? 0;
          if (Math.max(priorFailedForSlot, localAttempts) >= MAX_AUTO_RETRIES_PER_CLAIM_KIND) {
            continue;
          }

          runAttemptsByClaimKind.set(slotKey, localAttempts + 1);

          try {
            await agentRunner.runDeterministicBreakIt(
              projectDir,
              task.claimId,
              {
                mode: "deterministic",
                deterministicKind: effectivePlanned.kind,
                sourceFile: effectivePlanned.sourceFile,
                params: effectivePlanned.params,
                targetCheckId: task.targetCheckId,
                ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
              },
              {
                actor: "agent",
                expectedTargetRunHash: task.expectedTargetRunHash,
                ...(signal !== undefined ? { signal } : {}),
              },
            );
            executedCount += 1;
            executedForClaimThisRound = true;
            madeProgress = true;
          } catch (err) {
            if (signal?.aborted) break;
            console.warn(
              `[auto-robustness-fallback] ${effectivePlanned.kind} failed on ${task.claimId} (target ${task.targetCheckId}): ${err instanceof Error ? err.message : String(err)}`,
            );
            // Best-effort automatic robustness: never abort the user run outcome if one deterministic test fails.
            executedForClaimThisRound = true;
            madeProgress = true;
          }
        }
      }
    }
  }

  async function runDeterministicWithSnapshot<T>(
    projectId: string,
    projectDir: string,
    runKind: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const runToken = `det-${randomBytes(4).toString("hex")}`;
    assertAndReserveOutermostRun(projectId, runToken);
    let snap: { snapshotId: string; snapshotPath: string } | undefined;
    try {
      snap = await createRunSnapshot(projectDir, runToken, { runKind });
      const result = await fn();
      if (!deletingProjects.has(projectId)) {
        if (scientistEditedDuringRunTokens.has(runToken)) {
          await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
        } else {
          const delta = await inspectRunDiskDelta(projectDir, snap.snapshotId);
          if (!delta.consumed && delta.hasDiskDelta) {
            await finalizeRunSnapshot(projectDir, snap.snapshotId);
          } else if (!delta.consumed) {
            await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
          }
        }
      }
      return result;
    } catch (err) {
      if (snap !== undefined && !deletingProjects.has(projectId)) {
        try {
          if (scientistEditedDuringRunTokens.has(runToken)) {
            await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
          } else {
            const delta = await inspectRunDiskDelta(projectDir, snap.snapshotId);
            if (!delta.consumed && delta.hasDiskDelta) {
              await finalizeRunSnapshot(projectDir, snap.snapshotId);
            } else if (!delta.consumed) {
              await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
            }
          }
        } catch {
          await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
        }
      }
      throw err;
    } finally {
      releaseOutermostRun(projectId, runToken);
    }
  }

  async function maybeStartAutoRecommendations(
    projectId: string,
    projectDir: string,
    choice?: AgentProgramChoice,
    questionId?: string,
  ): Promise<void> {
    if (isClosed || deletingProjects.has(projectId)) return;
    if (
      autoRecommendLaunchingProjects.has(projectId) ||
      listMergedActiveRuns(projectId).some((r) => r.kind === "search")
    ) {
      autoRecommendPendingByProject.set(projectId, {
        projectDir,
        ...(choice !== undefined ? { choice } : {}),
        ...(questionId !== undefined ? { questionId } : {}),
      });
      return;
    }

    autoRecommendLaunchingProjects.add(projectId);
    autoRecommendPendingByProject.delete(projectId);
    let launchedRun = false;
    try {
      await trackProjectOp(projectId, async () => {
        const searchState = await readSearchState(projectDir);
        if (searchState.allowWebSearch !== true) return;
        if (isClosed || deletingProjects.has(projectId)) return;
        if (listMergedActiveRuns(projectId).some((r) => r.kind === "search")) {
          autoRecommendPendingByProject.set(projectId, {
            projectDir,
            ...(choice !== undefined ? { choice } : {}),
            ...(questionId !== undefined ? { questionId } : {}),
          });
          return;
        }

        const project = await readProject(projectDir);
        const [sources, hashes] = await Promise.all([
          inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] }),
          readOnDiskCheckHashes(projectDir, project),
        ]);
        const evaluated = evaluateProject(project, hashes);
        const normalizedQuestions = getNormalizedProjectQuestions(project);
        const targetQuestion =
          questionId !== undefined ? normalizedQuestions.find((q) => q.id === questionId) : undefined;
        const effectiveQuestionId = targetQuestion?.id;
        const hasQuestion = (targetQuestion?.text ?? project.question).trim() !== "";
        const hasNeedsData = evaluated.claims.some(
          (c) =>
            c.claim.retiredAt === undefined &&
            c.claim.needsData !== undefined &&
            c.claim.needsData.trim() !== "",
        );
        if (!hasQuestion && !hasNeedsData) return;

        const fingerprint = computeAutoRecommendFingerprint(project, evaluated, sources, effectiveQuestionId);
        const questionFpKey = effectiveQuestionId ?? DEFAULT_QUESTION_ID;
        const perQuestionFp = lastAutoRecommendFingerprintByProject.get(projectId)?.get(questionFpKey);
        if (fingerprint === perQuestionFp || fingerprint === searchState.lastAutoRecommendFingerprint) return;
        if (isClosed || deletingProjects.has(projectId)) return;
        if (listMergedActiveRuns(projectId).some((r) => r.kind === "search")) {
          autoRecommendPendingByProject.set(projectId, {
            projectDir,
            ...(choice !== undefined ? { choice } : {}),
            ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
          });
          return;
        }

        const effectiveChoice = choice ?? (await resolveProjectChoice(projectId, projectDir));
        const latestSearchState = await readSearchState(projectDir);
        if (latestSearchState.allowWebSearch !== true) return;
        if (isClosed || deletingProjects.has(projectId)) return;
        const launched = await agentRunner.startSearchRun(projectId, projectDir, {
          recommendOnly: true,
          background: true,
          kind: "any",
          requirePersistedWebSearch: true,
          ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
          ...(effectiveChoice !== undefined ? { choice: effectiveChoice } : {}),
        });
        launchedRun = true;
        autoRecommendRunIds.add(launched.runId);
        emitChanged(projectId);

        void trackProjectOp(projectId, async () => {
          try {
            const outcome = await launched.done;
            if (!outcome.stopped && outcome.error === undefined && !deletingProjects.has(projectId)) {
              let fpMap = lastAutoRecommendFingerprintByProject.get(projectId);
              if (fpMap === undefined) {
                fpMap = new Map<string, string>();
                lastAutoRecommendFingerprintByProject.set(projectId, fpMap);
              }
              fpMap.set(questionFpKey, fingerprint);
              await setLastAutoRecommendFingerprint(projectDir, fingerprint);
            }
          } catch (err) {
            console.warn(`Background auto-recommendations failed for project "${projectId}":`, err);
          } finally {
            autoRecommendRunIds.delete(launched.runId);
            if (!deletingProjects.has(projectId)) {
              emitChanged(projectId);
            }
            const pending = autoRecommendPendingByProject.get(projectId);
            if (pending !== undefined && !isClosed && !deletingProjects.has(projectId)) {
              autoRecommendPendingByProject.delete(projectId);
              void maybeStartAutoRecommendations(projectId, pending.projectDir, pending.choice, pending.questionId);
            }
          }
        }).catch(() => {});
      });
    } catch (err) {
      console.warn(`Failed to launch background auto-recommendations for project "${projectId}":`, err);
    } finally {
      autoRecommendLaunchingProjects.delete(projectId);
      if (!launchedRun && !isClosed && !deletingProjects.has(projectId)) {
        const pending = autoRecommendPendingByProject.get(projectId);
        if (pending !== undefined && !listMergedActiveRuns(projectId).some((r) => r.kind === "search")) {
          autoRecommendPendingByProject.delete(projectId);
          void maybeStartAutoRecommendations(projectId, pending.projectDir, pending.choice, pending.questionId);
        }
      }
    }
  }

  async function launchTrackedUserRun(
    projectId: string,
    projectDir: string,
    runKind: string,
    launcher: (callbacks: {
      onWorkerIngested: (ingestion: IngestAgentProposalResult) => Promise<void>;
    }) => Promise<V2LaunchedRun>,
    runOptions?: {
      reservedRunToken?: string;
      preCreatedSnapshot?: { snapshotId: string; snapshotPath: string };
      suppressAutoRecommend?: boolean;
      questionId?: string;
      abortSignal?: AbortSignal;
    },
  ): Promise<V2LaunchedRun> {
    const runToken = runOptions?.reservedRunToken ?? `run-${randomBytes(4).toString("hex")}`;
    if (runOptions?.reservedRunToken === undefined) {
      assertAndReserveOutermostRun(projectId, runToken);
    }

    const progressiveAppliedChangeIds = new Set<string>();
    const progressiveAddedCheckIds = new Set<string>();
    const progressiveTouchedClaimIds = new Set<string>();
    const scopedQuestionId = runOptions?.questionId;

    const stampAcceptedNewClaimsWithQuestionId = (
      proj: DraftProject,
      acceptedIds: readonly string[],
    ): DraftProject => {
      if (scopedQuestionId === undefined || acceptedIds.length === 0) return proj;
      const newClaimIds = new Set<string>();
      for (const acceptedId of acceptedIds) {
        const chg = proj.trackedChanges.find((c) => c.id === acceptedId);
        if (chg && chg.kind === "add-claim") {
          newClaimIds.add(chg.claimId);
        }
      }
      if (newClaimIds.size === 0) return proj;
      let changed = false;
      const nextClaims = proj.claims.map((claim) => {
        if (!newClaimIds.has(claim.id)) return claim;
        if (claim.questionIds !== undefined && claim.questionIds.length > 0) return claim;
        changed = true;
        return { ...claim, questionIds: [scopedQuestionId] };
      });
      return changed ? { ...proj, claims: nextClaims } : proj;
    };

    const onWorkerIngested = async (workerIngestion: IngestAgentProposalResult): Promise<void> => {
      if (deletingProjects.has(projectId)) return;
      for (const id of workerIngestion.addedCheckIds) {
        progressiveAddedCheckIds.add(id);
      }
      const pendingChangeIds = new Set(
        workerIngestion.addedChangeIds.filter((id) => !progressiveAppliedChangeIds.has(id)),
      );

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) return;
        const currentProject = await readProject(projectDir);
        const currentHashes = await readOnDiskCheckHashes(projectDir, currentProject);
        const currentEval = evaluateProject(currentProject, currentHashes);

        let updatedProject = currentProject;
        let projectMutated = false;
        if (pendingChangeIds.size > 0) {
          const applied = applyDirectRunPolicy(currentProject, currentEval, {
            onlyChangeIds: pendingChangeIds,
            newlyAddedCheckIds: progressiveAddedCheckIds,
          });
          for (const id of pendingChangeIds) {
            progressiveAppliedChangeIds.add(id);
          }
          if (
            applied.acceptedChangeIds.length > 0 ||
            applied.rejectedUnresolvedIds.length > 0 ||
            applied.rejectedPolicyIds.length > 0 ||
            applied.project !== currentProject
          ) {
            updatedProject = stampAcceptedNewClaimsWithQuestionId(applied.project, applied.acceptedChangeIds);
            projectMutated = true;
            for (const acceptedId of applied.acceptedChangeIds) {
              const chg = updatedProject.trackedChanges.find((c) => c.id === acceptedId);
              if (chg && (chg.kind === "add-claim" || chg.kind === "reword-claim")) {
                progressiveTouchedClaimIds.add(chg.claimId);
              }
            }
          }
        }

        if (
          updatedProject.directionBrief?.status === "awaiting-user" &&
          updatedProject.claims.some((c) => c.retiredAt === undefined)
        ) {
          updatedProject = autoSkipOpenDirectionBrief(updatedProject, new Date().toISOString());
          projectMutated = true;
        }

        if (projectMutated) {
          await writeProject(projectDir, updatedProject);
          await writeDraftMarkdownFile(projectDir, updatedProject);
          bumpProjectRevision(projectId);
        }

        if (workerIngestion.addedCheckIds.length > 0) {
          const addedCheckSet = new Set(workerIngestion.addedCheckIds);
          for (const claim of updatedProject.claims) {
            if (claim.retiredAt !== undefined) continue;
            if (claim.evidence.some((e) => addedCheckSet.has(e.checkId))) {
              progressiveTouchedClaimIds.add(claim.id);
            }
          }
        }
      });

      if (!deletingProjects.has(projectId)) {
        emitChanged(projectId);
      }
    };

    let snap: { snapshotId: string; snapshotPath: string } | undefined = runOptions?.preCreatedSnapshot;
    let launched: V2LaunchedRun | undefined;
    let initialBeforeEval: EvaluatedProject | undefined;
    try {
      if (runOptions?.abortSignal?.aborted) {
        throw new ReadQueueCancelledError();
      }
      try {
        const initialProject = await readProject(projectDir);
        const initialHashes = await readOnDiskCheckHashes(projectDir, initialProject);
        initialBeforeEval = evaluateProject(initialProject, initialHashes);
      } catch {
        initialBeforeEval = undefined;
      }
      if (snap === undefined) {
        snap = await createRunSnapshot(projectDir, runToken, { runKind });
      }
      if (runOptions?.abortSignal?.aborted) {
        throw new ReadQueueCancelledError();
      }
      launched = await launcher({ onWorkerIngested });
      if (runOptions?.abortSignal?.aborted) {
        await launched.stop().catch(() => {});
        throw new ReadQueueCancelledError();
      }
      lastRunNoticeByProject.delete(projectId);
    } catch (err) {
      if (snap !== undefined) {
        await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
      }
      const wasCancelled = err instanceof ReadQueueCancelledError || runOptions?.abortSignal?.aborted === true;
      releaseOutermostRun(projectId, runToken, { allowDrain: wasCancelled });
      throw err;
    }

    let postMap = postProcessingRunsByProject.get(projectId);
    if (!postMap) {
      postMap = new Map();
      postProcessingRunsByProject.set(projectId, postMap);
    }
    postMap.set(launched.runId, {
      ...launched.report,
      ...(launched.report.workers !== undefined
        ? { workers: launched.report.workers.map((w) => ({ ...w })) }
        : {}),
    });

    const postAbortController = new AbortController();
    let abortMap = postProcessingAbortByProject.get(projectId);
    if (!abortMap) {
      abortMap = new Map();
      postProcessingAbortByProject.set(projectId, abortMap);
    }
    abortMap.set(launched.runId, postAbortController);

    void trackProjectOp(projectId, async () => {
      let snapshotSettled = false;
      let shouldAutoRecommend = false;
      let runStopped = false;
      const settleSnapshot = async (explicitFetchedFiles?: readonly string[]): Promise<boolean> => {
        if (snapshotSettled || snap === undefined || deletingProjects.has(projectId)) return false;
        snapshotSettled = true;
        if (scientistEditedDuringRunTokens.has(runToken)) {
          await discardUnfinalizedSnapshot(projectDir, snap.snapshotId).catch(() => {});
          return false;
        }
        const delta = await inspectRunDiskDelta(projectDir, snap.snapshotId);
        if (delta.consumed) return false;
        if (delta.hasDiskDelta) {
          await finalizeRunSnapshot(
            projectDir,
            snap.snapshotId,
            explicitFetchedFiles !== undefined ? { sessionFetchedFiles: explicitFetchedFiles } : undefined,
          );
          return true;
        } else {
          await discardUnfinalizedSnapshot(projectDir, snap.snapshotId);
          return false;
        }
      };

      try {
        const outcome = await launched.done;
        if (outcome.stopped) {
          runStopped = true;
        }
        if (deletingProjects.has(projectId)) return;

        const currentPost = postProcessingRunsByProject.get(projectId)?.get(launched.runId);
        if (currentPost) {
          currentPost.progress = "Applying results and robustness checks";
          delete currentPost.workers;
        }

        const sessionFetchedFiles = outcome.keptFetchedFiles ?? outcome.ingestion?.keptFetchedFiles ?? [];

        if (outcome.ingestion !== undefined && !outcome.stopped) {
          for (const id of outcome.ingestion.addedCheckIds) {
            progressiveAddedCheckIds.add(id);
          }
          const touchedClaimIds = new Set<string>(progressiveTouchedClaimIds);
          const newChangeIds = new Set(
            outcome.ingestion.addedChangeIds.filter((id) => !progressiveAppliedChangeIds.has(id)),
          );

          await withProjectLock(projectDir, async () => {
            if (deletingProjects.has(projectId)) return;
            const currentProject = await readProject(projectDir);
            const currentHashes = await readOnDiskCheckHashes(projectDir, currentProject);
            const currentEval = evaluateProject(currentProject, currentHashes);

            let updatedProject = currentProject;
            let projectMutated = false;
            if (newChangeIds.size > 0) {
              const applied = applyDirectRunPolicy(currentProject, currentEval, {
                onlyChangeIds: newChangeIds,
                newlyAddedCheckIds: progressiveAddedCheckIds,
              });
              if (
                applied.acceptedChangeIds.length > 0 ||
                applied.rejectedUnresolvedIds.length > 0 ||
                applied.rejectedPolicyIds.length > 0 ||
                applied.project !== currentProject
              ) {
                updatedProject = stampAcceptedNewClaimsWithQuestionId(applied.project, applied.acceptedChangeIds);
                projectMutated = true;
                for (const acceptedId of applied.acceptedChangeIds) {
                  const chg = updatedProject.trackedChanges.find((c) => c.id === acceptedId);
                  if (chg && (chg.kind === "add-claim" || chg.kind === "reword-claim")) {
                    touchedClaimIds.add(chg.claimId);
                  }
                }
              }
            }

            if (
              updatedProject.directionBrief?.status === "awaiting-user" &&
              updatedProject.claims.some((c) => c.retiredAt === undefined)
            ) {
              updatedProject = autoSkipOpenDirectionBrief(updatedProject, new Date().toISOString());
              projectMutated = true;
            }

            if (projectMutated) {
              await writeProject(projectDir, updatedProject);
              await writeDraftMarkdownFile(projectDir, updatedProject);
            }

            if (outcome.ingestion!.addedCheckIds.length > 0) {
              const addedCheckSet = new Set(outcome.ingestion!.addedCheckIds);
              for (const claim of updatedProject.claims) {
                if (claim.retiredAt !== undefined) continue;
                if (claim.evidence.some((e) => addedCheckSet.has(e.checkId))) {
                  touchedClaimIds.add(claim.id);
                }
              }
            }
          });

          if (
            !deletingProjects.has(projectId) &&
            !postAbortController.signal.aborted &&
            touchedClaimIds.size > 0 &&
            outcome.ranPreSynthesisRobustness !== true
          ) {
            await runAutoDeterministicRobustnessForClaims(
              projectId,
              projectDir,
              touchedClaimIds,
              postAbortController.signal,
            );
          }

          if (deletingProjects.has(projectId)) return;

          const finalProject = await readProject(projectDir);
          const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
          const finalEval = evaluateProject(finalProject, finalHashes);
          const finalDiff = computeBriefingDiff(outcome.ingestion.before, finalEval);

          await settleSnapshot(sessionFetchedFiles);

          lastBriefingByProject.set(projectId, finalDiff);
          const latestUndo = await getLatestUndoableSnapshot(projectDir).catch(() => undefined);
          const persisted = buildPersistedBriefing(outcome.ingestion.before, finalEval, finalDiff, {
            runId: outcome.runId,
            mode: "single-run",
            runLabel: launched.report.label,
            runsCompleted: Math.max(1, outcome.ingestion.executedCheckCount),
            undoAvailable: Boolean(latestUndo),
            ...(latestUndo !== undefined ? { snapshotId: latestUndo.snapshotId } : {}),
          });
          await writePersistedBriefing(projectDir, persisted).catch(() => {});
          lastRunSummaryByProject.set(
            projectId,
            formatCompactRunSummary(finalProject, finalEval, finalDiff, {
              mode: "single-run",
              runLabel: launched.report.label,
            }),
          );
        } else {
          if (outcome.searchSummary !== undefined && !outcome.stopped) {
            const kept = outcome.searchSummary.keptFetchedFiles.length;
            lastRunSummaryByProject.set(
              projectId,
              kept > 0
                ? `Found and kept ${kept} online ${kept === 1 ? "source" : "sources"}`
                : "Online search found no usable sources",
            );
          }
          // Even when stopped or errored, finalize Undo if partial mutations reached disk,
          // omitting sessionFetchedFiles when outcome.ingestion is absent so disk-added fetched files are detected.
          const snapshotHadDelta = await settleSnapshot(
            outcome.ingestion !== undefined ? sessionFetchedFiles : undefined,
          );

          const partialLanded =
            snapshotHadDelta ||
            progressiveAppliedChangeIds.size > 0 ||
            progressiveTouchedClaimIds.size > 0 ||
            (outcome.executedCheckCount ?? 0) > 0 ||
            (outcome.ingestion?.addedCheckIds.length ?? 0) > 0;
          const stoppedBeforeEval = outcome.ingestion?.before ?? initialBeforeEval;
          if (outcome.stopped && partialLanded && stoppedBeforeEval !== undefined && !deletingProjects.has(projectId)) {
            const finalProject = await readProject(projectDir);
            const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
            const finalEval = evaluateProject(finalProject, finalHashes);
            const finalDiff = computeBriefingDiff(stoppedBeforeEval, finalEval);
            lastBriefingByProject.set(projectId, finalDiff);
            const latestUndo = await getLatestUndoableSnapshot(projectDir).catch(() => undefined);
            const persisted = buildPersistedBriefing(stoppedBeforeEval, finalEval, finalDiff, {
              runId: outcome.runId,
              mode: "single-run",
              runLabel: launched.report.label,
              runsCompleted: Math.max(1, outcome.executedCheckCount ?? outcome.ingestion?.executedCheckCount ?? 0),
              stopReason: "stopped-by-user",
              undoAvailable: Boolean(latestUndo),
              ...(latestUndo !== undefined ? { snapshotId: latestUndo.snapshotId } : {}),
            });
            await writePersistedBriefing(projectDir, persisted).catch(() => {});
            lastRunSummaryByProject.set(
              projectId,
              formatCompactRunSummary(finalProject, finalEval, finalDiff, {
                mode: "single-run",
                runLabel: launched.report.label,
                stopReason: "stopped-by-user",
              }),
            );
          }
        }

        const runNotice = buildRunNotice(outcome);
        if (runNotice !== undefined) {
          lastRunNoticeByProject.set(projectId, runNotice);
        } else if (!outcome.stopped && !postAbortController.signal.aborted) {
          lastRunNoticeByProject.delete(projectId);
        }

        if (outcome.error !== undefined) {
          lastErrorByProject.set(projectId, outcome.error);
        } else if (!outcome.stopped && !postAbortController.signal.aborted) {
          lastErrorByProject.delete(projectId);
          if (
            runOptions?.suppressAutoRecommend !== true &&
            AUTO_RECOMMEND_TRIGGER_RUN_KINDS.has(runKind) &&
            !autopilot.readStatus(projectId).isRunning &&
            !deletingProjects.has(projectId)
          ) {
            shouldAutoRecommend = true;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Unhandled error processing v2 run outcome for project "${projectId}":`, error);
        lastErrorByProject.set(projectId, message);
        await settleSnapshot(undefined).catch(() => {});
      } finally {
        const wasStopped = runStopped || postAbortController.signal.aborted;
        const hasQueuedReads = hasQueuedReadSources(projectId);
        if (
          shouldAutoRecommend &&
          !hasQueuedReads &&
          !wasStopped &&
          !deletingProjects.has(projectId) &&
          !isClosed
        ) {
          await maybeStartAutoRecommendations(projectId, projectDir, undefined, scopedQuestionId);
        }
        const currentAbortMap = postProcessingAbortByProject.get(projectId);
        currentAbortMap?.delete(launched.runId);
        if (currentAbortMap && currentAbortMap.size === 0) {
          postProcessingAbortByProject.delete(projectId);
        }
        const currentMap = postProcessingRunsByProject.get(projectId);
        currentMap?.delete(launched.runId);
        if (currentMap && currentMap.size === 0) {
          postProcessingRunsByProject.delete(projectId);
        }
        // Stop handlers already cleared pre-Stop batches via cancelPendingReadQueue;
        // allowing drain here ensures an Add submitted AFTER Stop during teardown still runs.
        releaseOutermostRun(projectId, runToken, { allowDrain: true });
        if (!deletingProjects.has(projectId)) {
          emitChanged(projectId);
        }
      }
    }).catch(() => {});

    return launched;
  }

  async function launchDirectionGrillRun(
    projectId: string,
    projectDir: string,
    choice?: AgentProgramChoice,
    runOptions?: { reservedRunToken?: string; abortSignal?: AbortSignal },
  ): Promise<V2LaunchedRun> {
    const runToken = runOptions?.reservedRunToken ?? `dir-${randomBytes(4).toString("hex")}`;
    if (runOptions?.reservedRunToken === undefined) {
      assertAndReserveOutermostRun(projectId, runToken);
    }

    let launched: V2LaunchedRun;
    try {
      if (runOptions?.abortSignal?.aborted) {
        throw new ReadQueueCancelledError();
      }
      launched = await agentRunner.startDirectionRun(projectId, projectDir, {
        ...(choice !== undefined ? { choice } : {}),
        ...(runOptions?.abortSignal !== undefined ? { signal: runOptions.abortSignal } : {}),
      });
      if (runOptions?.abortSignal?.aborted) {
        await launched.stop().catch(() => {});
        throw new ReadQueueCancelledError();
      }
      lastRunNoticeByProject.delete(projectId);
    } catch (err) {
      const wasCancelled = err instanceof ReadQueueCancelledError || runOptions?.abortSignal?.aborted === true;
      releaseOutermostRun(projectId, runToken, { allowDrain: wasCancelled });
      throw err;
    }

    let postMap = postProcessingRunsByProject.get(projectId);
    if (!postMap) {
      postMap = new Map();
      postProcessingRunsByProject.set(projectId, postMap);
    }
    postMap.set(launched.runId, { ...launched.report });

    const settled = trackProjectOp(projectId, async () => {
      let handedOffToIntake = false;
      let runStopped = false;
      try {
        const outcome = await launched.done;
        if (outcome.stopped) {
          runStopped = true;
        }
        if (deletingProjects.has(projectId)) return;

        if (outcome.stopped || runOptions?.abortSignal?.aborted) {
          return;
        }

        const latestProject = await readProject(projectDir);
        if (runOptions?.abortSignal?.aborted) {
          return;
        }
        const briefStatus = outcome.directionBrief?.status ?? latestProject.directionBrief?.status;

        if (briefStatus === "skipped" && !latestProject.claims.some((c) => c.retiredAt === undefined)) {
          const currentMap = postProcessingRunsByProject.get(projectId);
          currentMap?.delete(launched.runId);
          if (currentMap && currentMap.size === 0) {
            postProcessingRunsByProject.delete(projectId);
          }
          if (activeDirectionGrillByProject.get(projectId)?.token === runToken) {
            activeDirectionGrillByProject.delete(projectId);
          }
          // Clear any scientist-edit taint accumulated during the direction grill so fallback intake gets a clean Undo snapshot.
          scientistEditedDuringRunTokens.delete(runToken);
          if (outcome.error !== undefined) {
            lastErrorByProject.set(projectId, DIRECTION_FALLBACK_ERROR);
          } else {
            lastErrorByProject.delete(projectId);
          }
          handedOffToIntake = true;
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "intake",
            ({ onWorkerIngested }) =>
              agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, {
                ...(runOptions?.abortSignal !== undefined ? { signal: runOptions.abortSignal } : {}),
                onWorkerIngested,
              }),
            {
              reservedRunToken: runToken,
              ...(runOptions?.abortSignal !== undefined ? { abortSignal: runOptions.abortSignal } : {}),
            },
          );
          return;
        }

        if (outcome.error !== undefined && briefStatus !== "awaiting-user") {
          lastErrorByProject.set(projectId, DIRECTION_FAILURE_ERROR);
        } else {
          lastErrorByProject.delete(projectId);
        }
      } catch (error) {
        if (error instanceof ReadQueueCancelledError || runOptions?.abortSignal?.aborted) {
          return;
        }
        console.error(`Unhandled error processing v2 direction grill for project "${projectId}":`, error);
        lastErrorByProject.set(projectId, DIRECTION_FAILURE_ERROR);
      } finally {
        if (activeDirectionGrillByProject.get(projectId)?.token === runToken) {
          activeDirectionGrillByProject.delete(projectId);
        }
        if (!handedOffToIntake) {
          const currentMap = postProcessingRunsByProject.get(projectId);
          currentMap?.delete(launched.runId);
          if (currentMap && currentMap.size === 0) {
            postProcessingRunsByProject.delete(projectId);
          }
          releaseOutermostRun(projectId, runToken, { allowDrain: true });
        }
        if (!deletingProjects.has(projectId)) {
          emitChanged(projectId);
        }
      }
    }).catch(() => {});

    activeDirectionGrillByProject.set(projectId, { token: runToken, launched, settled });
    return launched;
  }

  async function resolveBoardsReal(): Promise<string> {
    await mkdir(options.boardsFolder, { recursive: true });
    return realpath(options.boardsFolder);
  }

  async function assertNoProjectIdMismatch(projectId: string, projectDir: string): Promise<void> {
    const raw = await readFile(path.join(projectDir, PROJECT_FILE), "utf8").catch(() => undefined);
    if (raw === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== "string") return;
    const mismatch = detectProjectIdMismatch(projectId, parsed.id);
    if (mismatch !== undefined) {
      throw new V2HttpError(409, formatProjectIdMismatchMessage(mismatch));
    }
  }

  async function resolveProjectDir(
    projectId: string,
    opts?: { allowDeleting?: boolean; allowIdMismatch?: boolean },
  ): Promise<string> {
    if (!isValidId(projectId)) {
      throw new V2HttpError(400, `Invalid project ID "${projectId}".`);
    }
    if (!opts?.allowDeleting && deletingProjects.has(projectId)) {
      throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
    }
    const boardsReal = await resolveBoardsReal();
    const candidate = path.join(boardsReal, projectId);
    let dirStat;
    try {
      dirStat = await lstat(candidate);
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        throw new V2HttpError(404, `Project "${projectId}" not found.`);
      }
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new V2HttpError(404, `Project "${projectId}" not found.`);
    }
    const projectReal = await realpath(candidate);
    if (!projectReal.startsWith(boardsReal + path.sep)) {
      throw new V2HttpError(400, `Project "${projectId}" escapes boards directory.`);
    }
    const projectJsonStat = await lstat(path.join(projectReal, PROJECT_FILE)).catch(() => undefined);
    if (projectJsonStat === undefined || projectJsonStat.isSymbolicLink() || !projectJsonStat.isFile()) {
      throw new V2HttpError(404, `Project "${projectId}" not found.`);
    }
    if (opts?.allowIdMismatch !== true) {
      await assertNoProjectIdMismatch(projectId, projectReal);
    }
    return projectReal;
  }

  async function allocateProjectFolder(title: string): Promise<{ id: string; projectDir: string }> {
    const boardsReal = await resolveBoardsReal();
    const baseSlug = slugifyTitle(title);
    for (let attempt = 1; ; attempt += 1) {
      const candidateId = attempt === 1 ? baseSlug : `${baseSlug.slice(0, 56)}-${attempt}`;
      if (!isValidId(candidateId)) continue;
      const candidateDir = path.join(boardsReal, candidateId);
      try {
        await mkdir(candidateDir);
        return { id: candidateId, projectDir: await realpath(candidateDir) };
      } catch (err) {
        if (isErrnoWithCode(err, "EEXIST")) continue;
        throw err;
      }
    }
  }

  async function resolveProjectChoice(projectId: string, projectDir: string): Promise<AgentProgramChoice | undefined> {
    const cached = choiceByProject.get(projectId);
    if (cached !== undefined) return cached;
    const saved = await readSavedProjectChoice(projectDir);
    if (saved !== undefined) {
      choiceByProject.set(projectId, saved);
    }
    return saved;
  }

  async function buildProjectStateUncached(projectId: string, projectDir: string): Promise<V2ProjectStateResponse> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Capture revision BEFORE reading disk so a slow read can never stamp a newer revision onto stale data.
      const rev = getProjectRevision(projectId);
      const project = await readProject(projectDir);
      const [onDiskHashes, sources, savedChoice, figures, rawPersistedBriefing, latestUndo, searchState] =
        await Promise.all([
          readOnDiskCheckHashes(projectDir, project),
          inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] }),
          resolveProjectChoice(projectId, projectDir),
          collectFigures(projectId, projectDir, project),
          readPersistedBriefing(projectDir),
          getLatestUndoableSnapshot(projectDir),
          readSearchState(projectDir),
        ]);
      const evaluated = evaluateProject(project, onDiskHashes);
      const draftMarkdown = renderDraftMarkdown(evaluated);
      const activeRuns = listMergedActiveRuns(projectId);
      const autopilotStatus = autopilot.readStatus(projectId);
      const undoAvailable = Boolean(latestUndo);
      const persistedBriefing =
        rawPersistedBriefing !== undefined
          ? { ...rawPersistedBriefing, undoAvailable }
          : undefined;
      const lastBriefing =
        lastBriefingByProject.get(projectId) ?? autopilotStatus.lastBriefing ?? persistedBriefing?.diff;
      const lastError = lastErrorByProject.get(projectId);
      const lastRunNotice = lastRunNoticeByProject.get(projectId);
      const lastRunSummary =
        lastRunSummaryByProject.get(projectId) ??
        (persistedBriefing !== undefined
          ? formatCompactRunSummary(project, evaluated, persistedBriefing.diff, {
              mode: persistedBriefing.mode,
              elapsedMs: persistedBriefing.diff.elapsedMs,
              stopReason: persistedBriefing.stopReason,
            })
          : undefined);

      const questions = getNormalizedProjectQuestions(project);
      let staleQuestionAnswerIds: string[] = [];
      for (const q of questions) {
        if (isQuestionAnswerBasisStale(evaluated, q)) {
          staleQuestionAnswerIds.push(q.id);
        }
      }
      const foregroundActiveRuns = activeRuns.filter((r) => r.background !== true);
      if (foregroundActiveRuns.length > 0 || autopilotStatus.isRunning) {
        const hasProjectWideRun =
          autopilotStatus.isRunning || foregroundActiveRuns.some((r) => r.questionId === undefined);
        if (hasProjectWideRun) {
          staleQuestionAnswerIds = [];
        } else {
          const activeQuestionIds = new Set(
            foregroundActiveRuns
              .map((r) => r.questionId)
              .filter((id): id is string => typeof id === "string" && id.length > 0),
          );
          staleQuestionAnswerIds = staleQuestionAnswerIds.filter((qId) => !activeQuestionIds.has(qId));
        }
      }

      const filteredRecommendedSources = await filterRecommendationsAgainstLocalSources(
        projectDir,
        sources,
        searchState.recommendedSources,
        options.pdfToolsFolder,
      );
      if (getProjectRevision(projectId) !== rev && attempt < maxAttempts) {
        continue;
      }
      const idMismatch = detectProjectIdMismatch(projectId, project.id);
      const displayStatusCounts = countLiveClaimBuckets(evaluated.claims, project, evaluated.checkFreshness);
      const enrichedSources: V2SourceInfo[] = sources.map((src) => {
        const rec =
          project.sourceSamplingRecords !== undefined && Object.hasOwn(project.sourceSamplingRecords, src.name)
            ? project.sourceSamplingRecords[src.name]
            : undefined;
        return rec !== undefined ? { ...src, samplingRecord: rec } : src;
      });

      return {
        revision: rev,
        evaluated: stripRowFingerprintsFromEvaluated(evaluated),
        draftMarkdown,
        sources: enrichedSources,
        figures,
        activeRuns,
        autopilot: autopilotStatus,
        displayStatusCounts,
        ...(idMismatch !== undefined ? { idMismatch } : {}),
        ...(project.sourceSamplingRecords !== undefined && Object.keys(project.sourceSamplingRecords).length > 0
          ? { sourceSamplingRecords: project.sourceSamplingRecords }
          : {}),
        ...(lastBriefing !== undefined ? { lastBriefing } : {}),
        ...(persistedBriefing !== undefined ? { persistedBriefing } : {}),
        undoAvailable,
        guidance: project.guidance ?? [],
        ...(lastError !== undefined ? { lastError } : {}),
        ...(lastRunNotice !== undefined ? { lastRunNotice } : {}),
        ...(savedChoice !== undefined ? { agentProgramChoice: savedChoice } : {}),
        allowWebSearch: searchState.allowWebSearch,
        recentSearchAttempts: searchState.attempts.slice(-10),
        recommendedSources: filteredRecommendedSources,
        ...(project.overviewSummary !== undefined ? { overviewSummary: project.overviewSummary } : {}),
        ...(project.suggestedQuestions !== undefined ? { suggestedQuestions: project.suggestedQuestions } : {}),
        ...(project.directionBrief !== undefined ? { directionBrief: project.directionBrief } : {}),
        ...(project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
        questions,
        staleQuestionAnswerIds,
        ...(project.questionSuggestion !== undefined ? { questionSuggestion: project.questionSuggestion } : {}),
        ...(project.previousQuestion !== undefined ? { previousQuestion: project.previousQuestion } : {}),
        ...(lastRunSummary !== undefined ? { lastRunSummary } : {}),
      };
    }

    // Unreachable, satisfies TypeScript return analysis.
    throw new V2HttpError(500, "Failed to read consistent project state.");
  }

  function buildProjectState(projectId: string, projectDir: string): Promise<V2ProjectStateResponse> {
    const rev = getProjectRevision(projectId);
    const existing = inFlightStateBuildByProject.get(projectId);
    if (existing !== undefined && existing.rev === rev) {
      return existing.promise;
    }
    const promise = buildProjectStateUncached(projectId, projectDir);
    inFlightStateBuildByProject.set(projectId, { rev, promise });
    const cleanup = () => {
      if (inFlightStateBuildByProject.get(projectId)?.promise === promise) {
        inFlightStateBuildByProject.delete(projectId);
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async function listProjects(): Promise<V2ProjectSummary[]> {
    const boardsReal = await resolveBoardsReal();
    const entries = await readdir(boardsReal, { withFileTypes: true });
    const candidateEntries = entries.filter(
      (entry) => entry.isDirectory() && !entry.isSymbolicLink() && isValidId(entry.name),
    );

    const settled = await runWithConcurrency(
      candidateEntries,
      8,
      async (entry): Promise<V2ProjectSummary | undefined> => {
        const projectDir = path.join(boardsReal, entry.name);
        const [hasProjectJson, hasClaimsJson] = await Promise.all([
          lstat(path.join(projectDir, PROJECT_FILE)).then(
            (s) => !s.isSymbolicLink() && s.isFile(),
            () => false,
          ),
          lstat(path.join(projectDir, CLAIMS_FILE)).then(
            (s) => !s.isSymbolicLink() && s.isFile(),
            () => false,
          ),
        ]);
        if (!hasProjectJson && !hasClaimsJson) return undefined;

        try {
          const project = await readProject(projectDir);
          const [onDiskHashes, sourceCount] = await Promise.all([
            readOnDiskCheckHashes(projectDir, project),
            countSourcesQuick(projectDir),
          ]);
          const evaluated = evaluateProject(project, onDiskHashes);
          const liveClaims = evaluated.claims.filter((c) => c.claim.retiredAt === undefined);
          const statusCounts = makeEmptyStatusCounts();
          let findingCount = 0;
          for (const claim of liveClaims) {
            statusCounts[claim.primaryStatus] = (statusCounts[claim.primaryStatus] ?? 0) + 1;
            if (!isHypothesisClaim(claim, project.checks, evaluated.checkFreshness)) {
              findingCount += 1;
            }
          }
          const displayStatusCounts = countLiveClaimBuckets(evaluated.claims, project, evaluated.checkFreshness);
          const idMismatch = detectProjectIdMismatch(entry.name, project.id);
          const hasActiveRun =
            listMergedActiveRuns(entry.name).length > 0 || autopilot.readStatus(entry.name).isRunning;
          const liveTextOptions = { checkFreshness: evaluated.checkFreshness };
          return {
            id: entry.name,
            title: resolveTextWithLiveValues(project.title, project.checks, liveTextOptions),
            question: resolveTextWithLiveValues(project.question, project.checks, liveTextOptions),
            claimCount: liveClaims.length,
            findingCount,
            statusCounts,
            displayStatusCounts,
            ...(idMismatch !== undefined ? { idMismatch } : {}),
            pendingChangeCount: evaluated.pendingChanges.length,
            sourceCount,
            hasActiveRun,
            updatedAt: project.updatedAt,
          };
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          console.warn(`Unreadable v2 project folder "${entry.name}":`, errorMessage);
          const dirStat = await lstat(projectDir).catch(() => undefined);
          const updatedAt = dirStat ? dirStat.mtime.toISOString() : new Date(0).toISOString();
          return {
            id: entry.name,
            title: entry.name,
            question: "",
            claimCount: 0,
            findingCount: 0,
            statusCounts: makeEmptyStatusCounts(),
            displayStatusCounts: createEmptyDisplayStatusCounts(),
            pendingChangeCount: 0,
            sourceCount: 0,
            hasActiveRun: false,
            updatedAt,
            loadError: errorMessage,
          };
        }
      },
    );

    const summaries: V2ProjectSummary[] = [];
    for (const outcome of settled) {
      if (outcome.status === "fulfilled" && outcome.value !== undefined) {
        summaries.push(outcome.value);
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  async function handleCreateProject(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request);
    if (!isPlainObject(body)) {
      throw new V2HttpError(400, "Creating a project requires a JSON object.");
    }
    const rawTitle = body.title;
    if (typeof rawTitle !== "string" || rawTitle.trim() === "") {
      throw new V2HttpError(400, "Project title must be a non-empty string.");
    }
    const title = rawTitle.trim();
    const rawQuestion = body.question;
    if (rawQuestion !== undefined && typeof rawQuestion !== "string") {
      throw new V2HttpError(400, "Project question must be a string.");
    }
    const question = typeof rawQuestion === "string" ? rawQuestion.trim() : "";
    const rawScopeNotes = body.scopeNotes;
    if (rawScopeNotes !== undefined && typeof rawScopeNotes !== "string") {
      throw new V2HttpError(400, "Project scopeNotes must be a string.");
    }
    const scopeNotes = typeof rawScopeNotes === "string" ? rawScopeNotes.trim() : "";

    const rawSourcePaths = body.sourcePaths;
    if (rawSourcePaths !== undefined && !Array.isArray(rawSourcePaths)) {
      throw new V2HttpError(400, "sourcePaths must be an array of file paths.");
    }
    const validatedSources = await validateExternalSourcePaths((rawSourcePaths ?? []) as string[]);

    const rawStartIntake = body.startIntake;
    if (rawStartIntake !== undefined && typeof rawStartIntake !== "boolean") {
      throw new V2HttpError(400, "startIntake must be a boolean.");
    }
    const rawSkipDirectionGrill = body.skipDirectionGrill;
    if (rawSkipDirectionGrill !== undefined && typeof rawSkipDirectionGrill !== "boolean") {
      throw new V2HttpError(400, "skipDirectionGrill must be a boolean.");
    }
    const rawAllowWebSearch = body.allowWebSearch;
    if (rawAllowWebSearch !== undefined && typeof rawAllowWebSearch !== "boolean") {
      throw new V2HttpError(400, "allowWebSearch must be a boolean.");
    }
    const choice =
      body.choice !== undefined ? validateAgentProgramChoice(body.choice, options.agentPrograms) : undefined;

    const req: V2CreateProjectRequest = {
      title,
      question,
      scopeNotes,
      ...(validatedSources.length > 0 ? { sourcePaths: validatedSources.map((s) => s.absPath) } : {}),
      ...(choice !== undefined ? { choice } : {}),
      ...(rawStartIntake !== undefined ? { startIntake: rawStartIntake } : {}),
      ...(rawSkipDirectionGrill !== undefined ? { skipDirectionGrill: rawSkipDirectionGrill } : {}),
      ...(rawAllowWebSearch !== undefined ? { allowWebSearch: rawAllowWebSearch } : {}),
    };

    const { id, projectDir } = await allocateProjectFolder(req.title);
    let copied: string[] = [];
    try {
      const project = await createProjectFolder(projectDir, {
        id,
        title: req.title,
        question,
        scopeNotes,
      });
      copied = await copyValidatedSourcesIntoProject(projectDir, validatedSources);
      await writeDraftMarkdownFile(projectDir, project);
      if (typeof rawAllowWebSearch === "boolean") {
        await setAllowWebSearch(projectDir, rawAllowWebSearch);
      }
      mutationRevisionByProject.set(id, 1);
      if (choice !== undefined) {
        choiceByProject.set(id, choice);
        await writeSavedProjectChoice(projectDir, choice);
        await options.writeLastAgentProgramChoice?.(choice).catch(() => {});
      }
    } catch (err) {
      await rm(projectDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    try {
      if (req.startIntake !== false && copied.length > 0) {
        if (req.skipDirectionGrill === true) {
          await launchTrackedUserRun(id, projectDir, "intake", ({ onWorkerIngested }) =>
            agentRunner.startOrchestratedIntakeRun(id, projectDir, choice, { onWorkerIngested }),
          );
        } else {
          await launchDirectionGrillRun(id, projectDir, choice);
        }
      } else if (copied.length === 0 && question.length > 0 && rawAllowWebSearch === true) {
        await maybeStartAutoRecommendations(id, projectDir, choice);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastErrorByProject.set(id, message);
      emitChanged(id);
    }

    const state = await buildProjectState(id, projectDir);
    sendJson(response, state, 201);
  }

  async function handleDeleteProject(projectId: string, response: ServerResponse): Promise<void> {
    if (!isValidId(projectId)) {
      throw new V2HttpError(400, `Invalid project ID "${projectId}".`);
    }
    if (deletingProjects.has(projectId)) {
      throw new V2HttpError(409, `Project "${projectId}" is already being deleted.`);
    }
    // Mark deleting FIRST before any await so new mutations are immediately rejected with 409.
    deletingProjects.add(projectId);
    try {
      const projectDir = await resolveProjectDir(projectId, { allowDeleting: true });
      const boardsReal = await resolveBoardsReal();

      for (const conn of [...activeSseConnections]) {
        if (conn.projectId === projectId) {
          conn.close();
        }
      }

      abortProjectPostProcessing(projectId);
      abortProjectRecommendationDownloads(projectId, "project-deleted");
      clearThrottledEmit(projectId);
      await Promise.allSettled([autopilot.stop(projectId), agentRunner.stopProjectRuns(projectId)]);

      // Drain all tracked in-flight project operations before acquiring the lock and removing files.
      while (true) {
        const activeOps = inFlightOpsByProject.get(projectId);
        if (!activeOps || activeOps.size === 0) break;
        await Promise.allSettled(Array.from(activeOps));
      }

      await withProjectLock(projectDir, async () => {
        const info = await lstat(projectDir);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new V2HttpError(400, `Project "${projectId}" is not a regular directory.`);
        }
        const verifiedReal = await realpath(projectDir);
        if (!verifiedReal.startsWith(boardsReal + path.sep)) {
          throw new V2HttpError(400, `Project "${projectId}" escapes boards directory.`);
        }
        await rm(verifiedReal, { recursive: true, force: true });
        autopilot.clearProject(projectId);
        agentRunner.clearProject(projectId);
        lastBriefingByProject.delete(projectId);
        lastRunSummaryByProject.delete(projectId);
        lastErrorByProject.delete(projectId);
        lastRunNoticeByProject.delete(projectId);
        lastAutoRecommendFingerprintByProject.delete(projectId);
        choiceByProject.delete(projectId);
        postProcessingRunsByProject.delete(projectId);
        postProcessingAbortByProject.delete(projectId);
        recommendationDownloadAbortByProject.delete(projectId);
        inFlightStateBuildByProject.delete(projectId);
        lastProgressBroadcastAtByProject.delete(projectId);
        lastRunnerSignatureByProject.delete(projectId);
        activeDirectionGrillByProject.delete(projectId);
        queuedReadSourcesByProject.delete(projectId);
        readQueueEpochByProject.delete(projectId);
        readQueueAbortByProject.get(projectId)?.abort("project-deleted");
        readQueueAbortByProject.delete(projectId);
        const activeToken = activeOutermostRunByProject.get(projectId);
        if (activeToken !== undefined) {
          scientistEditedDuringRunTokens.delete(activeToken);
          activeOutermostRunByProject.delete(projectId);
        }
        mutationRevisionByProject.delete(projectId);
      });

      emitChanged(projectId, { bump: false });
    } finally {
      deletingProjects.delete(projectId);
    }
    response.writeHead(204, API_HEADERS);
    response.end();
  }

  async function handleUpdateMeta(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Updating metadata requires a JSON object.");
      }
      const patch = body as V2UpdateMetaRequest;

      let nextChoice: AgentProgramChoice | undefined;
      if (patch.choice !== undefined) {
        nextChoice = validateAgentProgramChoice(patch.choice, options.agentPrograms);
      }

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);

        let title = project.title;
        if (patch.title !== undefined) {
          if (typeof patch.title !== "string" || patch.title.trim() === "") {
            throw new V2HttpError(400, "Project title must be a non-empty string.");
          }
          title = patch.title.trim();
        }

        let question = project.question;
        if (patch.question !== undefined) {
          if (typeof patch.question !== "string" || patch.question.trim() === "") {
            throw new V2HttpError(400, "Project question must be a non-empty string.");
          }
          question = patch.question.trim();
        }

        let scopeNotes = project.scopeNotes;
        if (patch.scopeNotes !== undefined) {
          if (typeof patch.scopeNotes !== "string") {
            throw new V2HttpError(400, "scopeNotes must be a string.");
          }
          scopeNotes = patch.scopeNotes;
        }

        let requireBreakItForReplication = project.requireBreakItForReplication;
        if (patch.requireBreakItForReplication !== undefined) {
          if (typeof patch.requireBreakItForReplication !== "boolean") {
            throw new V2HttpError(400, "requireBreakItForReplication must be a boolean.");
          }
          requireBreakItForReplication = patch.requireBreakItForReplication;
        }

        const questionChanged = question !== project.question;
        if (questionChanged && hasForegroundRunActive(projectId)) {
          throw new V2HttpError(
            409,
            "Cannot change the research question while a run is in progress. Stop the run first.",
          );
        }
        const metaChanged =
          title !== project.title ||
          question !== project.question ||
          scopeNotes !== project.scopeNotes ||
          requireBreakItForReplication !== project.requireBreakItForReplication;
        if (metaChanged) {
          const manualQuestionEdit = patch.question !== undefined;
          const now = new Date().toISOString();
          const {
            answerSummary: _droppedAnswer,
            questionSuggestion: _droppedQuestionSuggestion,
            previousQuestion: _droppedPreviousQuestion,
            questions: existingQuestions,
            ...metaBase
          } = project;
          let nextQuestions = existingQuestions;
          if (nextQuestions !== undefined && nextQuestions.length > 0 && manualQuestionEdit) {
            const q1 = nextQuestions[0]!;
            const {
              previousQuestion: _q1Prev,
              answerSummary: q1Ans,
              answerBasis: q1Basis,
              ...q1Base
            } = q1;
            nextQuestions = [
              {
                ...q1Base,
                text: question,
                ...(!questionChanged && q1Ans !== undefined ? { answerSummary: q1Ans } : {}),
                ...(!questionChanged && q1Basis !== undefined ? { answerBasis: q1Basis } : {}),
                updatedAt: now,
              },
              ...nextQuestions.slice(1),
            ];
          }
          const updatedProject: DraftProject = {
            ...metaBase,
            ...(nextQuestions !== undefined && nextQuestions.length > 0 ? { questions: nextQuestions } : {}),
            ...(!manualQuestionEdit && project.previousQuestion !== undefined
              ? { previousQuestion: project.previousQuestion }
              : {}),
            ...(!questionChanged && project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
            ...(!questionChanged && project.questionSuggestion !== undefined
              ? { questionSuggestion: project.questionSuggestion }
              : {}),
            title,
            question,
            scopeNotes,
            requireBreakItForReplication,
            updatedAt: now,
          };
          await writeProject(projectDir, updatedProject);
          await invalidateUndoForScientistEdit(projectId, projectDir);
          await writeDraftMarkdownFile(projectDir, updatedProject);
        }

        if (nextChoice !== undefined) {
          choiceByProject.set(projectId, nextChoice);
          await writeSavedProjectChoice(projectDir, nextChoice);
        }
        bumpProjectRevision(projectId);
      });

      if (nextChoice !== undefined) {
        await options.writeLastAgentProgramChoice?.(nextChoice).catch(() => {});
      }

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleAddSources(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body) || !Array.isArray(body.sourcePaths) || body.sourcePaths.length === 0) {
        throw new V2HttpError(400, "Adding sources requires a non-empty sourcePaths array.");
      }
      const validated = await validateExternalSourcePaths(body.sourcePaths as string[]);

      let addedFiles: string[] = [];
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        addedFiles = await copyValidatedSourcesIntoProject(projectDir, validated);
        const project = await readProject(projectDir);
        const updatedProject: DraftProject = { ...project, updatedAt: new Date().toISOString() };
        await writeProject(projectDir, updatedProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { ...state, addedFiles });
    });
  }

  async function handleStartIntake(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Request body must be a JSON object.");
      }
      const choice =
        body.choice !== undefined
          ? validateAgentProgramChoice(body.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      lastErrorByProject.delete(projectId);
      await launchTrackedUserRun(projectId, projectDir, "intake", ({ onWorkerIngested }) =>
        agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, { onWorkerIngested }),
      );
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleAddClaim(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Adding a claim requires a JSON object.");
      }
      const req = body as Partial<V2AddClaimRequest>;
      if (typeof req.text !== "string" || req.text.trim() === "") {
        throw new V2HttpError(400, "Claim text must be a non-empty string.");
      }
      let competingGroupId: string | undefined;
      if (req.competingGroupId !== undefined) {
        if (typeof req.competingGroupId !== "string") {
          throw new V2HttpError(400, "competingGroupId must be a string.");
        }
        const trimmedGroup = req.competingGroupId.trim();
        if (trimmedGroup.length > 0) {
          if (!isValidId(trimmedGroup)) {
            throw new V2HttpError(400, `Invalid competingGroupId "${trimmedGroup}".`);
          }
          competingGroupId = trimmedGroup;
        }
      }

      let plannedTests: PlannedTest[] | undefined;
      if (req.plannedTests !== undefined) {
        try {
          const sanitized = sanitizePlannedTests(req.plannedTests, "plannedTests");
          if (sanitized.length > 0) {
            plannedTests = sanitized;
          }
        } catch (err) {
          throw new V2HttpError(400, err instanceof Error ? err.message : "Invalid plannedTests.");
        }
      }

      let relatedClaimIds: string[] | undefined;
      if (req.relatedClaimIds !== undefined) {
        if (!Array.isArray(req.relatedClaimIds)) {
          throw new V2HttpError(400, "relatedClaimIds must be an array of claim IDs.");
        }
        const seenRelated = new Set<string>();
        const parsedRelated: string[] = [];
        for (const rawId of req.relatedClaimIds) {
          if (typeof rawId !== "string" || !isValidId(rawId.trim())) {
            throw new V2HttpError(400, `Invalid relatedClaimIds entry "${String(rawId)}".`);
          }
          const trimmedId = rawId.trim();
          if (!seenRelated.has(trimmedId)) {
            seenRelated.add(trimmedId);
            parsedRelated.push(trimmedId);
          }
        }
        if (parsedRelated.length > 0) {
          relatedClaimIds = parsedRelated;
        }
      }

      let requestedQuestionId: string | undefined;
      if (req.questionId !== undefined) {
        if (typeof req.questionId !== "string" || !isValidId(req.questionId.trim())) {
          throw new V2HttpError(400, `Invalid questionId "${String(req.questionId)}".`);
        }
        requestedQuestionId = req.questionId.trim();
      }

      const trimmedText = req.text.trim();
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const normalizedQuestions = getNormalizedProjectQuestions(project);
        let targetQuestionId: string | undefined;
        if (requestedQuestionId !== undefined) {
          if (!normalizedQuestions.some((q) => q.id === requestedQuestionId)) {
            throw new V2HttpError(404, `Question "${requestedQuestionId}" not found.`);
          }
          targetQuestionId = requestedQuestionId;
        } else if (normalizedQuestions.length > 0) {
          targetQuestionId = normalizedQuestions[0]!.id;
        }
        if (relatedClaimIds !== undefined) {
          const liveClaimIds = new Set(project.claims.filter((c) => c.retiredAt === undefined).map((c) => c.id));
          for (const relId of relatedClaimIds) {
            if (!liveClaimIds.has(relId)) {
              throw new V2HttpError(400, `Related claim "${relId}" does not exist or is retired.`);
            }
          }
        }
        const now = new Date().toISOString();
        const claimId = generateNextClaimId(project);
        const newClaim: Claim = {
          id: claimId,
          text: trimmedText,
          evidence: [],
          ...(targetQuestionId !== undefined ? { questionIds: [targetQuestionId] } : {}),
          ...(competingGroupId !== undefined ? { competingGroupId } : {}),
          ...(plannedTests !== undefined ? { plannedTests } : {}),
          ...(relatedClaimIds !== undefined ? { relatedClaimIds } : {}),
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        };
        validateClaim(newClaim);

        const updatedProject: DraftProject = autoSkipOpenDirectionBrief(
          {
            ...project,
            claims: [...project.claims, newClaim],
            updatedAt: now,
          },
          now,
        );
        await writeProject(projectDir, updatedProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir), 201);
    });
  }

  async function handleEditClaim(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Editing a claim requires a JSON object.");
      }
      const req = body as Partial<V2EditClaimRequest>;
      let trimmedText: string | undefined;
      if (req.text !== undefined) {
        if (typeof req.text !== "string" || req.text.trim() === "") {
          throw new V2HttpError(400, "Claim text must be a non-empty string.");
        }
        trimmedText = req.text.trim();
      }

      let parsedCompetingGroup: { provided: false } | { provided: true; value: string | undefined } = {
        provided: false,
      };
      if (req.competingGroupId === null) {
        parsedCompetingGroup = { provided: true, value: undefined };
      } else if (req.competingGroupId !== undefined) {
        if (typeof req.competingGroupId !== "string") {
          throw new V2HttpError(400, "competingGroupId must be a string or null.");
        }
        const trimmedGroup = req.competingGroupId.trim();
        if (trimmedGroup.length === 0) {
          parsedCompetingGroup = { provided: true, value: undefined };
        } else {
          if (!isValidId(trimmedGroup)) {
            throw new V2HttpError(400, `Invalid competingGroupId "${trimmedGroup}".`);
          }
          parsedCompetingGroup = { provided: true, value: trimmedGroup };
        }
      }

      let parsedPlannedTests: { provided: false } | { provided: true; value: PlannedTest[] | undefined } = {
        provided: false,
      };
      if (req.plannedTests === null) {
        parsedPlannedTests = { provided: true, value: undefined };
      } else if (req.plannedTests !== undefined) {
        try {
          const sanitized = sanitizePlannedTests(req.plannedTests, "plannedTests");
          parsedPlannedTests = { provided: true, value: sanitized.length > 0 ? sanitized : undefined };
        } catch (err) {
          throw new V2HttpError(400, err instanceof Error ? err.message : "Invalid plannedTests.");
        }
      }

      let parsedRelatedClaimIds: { provided: false } | { provided: true; value: string[] | undefined } = {
        provided: false,
      };
      if (req.relatedClaimIds === null) {
        parsedRelatedClaimIds = { provided: true, value: undefined };
      } else if (req.relatedClaimIds !== undefined) {
        if (!Array.isArray(req.relatedClaimIds)) {
          throw new V2HttpError(400, "relatedClaimIds must be an array of claim IDs or null.");
        }
        const seenRelated = new Set<string>();
        const parsedRelated: string[] = [];
        for (const rawId of req.relatedClaimIds) {
          if (typeof rawId !== "string" || !isValidId(rawId.trim())) {
            throw new V2HttpError(400, `Invalid relatedClaimIds entry "${String(rawId)}".`);
          }
          const trimmedId = rawId.trim();
          if (trimmedId === claimId) {
            throw new V2HttpError(400, `Claim "${claimId}" cannot link to itself in relatedClaimIds.`);
          }
          if (!seenRelated.has(trimmedId)) {
            seenRelated.add(trimmedId);
            parsedRelated.push(trimmedId);
          }
        }
        parsedRelatedClaimIds = { provided: true, value: parsedRelated.length > 0 ? parsedRelated : undefined };
      }

      if (
        trimmedText === undefined &&
        !parsedCompetingGroup.provided &&
        !parsedPlannedTests.provided &&
        !parsedRelatedClaimIds.provided
      ) {
        throw new V2HttpError(400, "Editing a claim requires text, competingGroupId, plannedTests, or relatedClaimIds.");
      }

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const existing = project.claims.find((c) => c.id === claimId);
        if (!existing) {
          throw new V2HttpError(404, `Claim "${claimId}" not found.`);
        }
        if (existing.retiredAt !== undefined) {
          throw new V2HttpError(409, `Cannot edit retired claim "${claimId}".`);
        }
        if (parsedRelatedClaimIds.provided && parsedRelatedClaimIds.value !== undefined) {
          const liveClaimIds = new Set(project.claims.filter((c) => c.retiredAt === undefined).map((c) => c.id));
          for (const relId of parsedRelatedClaimIds.value) {
            if (!liveClaimIds.has(relId)) {
              throw new V2HttpError(400, `Related claim "${relId}" does not exist or is retired.`);
            }
          }
        }

        let nextCompetingGroupId = parsedCompetingGroup.provided
          ? parsedCompetingGroup.value
          : existing.competingGroupId;
        const nextPlannedTests = parsedPlannedTests.provided ? parsedPlannedTests.value : existing.plannedTests;
        let nextExplainsClaimId = existing.explainsClaimId;
        let nextRelatedClaimIds = existing.relatedClaimIds;
        if (parsedRelatedClaimIds.provided) {
          const requestedLinkedIds = parsedRelatedClaimIds.value ?? [];
          if (existing.explainsClaimId !== undefined) {
            if (requestedLinkedIds.includes(existing.explainsClaimId)) {
              // Keep legacy explainsClaimId intact and store only additional linked findings in relatedClaimIds.
              const additional = requestedLinkedIds.filter((id) => id !== existing.explainsClaimId);
              nextRelatedClaimIds = additional.length > 0 ? additional : undefined;
            } else {
              // User explicitly unlinked the finding previously stored in explainsClaimId.
              // Also clear any implicit causal rival competingGroupId so the group never mixes
              // causal explanations with non-explanation claims.
              nextExplainsClaimId = undefined;
              if (!parsedCompetingGroup.provided) {
                nextCompetingGroupId = undefined;
              }
              nextRelatedClaimIds = requestedLinkedIds.length > 0 ? requestedLinkedIds : undefined;
            }
          } else {
            nextRelatedClaimIds = requestedLinkedIds.length > 0 ? requestedLinkedIds : undefined;
          }
        }

        const now = new Date().toISOString();
        const textChanged = trimmedText !== undefined && trimmedText !== existing.text;
        const substantiveTextChanged =
          trimmedText !== undefined && isSubstantiveClaimTextChange(existing.text, trimmedText);
        const hasCompletedEvidence = existing.evidence.some((link) => {
          const linkedCheck = Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined;
          return (
            linkedCheck !== undefined &&
            linkedCheck.verdict !== "failed" &&
            (linkedCheck.kind === "passage" || linkedCheck.lastRun !== undefined || linkedCheck.result !== undefined)
          );
        });
        const markWordingEditedAfterEvidence = substantiveTextChanged && hasCompletedEvidence;
        const metadataOnlyEdit =
          (parsedPlannedTests.provided || parsedRelatedClaimIds.provided) &&
          !textChanged &&
          !parsedCompetingGroup.provided;
        // Hand-editing claim text or competing group confirms it as scientist-owned so Full Auto will never overwrite
        // or retire it; editing ONLY plannedTests or relatedClaimIds preserves authoredBy and reviewState so Hypotheses aren't auto-pinned.
        const {
          competingGroupId: _droppedGroup,
          plannedTests: _droppedPlannedTests,
          explainsClaimId: _droppedExplainsClaimId,
          relatedClaimIds: _droppedRelatedClaimIds,
          reviewState: existingReviewState,
          textEditedAfterEvidenceAt: existingTextEditedAfterEvidenceAt,
          wordingConfirmedBasis: existingWordingConfirmedBasis,
          ...existingBase
        } = existing;
        const editedClaim: Claim = {
          ...existingBase,
          text: trimmedText ?? existing.text,
          ...(nextCompetingGroupId !== undefined ? { competingGroupId: nextCompetingGroupId } : {}),
          ...(nextPlannedTests !== undefined ? { plannedTests: nextPlannedTests } : {}),
          ...(nextExplainsClaimId !== undefined ? { explainsClaimId: nextExplainsClaimId } : {}),
          ...(nextRelatedClaimIds !== undefined ? { relatedClaimIds: nextRelatedClaimIds } : {}),
          ...(metadataOnlyEdit && existingReviewState !== undefined ? { reviewState: existingReviewState } : {}),
          ...(markWordingEditedAfterEvidence
            ? { textEditedAfterEvidenceAt: now }
            : {
                ...(existingTextEditedAfterEvidenceAt !== undefined
                  ? { textEditedAfterEvidenceAt: existingTextEditedAfterEvidenceAt }
                  : {}),
                ...(existingWordingConfirmedBasis !== undefined
                  ? { wordingConfirmedBasis: existingWordingConfirmedBasis }
                  : {}),
              }),
          authoredBy: metadataOnlyEdit ? existing.authoredBy : { actor: "scientist" },
          updatedAt: now,
        };
        validateClaim(editedClaim);

        let updatedProject: DraftProject = {
          ...project,
          claims: project.claims.map((c) => (c.id === claimId ? editedClaim : c)),
          updatedAt: now,
        };
        if (substantiveTextChanged) {
          const normalizedQuestions = getNormalizedProjectQuestions(updatedProject);
          const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
          const affectedQuestionIds = new Set(getClaimQuestionIds(editedClaim, primaryQuestionId));
          updatedProject = markQuestionsAnswerStale(updatedProject, affectedQuestionIds, "edited", now);
        }
        await writeProject(projectDir, updatedProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleReadCheckDetail(
    projectId: string,
    checkId: string,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(checkId)) {
      throw new V2HttpError(400, `Invalid check ID "${checkId}".`);
    }
    const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
    const project = await readProject(projectDir);
    const check = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    if (!check) {
      throw new V2HttpError(404, `Check "${checkId}" not found.`);
    }

    let script: string | undefined;
    let params: Record<string, unknown> | undefined;
    let figureUrl: string | undefined;

    if (check.kind === "data") {
      const scriptRel = check.scriptPath ?? `${CHECKS_DIR}/${checkId}/${DEFAULT_SCRIPT_FILE}`;
      try {
        const scriptFull = await resolveStrictFileInside(projectDir, scriptRel, "scriptPath");
        script = await readFile(scriptFull, "utf8");
      } catch (err) {
        if (!(err instanceof V2HttpError && err.status === 404)) throw err;
      }
      try {
        params = await readCheckParams(projectDir, checkId);
      } catch (err) {
        if (!isErrnoWithCode(err, "ENOENT")) throw err;
      }
      if (check.result?.figurePath) {
        figureUrl = buildFigureUrl(projectId, checkId, await computeFigureCacheKey(projectDir, check));
      }
    } else if (check.passage?.cropPath) {
      figureUrl = buildFigureUrl(projectId, checkId, await computeFigureCacheKey(projectDir, check));
    }

    const detail: V2CheckDetailResponse = {
      check: stripCheckRowFingerprints(check),
      ...(script !== undefined ? { script } : {}),
      ...(params !== undefined ? { params } : {}),
      ...(check.result !== undefined ? { result: check.result } : {}),
      ...(figureUrl !== undefined ? { figureUrl } : {}),
    };
    sendJson(response, detail);
  }

  async function handleServeCheckFigure(
    projectId: string,
    checkId: string,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(checkId)) {
      throw new V2HttpError(400, `Invalid check ID "${checkId}".`);
    }
    const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
    const project = await readProject(projectDir);
    const check: Check | undefined = Object.hasOwn(project.checks, checkId) ? project.checks[checkId] : undefined;
    if (!check) {
      throw new V2HttpError(404, `Check "${checkId}" not found.`);
    }

    let figureFullPath: string;
    if (check.kind === "data" && check.result?.figurePath) {
      const outRel = assertSafeRelativePath(check.outDir ?? `${CHECKS_DIR}/${checkId}/${DEFAULT_OUT_DIR}`, "outDir");
      if (!outRel.startsWith(`${CHECKS_DIR}/${checkId}/`)) {
        throw new V2HttpError(400, "Invalid check outDir.");
      }
      const outDirFull = await resolveSafeProjectPath(projectDir, outRel, "outDir");
      figureFullPath = await resolveStrictFileInside(outDirFull, check.result.figurePath, "figurePath");
    } else if (check.kind === "passage" && check.passage?.cropPath) {
      figureFullPath = await resolveStrictFileInside(projectDir, check.passage.cropPath, "cropPath");
    } else {
      throw new V2HttpError(404, `Check "${checkId}" has no figure.`);
    }

    const ext = path.extname(figureFullPath).toLowerCase();
    const contentType = FIGURE_CONTENT_TYPES[ext];
    if (!contentType) {
      throw new V2HttpError(400, `Unsupported figure file type "${ext}".`);
    }

    const bytes = await readFile(figureFullPath);
    response.writeHead(200, {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "no-store",
    });
    response.end(bytes);
  }

  async function handleUpdateCheckParams(
    projectId: string,
    checkId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(checkId)) {
      throw new V2HttpError(400, `Invalid check ID "${checkId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body) || !isPlainObject(body.paramsPatch)) {
        throw new V2HttpError(400, "Updating check parameters requires a paramsPatch object.");
      }
      const req = body as unknown as V2UpdateParamsRequest;
      const project = await readProject(projectDir);
      if (!Object.hasOwn(project.checks, checkId)) {
        throw new V2HttpError(404, `Check "${checkId}" not found.`);
      }
      if (isCorruptCheckPlaceholder(project.checks[checkId])) {
        throw new V2HttpError(
          409,
          `Check "${checkId}" has an unreadable check.json file and cannot be rerun until recovered.`,
        );
      }

      const rerunToken = `params-${randomBytes(4).toString("hex")}`;
      assertAndReserveOutermostRun(projectId, rerunToken);
      let rerun: Awaited<ReturnType<typeof updateCheckParamsAndRerunSandboxed>>;
      try {
        const targetCheck = project.checks[checkId]!;
        const targetCheckEnv = targetCheck.environment;
        const hasExtraPip = (targetCheckEnv?.pipPackages?.length ?? 0) > 0;
        const hasExtraConda = (targetCheckEnv?.condaPackages?.length ?? 0) > 0;
        const hasExtraPackages = hasExtraPip || hasExtraConda;

        let pinnedRequirementsPath: string | undefined;
        if (hasExtraPip && !hasExtraConda) {
          const lockRelPath = `checks/${checkId}/${RESOLVED_REQUIREMENTS_LOCK_FILE}`;
          let resolvedLock: { fullPath: string; exists: boolean };
          try {
            resolvedLock = await resolveSafeProjectFileNoSymlink(
              projectDir,
              lockRelPath,
              `check("${checkId}").${RESOLVED_REQUIREMENTS_LOCK_FILE}`,
            );
          } catch (err) {
            throw new V2HttpError(
              409,
              `Cannot rerun check "${checkId}": ${RESOLVED_REQUIREMENTS_LOCK_FILE} is invalid or symlinked (${err instanceof Error ? err.message : String(err)}). Re-run or re-propose the analysis to regenerate a clean environment snapshot.`,
            );
          }
          const recordedLockHash = targetCheck.lastRun?.resolvedLockHash;
          if (recordedLockHash !== undefined) {
            if (!resolvedLock.exists) {
              throw new V2HttpError(
                409,
                `Cannot rerun check "${checkId}": required ${RESOLVED_REQUIREMENTS_LOCK_FILE} is missing (expected SHA-256 ${recordedLockHash}). Restore the lockfile or re-run the analysis to adopt updated package versions.`,
              );
            }
            const actualLockHash = await sha256File(resolvedLock.fullPath);
            if (actualLockHash !== recordedLockHash) {
              throw new V2HttpError(
                409,
                `Cannot rerun check "${checkId}": ${RESOLVED_REQUIREMENTS_LOCK_FILE} SHA-256 (${actualLockHash}) does not match the check's recorded lockfile (${recordedLockHash}). Restore the original lockfile or re-run the analysis to adopt updated package versions.`,
              );
            }
            pinnedRequirementsPath = resolvedLock.fullPath;
          } else if (resolvedLock.exists && targetCheck.lastRun === undefined) {
            pinnedRequirementsPath = resolvedLock.fullPath;
          }
        }

        const resolvedEnv =
          options.pythonCommand === undefined && options.resolvePythonEnv !== undefined
            ? pinnedRequirementsPath !== undefined
              ? await options.resolvePythonEnv(undefined, targetCheckEnv, { pinnedRequirementsPath })
              : await options.resolvePythonEnv(undefined, targetCheckEnv)
            : undefined;
        if (
          hasExtraPackages &&
          targetCheck.lastRun?.envLockHash !== undefined &&
          resolvedEnv?.envLockHash !== undefined &&
          resolvedEnv.envLockHash !== targetCheck.lastRun.envLockHash
        ) {
          throw new V2HttpError(
            409,
            hasExtraConda
              ? `Cannot rerun check "${checkId}": the cached conda environment's resolved package versions (${resolvedEnv.envLockHash}) drifted from the check's recorded environment (${targetCheck.lastRun.envLockHash}). Re-run or re-propose the analysis to adopt the updated package versions.`
              : `Cannot rerun check "${checkId}": the rebuilt custom environment's resolved package versions (${resolvedEnv.envLockHash}) differ from the check's recorded environment (${targetCheck.lastRun.envLockHash}). Restore the original lockfile or re-run the analysis to adopt the updated package versions.`,
          );
        }
        const effectivePythonCommand = options.pythonCommand ?? resolvedEnv?.pythonPath;

        rerun = await updateCheckParamsAndRerunSandboxed(projectDir, checkId, req.paramsPatch, {
          pythonsFolder: options.pythonsFolder,
          uvPath: options.uvPath,
          sandboxMode: options.sandboxMode ?? "os",
          ...(effectivePythonCommand !== undefined ? { pythonCommand: effectivePythonCommand } : {}),
          ...(resolvedEnv?.envLockHash !== undefined ? { envLockHash: resolvedEnv.envLockHash } : {}),
          ...(resolvedEnv?.mplCacheDir !== undefined ? { mplCacheDir: resolvedEnv.mplCacheDir } : {}),
          ...(resolvedEnv?.resolvedPackages !== undefined ? { resolvedPackages: resolvedEnv.resolvedPackages } : {}),
          ...(resolvedEnv?.resolvedLockPath !== undefined ? { resolvedLockPath: resolvedEnv.resolvedLockPath } : {}),
          ...(resolvedEnv?.condaEnvPath !== undefined ? { condaEnvPath: resolvedEnv.condaEnvPath } : {}),
        });

        // Invalidate Undo ONLY AFTER updateCheckParamsAndRerunSandboxed succeeds and commits disk state
        // with a non-failed result, while activeOutermostRunByProject still prevents concurrent Undo races.
        if (rerun.check.verdict !== "failed") {
          await withProjectLock(projectDir, async () => {
            if (!deletingProjects.has(projectId)) {
              await invalidateUndoForScientistEdit(projectId, projectDir);
              bumpProjectRevision(projectId);
            }
          });
        }
      } finally {
        releaseOutermostRun(projectId, rerunToken);
      }

      lastBriefingByProject.set(projectId, rerun.diff);
      lastErrorByProject.delete(projectId);
      emitChanged(projectId, { bump: false });

      const state = await buildProjectState(projectId, projectDir);
      const payload: V2UpdateParamsResponse = {
        state,
        diff: rerun.diff,
        check: stripCheckRowFingerprints(rerun.check),
      };
      sendJson(response, payload);
    });
  }

  async function handleResolveChange(
    projectId: string,
    changeId: string,
    action: "accept" | "reject",
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(changeId)) {
      throw new V2HttpError(400, `Invalid tracked change ID "${changeId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      let resolutionNote: string | undefined;
      if (action === "reject") {
        const body = await readOptionalJsonBody(request);
        if (!isPlainObject(body)) {
          throw new V2HttpError(400, "Reject request body must be a JSON object.");
        }
        const req = body as Partial<V2RejectChangeRequest>;
        if (req.reason !== undefined) {
          if (typeof req.reason !== "string") {
            throw new V2HttpError(400, "Rejection reason must be a string.");
          }
          const trimmedReason = req.reason.trim();
          if (trimmedReason.length > MAX_NOTE_LENGTH) {
            throw new V2HttpError(400, `Rejection reason must be at most ${MAX_NOTE_LENGTH} characters.`);
          }
          if (trimmedReason.length > 0) {
            resolutionNote = trimmedReason;
          }
        }
      }

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const target = project.trackedChanges.find((c) => c.id === changeId);
        if (!target) {
          throw new V2HttpError(404, `Tracked change "${changeId}" not found.`);
        }
        if (target.status !== "pending") {
          throw new V2HttpError(409, `Tracked change "${changeId}" is already ${target.status}.`);
        }

        let nextProject: DraftProject;
        if (action === "accept") {
          const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
          const evaluated = evaluateProject(project, onDiskHashes);
          const staleCheckIds = new Set(
            Object.values(evaluated.checkFreshness)
              .filter((f) => f.isStale)
              .map((f) => f.checkId),
          );
          nextProject = acceptChange(project, changeId, "scientist", undefined, { staleCheckIds });
          if (
            nextProject.directionBrief?.status === "awaiting-user" &&
            nextProject.claims.some((c) => c.retiredAt === undefined)
          ) {
            nextProject = autoSkipOpenDirectionBrief(nextProject, new Date().toISOString());
          }
        } else {
          nextProject = rejectChange(project, changeId, "scientist", undefined, resolutionNote);
        }

        await writeProject(projectDir, nextProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, nextProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleConfirmClaim(
    projectId: string,
    claimId: string,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const target = project.claims.find((c) => c.id === claimId);
        if (!target) {
          throw new V2HttpError(404, `Claim "${claimId}" not found.`);
        }
        if (target.retiredAt !== undefined) {
          throw new V2HttpError(409, `Cannot confirm retired claim "${claimId}".`);
        }
        const nextProject = confirmClaim(project, claimId, "scientist");
        await writeProject(projectDir, nextProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, nextProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { state });
    });
  }

  async function handleStartRivals(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Rivals request body must be a JSON object.");
      }
      const project = await readProject(projectDir);
      const target = project.claims.find((c) => c.id === claimId);
      if (!target) {
        throw new V2HttpError(404, `Claim "${claimId}" not found.`);
      }
      if (target.retiredAt !== undefined) {
        throw new V2HttpError(409, `Cannot generate rival explanations for retired claim "${claimId}".`);
      }

      const choice =
        body.choice !== undefined
          ? validateAgentProgramChoice(body.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      lastErrorByProject.delete(projectId);
      const launched = await launchTrackedUserRun(projectId, projectDir, "rivals", () =>
        agentRunner.startRivalsRun(projectId, projectDir, claimId, choice),
      );
      emitChanged(projectId);
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { run: launched.report, state }, 202);
    });
  }

  async function handleQuickConfound(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Quick confound check requires a JSON object.");
      }
      const req = body as Partial<V2QuickConfoundRequest>;
      if (typeof req.column !== "string" || req.column.trim() === "") {
        throw new V2HttpError(400, "Confound column must be a non-empty string.");
      }
      const column = req.column.trim();

      const project = await readProject(projectDir);
      const claim = project.claims.find((c) => c.id === claimId);
      if (!claim) {
        throw new V2HttpError(404, `Claim "${claimId}" not found.`);
      }
      if (claim.retiredAt !== undefined) {
        throw new V2HttpError(409, `Cannot run confound check on retired claim "${claimId}".`);
      }

      // Skip superseded checks when selecting the active primary/replication target check.
      const onDiskHashesForConfound = await readOnDiskCheckHashes(projectDir, project);
      const evalForConfound = evaluateProject(project, onDiskHashesForConfound);
      const supersededForConfound = computeSupersededCheckIdsForClaim(
        claim,
        project.checks,
        evalForConfound.checkFreshness,
      );
      // Locate active primary/replication check with design first, then any active linked data check.
      const linkedChecks = claim.evidence
        .filter((link) => !supersededForConfound.has(link.checkId))
        .map((link) => ({
          link,
          check: Object.hasOwn(project.checks, link.checkId) ? project.checks[link.checkId] : undefined,
        }))
        .filter((item): item is { link: Claim["evidence"][number]; check: Check } => item.check !== undefined);

      const primaryWithTwoGroupDesign =
        linkedChecks.find(
          (item) =>
            (item.link.role === "primary" || item.link.role === "replication") &&
            item.check.kind === "data" &&
            item.check.lastRun !== undefined &&
            item.check.design?.comparison.kind === "two-group",
        )?.check ??
        linkedChecks.find(
          (item) =>
            item.check.kind === "data" &&
            item.check.lastRun !== undefined &&
            item.check.design?.comparison.kind === "two-group",
        )?.check ??
        linkedChecks.find(
          (item) =>
            (item.link.role === "primary" || item.link.role === "replication") &&
            item.check.kind === "data" &&
            item.check.design?.comparison.kind === "two-group",
        )?.check ??
        linkedChecks.find(
          (item) => item.check.kind === "data" && item.check.design?.comparison.kind === "two-group",
        )?.check;

      const design = primaryWithTwoGroupDesign?.design;
      if (!primaryWithTwoGroupDesign || !design || design.comparison.kind !== "two-group") {
        throw new V2HttpError(
          400,
          "Cannot run a quick confound check because this finding has no linked two-group comparison design.",
        );
      }
      const expectedTargetRunHash = computeTargetCheckRunHash(primaryWithTwoGroupDesign);

      const safeSourceRel = assertSafeRelativePath(design.input_csv, "sourceFile");
      const csvFullPath = await resolveStrictFileInside(
        await resolveSafeProjectPath(projectDir, SOURCES_DIR, SOURCES_DIR),
        safeSourceRel,
        "sourceFile",
      );
      const profile = await profileCsvFile(csvFullPath, safeSourceRel);
      const colProfile = profile.columns.find((c) => c.name === column);
      if (!colProfile) {
        throw new V2HttpError(400, `Column "${column}" was not found in CSV "${safeSourceRel}".`);
      }
      if (colProfile.distinctCount < 2) {
        throw new V2HttpError(400, `Column "${column}" must have at least 2 distinct values to test for confounding.`);
      }

      const conditionColumn = design.comparison.condition_column;
      const valueColumn = design.value_column;
      const groupA = design.comparison.group_a;
      const groupB = design.comparison.group_b;

      if (column === valueColumn) {
        throw new V2HttpError(400, `Cannot stratify by outcome column "${column}".`);
      }
      if (column === conditionColumn) {
        throw new V2HttpError(400, `Cannot stratify by condition column "${column}".`);
      }

      // Check how many strata contain both groupA and groupB to choose subgroup-reversal vs leave-one-group-out.
      // Stream via canonical tabular helpers so large `.tsv.gz` / `.csv.gz` files (up to the 2 GiB streaming ceiling),
      // Windows-1252, plate-reader titles, `#` preambles, and R row names work cleanly without a 128 MiB cap.
      const countStrataWithBothGroups = async (
        forceEncoding?: TabularTextEncoding,
      ): Promise<{
        strataWithBothGroups: number;
        usableStrataCount: number;
        usableA: number;
        usableB: number;
        delimiter: TabularDelimiter;
        skippedPreambleLines: number;
        hasRRowNames: boolean;
        headers: string[];
      }> => {
        const prefix = await readTabularPrefixDecoded(
          csvFullPath,
          undefined,
          undefined,
          forceEncoding !== undefined ? { forceEncoding } : undefined,
        );
        if (prefix === null) {
          throw new Error(`Tabular file "${safeSourceRel}" contains binary bytes and cannot be decoded as text`);
        }
        const layout = detectTabularLayout(prefix.text, safeSourceRel, profile.delimiter, {
          wasTruncated: prefix.wasTruncated,
        });
        const resolvedDelimiter = profile.delimiter ?? layout.delimiter;
        const formatLabel = resolvedDelimiter === "\t" ? "TSV" : "CSV";
        const condsByStratum = new Map<string, Set<string>>();
        let strataCount = 0;
        let usableA = 0;
        let usableB = 0;
        let sawHeader = false;
        let resolvedHeaders: string[] = [];
        let stratIdx = -1;
        let condIdx = -1;
        let valIdx = -1;
        let stoppedEarly = false;

        let row: string[] = [];
        let field = "";
        let inQuotes = false;
        let fieldStartedQuoted = false;
        let fieldClosedQuote = false;
        let rowHadQuotedField = false;
        let carry = "";

        const handleRecord = (rec: string[]): void => {
          if (!sawHeader) {
            sawHeader = true;
            const cleaned = rec.map((raw, idx) => (idx === 0 ? raw.replace(/^\uFEFF/, "") : raw));
            const headers = normalizeTabularHeaders(layout.hasRRowNames ? ["__row_name", ...cleaned] : cleaned);
            resolvedHeaders = headers;
            stratIdx = headers.indexOf(column);
            condIdx = headers.indexOf(conditionColumn);
            valIdx = headers.indexOf(valueColumn);
            if (stratIdx === -1 || condIdx === -1 || valIdx === -1) {
              const missingCol = stratIdx === -1 ? column : condIdx === -1 ? conditionColumn : valueColumn;
              throw new V2HttpError(
                400,
                `CSV "${safeSourceRel}" is missing required column "${missingCol}".`,
              );
            }
            return;
          }
          const strat = (rec[stratIdx] ?? "").trim();
          const cond = (rec[condIdx] ?? "").trim();
          const valCell = (rec[valIdx] ?? "").trim();
          if (!strat || (cond !== groupA && cond !== groupB)) return;
          if (valCell === "" || isNumericMissingValueSentinel(valCell)) return;
          if (!Number.isFinite(Number(valCell))) return;
          if (cond === groupA) usableA += 1;
          else usableB += 1;
          let set = condsByStratum.get(strat);
          if (!set) {
            set = new Set();
            condsByStratum.set(strat, set);
          }
          const hadBothBefore = set.has(groupA) && set.has(groupB);
          set.add(cond);
          if (!hadBothBefore && set.has(groupA) && set.has(groupB)) {
            strataCount += 1;
            if (strataCount >= 2) {
              stoppedEarly = true;
            }
          }
        };

        const processText = (text: string, isEof: boolean): string => {
          let i = 0;
          while (i < text.length && !stoppedEarly) {
            const ch = text[i]!;
            if (inQuotes) {
              if (ch === '"') {
                if (i + 1 >= text.length && !isEof) return text.slice(i);
                if (text[i + 1] === '"') {
                  field += '"';
                  if (field.length > MAX_TABULAR_FIELD_CHARS) {
                    throw new Error(
                      `Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
                    );
                  }
                  i += 2;
                  continue;
                }
                inQuotes = false;
                fieldClosedQuote = true;
                i += 1;
                continue;
              }
              field += ch;
              if (field.length > MAX_TABULAR_FIELD_CHARS) {
                throw new Error(
                  `Malformed ${formatLabel}: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
                );
              }
              i += 1;
              continue;
            }
            if (fieldClosedQuote) {
              if (ch === resolvedDelimiter) {
                row.push(field);
                field = "";
                fieldStartedQuoted = false;
                fieldClosedQuote = false;
                i += 1;
                continue;
              }
              if (ch === "\r" || ch === "\n") {
                if (ch === "\r" && i + 1 >= text.length && !isEof) return text.slice(i);
                row.push(field);
                field = "";
                fieldStartedQuoted = false;
                fieldClosedQuote = false;
                if (rowHadQuotedField || !(row.length === 1 && row[0]!.trim() === "")) {
                  handleRecord(row);
                }
                row = [];
                rowHadQuotedField = false;
                i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
                continue;
              }
              if (ch === " " || (resolvedDelimiter !== "\t" && ch === "\t")) {
                i += 1;
                continue;
              }
              throw new Error(`Malformed ${formatLabel}: unexpected character "${ch}" after closing quote`);
            }
            if (ch === '"') {
              if (field.length === 0 && !fieldStartedQuoted) {
                if (resolvedDelimiter !== "\t") {
                  inQuotes = true;
                  fieldStartedQuoted = true;
                  rowHadQuotedField = true;
                  i += 1;
                  continue;
                }
                const tsvQuote = checkQuotedTsvFieldStart(text, i, isEof);
                if (tsvQuote === "need-more") return text.slice(i);
                if (tsvQuote === "too-large") {
                  throw new Error(
                    `Malformed TSV: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
                  );
                }
                if (tsvQuote === "unclosed") {
                  throw new Error("Malformed TSV: unclosed quoted field");
                }
                if (tsvQuote === "yes") {
                  inQuotes = true;
                  fieldStartedQuoted = true;
                  rowHadQuotedField = true;
                  i += 1;
                  continue;
                }
                field += ch;
                if (field.length > MAX_TABULAR_FIELD_CHARS) {
                  throw new Error(
                    `Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
                  );
                }
                i += 1;
                continue;
              }
              if (resolvedDelimiter === "\t") {
                field += ch;
                if (field.length > MAX_TABULAR_FIELD_CHARS) {
                  throw new Error(
                    `Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
                  );
                }
                i += 1;
                continue;
              }
              throw new Error(`Malformed ${formatLabel}: unexpected quote inside unquoted field`);
            }
            if (ch === resolvedDelimiter) {
              row.push(field);
              field = "";
              fieldStartedQuoted = false;
              i += 1;
              continue;
            }
            if (ch === "\r" || ch === "\n") {
              if (ch === "\r" && i + 1 >= text.length && !isEof) return text.slice(i);
              row.push(field);
              field = "";
              fieldStartedQuoted = false;
              if (rowHadQuotedField || !(row.length === 1 && row[0]!.trim() === "")) {
                handleRecord(row);
              }
              row = [];
              rowHadQuotedField = false;
              i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
              continue;
            }
            field += ch;
            if (field.length > MAX_TABULAR_FIELD_CHARS) {
              throw new Error(
                `Malformed ${formatLabel}: field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
              );
            }
            i += 1;
          }
          return "";
        };

        try {
          for await (const chunk of streamDecodedTextChunks(
            csvFullPath,
            prefix.encoding,
            prefix.isGzip,
            layout.bodyStartOffset,
          )) {
            const combined = carry.length > 0 ? carry + chunk : chunk;
            carry = processText(combined, false);
            if (stoppedEarly) break;
          }
        } catch (streamErr) {
          if (streamErr instanceof Utf8StreamDecodeError && prefix.encoding === "utf-8" && forceEncoding === undefined) {
            return countStrataWithBothGroups("windows-1252");
          }
          throw streamErr;
        }

        if (!stoppedEarly) {
          if (carry.length > 0) {
            processText(carry, true);
          }
          if (!stoppedEarly && inQuotes) {
            throw new Error(`Malformed ${formatLabel}: unterminated quoted field`);
          }
          if (!stoppedEarly && (field.length > 0 || row.length > 0 || fieldStartedQuoted)) {
            row.push(field);
            if (rowHadQuotedField || !(row.length === 1 && row[0]!.trim() === "")) {
              handleRecord(row);
            }
          }
        }
        if (!sawHeader) {
          throw new V2HttpError(
            400,
            `CSV "${safeSourceRel}" is missing required column "${column}".`,
          );
        }
        return {
          strataWithBothGroups: strataCount,
          usableStrataCount: condsByStratum.size,
          usableA,
          usableB,
          delimiter: resolvedDelimiter,
          skippedPreambleLines: layout.skippedPreambleLines,
          hasRRowNames: layout.hasRRowNames,
          headers: resolvedHeaders,
        };
      };

      let strataWithBothGroups = 0;
      let usableStrataCount = 0;
      let usableA = 0;
      let usableB = 0;
      let delimiter: TabularDelimiter = profile.delimiter ?? detectTabularDelimiter(safeSourceRel);
      let skippedPreambleLines = 0;
      let hasRRowNames = false;
      let resolvedHeaders: string[] = [];
      try {
        const streamed = await countStrataWithBothGroups();
        strataWithBothGroups = streamed.strataWithBothGroups;
        usableStrataCount = streamed.usableStrataCount;
        usableA = streamed.usableA;
        usableB = streamed.usableB;
        delimiter = streamed.delimiter;
        skippedPreambleLines = streamed.skippedPreambleLines;
        hasRRowNames = streamed.hasRRowNames;
        resolvedHeaders = streamed.headers;
      } catch (readErr) {
        if (readErr instanceof V2HttpError) throw readErr;
        throw new V2HttpError(
          400,
          `Could not read CSV "${safeSourceRel}" for confound check: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
        );
      }

      if (strataWithBothGroups === 1) {
        throw new V2HttpError(
          400,
          `Cannot run confound check on "${column}" in "${safeSourceRel}": only 1 stratum has usable numeric outcomes in both "${groupA}" and "${groupB}" (fewer than 2 comparable strata).`,
        );
      }
      if (strataWithBothGroups === 0 && (usableA === 0 || usableB === 0 || usableStrataCount < 2)) {
        throw new V2HttpError(
          400,
          `Cannot run confound check on "${column}" in "${safeSourceRel}": fewer than 2 strata have usable numeric outcomes for "${groupA}" and "${groupB}".`,
        );
      }

      const delimiterParam: Record<string, unknown> =
        delimiter !== "," || detectTabularDelimiter(safeSourceRel) !== "," ? { delimiter } : {};
      const layoutParams: Record<string, unknown> = {
        ...delimiterParam,
        table_delimiter: delimiter,
        table_skip_lines: skippedPreambleLines,
        table_has_r_row_names: hasRRowNames,
        ...(resolvedHeaders.length > 0 ? { table_headers: resolvedHeaders } : {}),
      };
      const breakItRequest: V2BreakItRequest =
        strataWithBothGroups >= 2
          ? {
              mode: "deterministic",
              deterministicKind: "subgroup-reversal",
              sourceFile: safeSourceRel,
              targetCheckId: primaryWithTwoGroupDesign.id,
              params: {
                input_csv: safeSourceRel,
                ...layoutParams,
                condition_column: conditionColumn,
                value_column: valueColumn,
                stratum_column: column,
                group_a: groupA,
                group_b: groupB,
                reversal_verdict: "fragile",
              },
            }
          : {
              mode: "deterministic",
              deterministicKind: "leave-one-group-out",
              sourceFile: safeSourceRel,
              targetCheckId: primaryWithTwoGroupDesign.id,
              params: {
                input_csv: safeSourceRel,
                ...layoutParams,
                group_column: column,
                condition_column: conditionColumn,
                value_column: valueColumn,
                group_a: groupA,
                group_b: groupB,
              },
            };

      let result;
      try {
        result = await runDeterministicWithSnapshot(projectId, projectDir, "quick-confound", () =>
          agentRunner.runDeterministicBreakIt(projectDir, claimId, breakItRequest, {
            actor: "scientist",
            allowCustomGroupColumn: true,
            ...(expectedTargetRunHash !== undefined ? { expectedTargetRunHash } : {}),
          }),
        );
      } catch (err) {
        if (err instanceof DeterministicBreakItConflictError) {
          throw new V2HttpError(409, err.message);
        }
        throw err;
      }
      lastBriefingByProject.set(projectId, result.diff);
      lastErrorByProject.delete(projectId);
      emitChanged(projectId);
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { state, check: stripCheckRowFingerprints(result.check) });
    });
  }

  async function handleAddGuidance(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Adding guidance requires a JSON object.");
      }
      const req = body as Partial<V2GuidanceRequest>;
      if (typeof req.text !== "string" || req.text.trim() === "") {
        throw new V2HttpError(400, "Guidance text must be a non-empty string.");
      }
      const trimmedText = req.text.trim();
      if (trimmedText.length > MAX_NOTE_LENGTH) {
        throw new V2HttpError(400, `Guidance text must be at most ${MAX_NOTE_LENGTH} characters.`);
      }
      let claimId: string | undefined;
      if (req.claimId !== undefined) {
        if (typeof req.claimId !== "string" || !isValidId(req.claimId)) {
          throw new V2HttpError(400, `Invalid claimId "${String(req.claimId)}".`);
        }
        claimId = req.claimId;
      }

      let guidanceItem!: ProjectGuidanceItem;
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        if ((project.guidance ?? []).length >= 50) {
          throw new V2HttpError(400, "Project guidance list is limited to 50 notes; remove older notes first.");
        }
        if (claimId !== undefined) {
          const targetClaim = project.claims.find((c) => c.id === claimId);
          if (!targetClaim) {
            throw new V2HttpError(404, `Claim "${claimId}" not found.`);
          }
          if (targetClaim.retiredAt !== undefined) {
            throw new V2HttpError(409, `Cannot attach guidance to retired claim "${claimId}".`);
          }
        }
        const now = new Date().toISOString();
        const existingIds = new Set((project.guidance ?? []).map((g) => g.id));
        let guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
        while (existingIds.has(guidanceId)) {
          guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
        }
        guidanceItem = {
          id: guidanceId,
          text: trimmedText,
          ...(claimId !== undefined ? { claimId } : {}),
          createdAt: now,
        };
        const updatedProject: DraftProject = {
          ...project,
          guidance: [...(project.guidance ?? []), guidanceItem],
          updatedAt: now,
        };
        await writeProject(projectDir, updatedProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      if (claimId === undefined) {
        await maybeStartAutoRecommendations(projectId, projectDir);
      }
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { state, guidanceItem }, 201);
    });
  }

  async function handleDeleteGuidance(
    projectId: string,
    guidanceId: string,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(guidanceId)) {
      throw new V2HttpError(400, `Invalid guidance ID "${guidanceId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      let wasProjectLevel = false;
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const currentGuidance = project.guidance ?? [];
        const target = currentGuidance.find((g) => g.id === guidanceId);
        if (!target) {
          throw new V2HttpError(404, `Guidance item "${guidanceId}" not found.`);
        }
        wasProjectLevel = target.claimId === undefined;
        const remaining = currentGuidance.filter((g) => g.id !== guidanceId);
        const now = new Date().toISOString();
        const { guidance: _dropped, ...baseProject } = project;
        const updatedProject: DraftProject = {
          ...baseProject,
          ...(remaining.length > 0 ? { guidance: remaining } : {}),
          updatedAt: now,
        };
        await writeProject(projectDir, updatedProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      if (wasProjectLevel) {
        await maybeStartAutoRecommendations(projectId, projectDir);
      }
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { state });
    });
  }

  async function handleAddQuestion(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Adding a question requires a JSON object.");
      }
      const req = body as Partial<V2AddQuestionRequest>;
      if (typeof req.text !== "string" || req.text.trim() === "") {
        throw new V2HttpError(400, "Question text must be a non-empty string.");
      }
      if (req.startRun !== undefined && typeof req.startRun !== "boolean") {
        throw new V2HttpError(400, "startRun must be a boolean.");
      }
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);
      const trimmedText = req.text.trim();
      const sources = await inspectSourcesQuick(projectDir);
      const shouldStartRun = req.startRun !== undefined ? req.startRun : sources.length > 0;

      let reservedRunToken: string | undefined;
      let preCreatedSnapshot: { snapshotId: string; snapshotPath: string } | undefined;
      if (shouldStartRun) {
        reservedRunToken = `run-${randomBytes(4).toString("hex")}`;
        assertAndReserveOutermostRun(projectId, reservedRunToken);
      }

      let handedOffToRun = false;
      let createdQuestionId = DEFAULT_QUESTION_ID;
      try {
        if (shouldStartRun && reservedRunToken !== undefined) {
          preCreatedSnapshot = await createRunSnapshot(projectDir, reservedRunToken, { runKind: "intake" });
        }

        await withProjectLock(projectDir, async () => {
          if (deletingProjects.has(projectId)) {
            throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
          }
          const project = await readProject(projectDir);
          const now = new Date().toISOString();
          const added = addProjectQuestionToProject(project, trimmedText, now);
          createdQuestionId = added.question.id;
          const updatedProject = autoSkipOpenDirectionBrief(added.project, now);
          await writeProject(projectDir, updatedProject);
          if (!shouldStartRun) {
            await invalidateUndoForScientistEdit(projectId, projectDir);
          }
          await writeDraftMarkdownFile(projectDir, updatedProject);
          bumpProjectRevision(projectId);
        });

        if (shouldStartRun) {
          lastErrorByProject.delete(projectId);
          handedOffToRun = true;
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "intake",
            ({ onWorkerIngested }) =>
              agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, {
                questionId: createdQuestionId,
                onWorkerIngested,
              }),
            {
              ...(reservedRunToken !== undefined ? { reservedRunToken } : {}),
              ...(preCreatedSnapshot !== undefined ? { preCreatedSnapshot } : {}),
              questionId: createdQuestionId,
            },
          );
        }
      } catch (err) {
        if (!handedOffToRun) {
          if (preCreatedSnapshot !== undefined) {
            await discardUnfinalizedSnapshot(projectDir, preCreatedSnapshot.snapshotId).catch(() => {});
          }
          if (reservedRunToken !== undefined) {
            releaseOutermostRun(projectId, reservedRunToken);
          }
        }
        throw err;
      }

      emitChanged(projectId, { bump: shouldStartRun });
      sendJson(response, await buildProjectState(projectId, projectDir), shouldStartRun ? 202 : 201);
    });
  }

  async function handleEditQuestion(
    projectId: string,
    questionId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(questionId)) {
      throw new V2HttpError(400, `Invalid question ID "${questionId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Editing a question requires a JSON object.");
      }
      const req = body as Partial<V2EditQuestionRequest>;
      if (typeof req.text !== "string" || req.text.trim() === "") {
        throw new V2HttpError(400, "Question text must be a non-empty string.");
      }
      const trimmedText = req.text.trim();

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const existing = getNormalizedProjectQuestions(project).find((q) => q.id === questionId);
        if (!existing) {
          throw new V2HttpError(404, `Question "${questionId}" not found.`);
        }
        const questionChanged = existing.text.trim() !== trimmedText;
        if (questionChanged && hasForegroundRunActive(projectId)) {
          throw new V2HttpError(
            409,
            "Cannot change a research question while a run is in progress. Stop the run first.",
          );
        }
        const now = new Date().toISOString();
        const edited = editProjectQuestionInProject(project, questionId, trimmedText, now);
        await writeProject(projectDir, edited.project);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, edited.project);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleQuestionSuggestion(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Question suggestion action requires a JSON object.");
      }
      const req = body as Partial<V2QuestionSuggestionRequest>;
      if (
        req.action !== "apply" &&
        req.action !== "add-and-run" &&
        req.action !== "dismiss" &&
        req.action !== "revert"
      ) {
        throw new V2HttpError(400, 'action must be "apply", "add-and-run", "dismiss", or "revert".');
      }
      if (req.suggestionId !== undefined && typeof req.suggestionId !== "string") {
        throw new V2HttpError(400, "suggestionId must be a string.");
      }
      if (req.questionId !== undefined && (typeof req.questionId !== "string" || !isValidId(req.questionId.trim()))) {
        throw new V2HttpError(400, `Invalid questionId "${String(req.questionId)}".`);
      }
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      const needsRunLock = req.action === "apply" || req.action === "add-and-run" || req.action === "revert";
      const runToken = needsRunLock ? `qs-${randomBytes(4).toString("hex")}` : undefined;
      if (runToken !== undefined) {
        assertAndReserveOutermostRun(projectId, runToken);
      }

      let handedOffToRun = false;
      let preCreatedSnapshot: { snapshotId: string; snapshotPath: string } | undefined;
      let newQuestionIdToRun: string | undefined;
      let mutatedQuestionId: string | undefined;
      let startedRun = false;

      try {
        const sources = req.action === "add-and-run" ? await inspectSourcesQuick(projectDir) : [];
        const shouldLaunchAddRun = req.action === "add-and-run" && sources.length > 0;
        if (shouldLaunchAddRun && runToken !== undefined) {
          preCreatedSnapshot = await createRunSnapshot(projectDir, runToken, { runKind: "intake" });
        }

        await withProjectLock(projectDir, async () => {
          if (deletingProjects.has(projectId)) {
            throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
          }
          const project = await readProject(projectDir);
          const now = new Date().toISOString();
          const questions = getNormalizedProjectQuestions(project);
          const primaryQuestionId = questions[0]?.id ?? DEFAULT_QUESTION_ID;
          let updatedProject: DraftProject;

          const assertSuggestionFresh = () => {
            const suggestion = project.questionSuggestion;
            if (!suggestion || suggestion.text.trim() === "") {
              if (req.suggestionId !== undefined) {
                throw new V2HttpError(409, "Question suggestion is no longer current.");
              }
              throw new V2HttpError(400, "No question suggestion is available.");
            }
            if (req.suggestionId !== undefined && suggestion.id !== req.suggestionId) {
              throw new V2HttpError(409, "Question suggestion has changed and is no longer current.");
            }
            return suggestion;
          };

          if (req.action === "apply") {
            const suggestion = assertSuggestionFresh();
            const targetQuestionId = req.questionId?.trim() ?? suggestion.forQuestionId ?? primaryQuestionId;
            mutatedQuestionId = targetQuestionId;
            if (questions.length > 0) {
              const targetIdx = questions.findIndex((q) => q.id === targetQuestionId);
              if (targetIdx === -1) {
                throw new V2HttpError(404, `Question "${targetQuestionId}" not found.`);
              }
              const target = questions[targetIdx]!;
              const nextQuestions = questions.map((q, i) => {
                if (i !== targetIdx) return q;
                return {
                  ...q,
                  previousQuestion: target.text,
                  text: suggestion.text.trim(),
                  ...(q.answerSummary !== undefined && q.answerSummary.trim() !== ""
                    ? { answerBasis: `refined:${now}` }
                    : {}),
                  updatedAt: now,
                };
              });
              const { questionSuggestion: _cleared, ...base } = project;
              updatedProject = syncPrimaryQuestionMirrors({
                ...base,
                questions: nextQuestions,
                updatedAt: now,
              });
            } else {
              updatedProject = updateProjectMeta(
                project,
                {
                  previousQuestion: project.question,
                  question: suggestion.text.trim(),
                  questionSuggestion: null,
                },
                now,
              );
            }
          } else if (req.action === "add-and-run") {
            const suggestion = assertSuggestionFresh();
            const { questionSuggestion: _cleared, ...base } = project;
            const added = addProjectQuestionToProject(base, suggestion.text.trim(), now);
            newQuestionIdToRun = added.question.id;
            updatedProject = autoSkipOpenDirectionBrief(added.project, now);
          } else if (req.action === "dismiss") {
            const suggestion = assertSuggestionFresh();
            const dismissedKey = normalizeQuestionSuggestionKey(suggestion.text);
            const existingDismissed = project.dismissedQuestionSuggestions ?? [];
            const nextDismissed = Array.from(
              new Set([...existingDismissed.map((entry) => normalizeQuestionSuggestionKey(entry)), dismissedKey]),
            )
              .filter((entry) => entry.length > 0)
              .slice(-50);
            updatedProject = updateProjectMeta(
              project,
              {
                questionSuggestion: null,
                dismissedQuestionSuggestions: nextDismissed,
              },
              now,
            );
          } else {
            const targetQuestionId = req.questionId?.trim() ?? primaryQuestionId;
            mutatedQuestionId = targetQuestionId;
            if (questions.length > 0) {
              const targetIdx = questions.findIndex((q) => q.id === targetQuestionId);
              if (targetIdx === -1) {
                throw new V2HttpError(404, `Question "${targetQuestionId}" not found.`);
              }
              const target = questions[targetIdx]!;
              const prevQ = target.previousQuestion?.trim();
              if (prevQ === undefined || prevQ === "") {
                throw new V2HttpError(400, "No previous question is available to revert to.");
              }
              const nextQuestions = questions.map((q, i) => {
                if (i !== targetIdx) return q;
                const { previousQuestion: _clearedPrev, ...rest } = q;
                return {
                  ...rest,
                  text: prevQ,
                  updatedAt: now,
                };
              });
              const { questionSuggestion: _cleared, ...base } = project;
              updatedProject = syncPrimaryQuestionMirrors({
                ...base,
                questions: nextQuestions,
                updatedAt: now,
              });
            } else {
              const previousQuestion = project.previousQuestion;
              if (previousQuestion === undefined || previousQuestion.trim() === "") {
                throw new V2HttpError(400, "No previous question is available to revert to.");
              }
              updatedProject = updateProjectMeta(
                project,
                {
                  question: previousQuestion.trim(),
                  previousQuestion: null,
                  questionSuggestion: null,
                },
                now,
              );
            }
          }

          await writeProject(projectDir, updatedProject);
          if (!shouldLaunchAddRun) {
            await invalidateUndoForScientistEdit(projectId, projectDir);
          }
          await writeDraftMarkdownFile(projectDir, updatedProject);
          bumpProjectRevision(projectId);
        });

        if (shouldLaunchAddRun && newQuestionIdToRun !== undefined && runToken !== undefined) {
          lastErrorByProject.delete(projectId);
          handedOffToRun = true;
          startedRun = true;
          const targetQId = newQuestionIdToRun;
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "intake",
            ({ onWorkerIngested }) =>
              agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, {
                questionId: targetQId,
                onWorkerIngested,
              }),
            {
              reservedRunToken: runToken,
              ...(preCreatedSnapshot !== undefined ? { preCreatedSnapshot } : {}),
              questionId: targetQId,
            },
          );
        }
      } catch (err) {
        if (!handedOffToRun && preCreatedSnapshot !== undefined) {
          await discardUnfinalizedSnapshot(projectDir, preCreatedSnapshot.snapshotId).catch(() => {});
        }
        throw err;
      } finally {
        if (runToken !== undefined && !handedOffToRun) {
          releaseOutermostRun(projectId, runToken);
        }
      }

      emitChanged(projectId, { bump: startedRun });
      if (req.action === "apply" || req.action === "revert") {
        await maybeStartAutoRecommendations(projectId, projectDir, undefined, mutatedQuestionId);
      }
      sendJson(response, await buildProjectState(projectId, projectDir), startedRun ? 202 : 200);
    });
  }

  async function handleUndoFullAuto(
    projectId: string,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const undoToken = `undo-${randomBytes(4).toString("hex")}`;
      if (hasForegroundRunActive(projectId)) {
        throw new V2HttpError(409, "Cannot undo while an analysis run or autopilot session is active.");
      }
      activeOutermostRunByProject.set(projectId, undoToken);

      let restoredChecksRemoved: string[];
      let restoredFetchedFilesRemoved: string[];
      try {
        const latest = await getLatestUndoableSnapshot(projectDir);
        if (!latest) {
          throw new V2HttpError(404, "No undoable snapshot is available for this project.");
        }

        const undone = await undoFullAutoSnapshot(projectDir, latest.snapshotId);
        restoredChecksRemoved = undone.restoredChecksRemoved;
        restoredFetchedFilesRemoved = undone.restoredFetchedFilesRemoved;
        lastBriefingByProject.delete(projectId);
        lastRunSummaryByProject.delete(projectId);
        lastErrorByProject.delete(projectId);
        lastRunNoticeByProject.delete(projectId);
        autopilot.clearProject(projectId);
        emitChanged(projectId);
      } finally {
        releaseOutermostRun(projectId, undoToken);
      }

      const state = await buildProjectState(projectId, projectDir);
      const payload: V2UndoFullAutoResponse = {
        state,
        restoredChecksRemoved,
        restoredFetchedFilesRemoved,
      };
      sendJson(response, payload);
    });
  }

  async function handlePinClaim(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Pinning a claim requires a JSON object.");
      }
      const req = body as Partial<V2PinClaimRequest>;
      if (typeof req.claimId !== "string" || !isValidId(req.claimId)) {
        throw new V2HttpError(400, `Invalid claimId "${String(req.claimId)}".`);
      }
      if (typeof req.pinned !== "boolean") {
        throw new V2HttpError(400, "pinned must be a boolean.");
      }
      const claimId = req.claimId;
      const pinned = req.pinned;

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const target = project.claims.find((c) => c.id === claimId);
        if (!target) {
          throw new V2HttpError(404, `Claim "${claimId}" not found.`);
        }
        if (target.retiredAt !== undefined) {
          throw new V2HttpError(409, `Cannot ${pinned ? "pin" : "unpin"} retired claim "${claimId}".`);
        }
        const nextProject = pinClaim(project, claimId, pinned, "scientist");
        await writeProject(projectDir, nextProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, nextProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleDismissClaim(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Dismiss request body must be a JSON object.");
      }
      const req = body as Partial<V2DismissClaimRequest>;
      let reason: string | undefined;
      if (req.reason !== undefined) {
        if (typeof req.reason !== "string") {
          throw new V2HttpError(400, "Dismiss reason must be a string.");
        }
        const trimmed = req.reason.trim();
        if (trimmed.length > MAX_NOTE_LENGTH) {
          throw new V2HttpError(400, `Dismiss reason must be at most ${MAX_NOTE_LENGTH} characters.`);
        }
        if (trimmed.length > 0) {
          reason = trimmed;
        }
      }

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const target = project.claims.find((c) => c.id === claimId);
        if (!target) {
          throw new V2HttpError(404, `Claim "${claimId}" not found.`);
        }
        if (target.retiredAt !== undefined) {
          throw new V2HttpError(409, `Claim "${claimId}" is already retired.`);
        }
        const dismissedProject = dismissClaim(project, claimId, reason, "scientist");
        const normalizedQuestions = getNormalizedProjectQuestions(dismissedProject);
        const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
        const affectedQuestionIds = new Set(getClaimQuestionIds(target, primaryQuestionId));
        const nextProject = markQuestionsAnswerStale(
          dismissedProject,
          affectedQuestionIds,
          "dismissed",
          dismissedProject.updatedAt,
        );
        await writeProject(projectDir, nextProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, nextProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleRestoreClaim(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Restore request body must be a JSON object.");
      }
      const req = body as Partial<V2RestoreClaimRequest>;
      if (req.note !== undefined && typeof req.note !== "string") {
        throw new V2HttpError(400, "Restore note must be a string.");
      }

      let removedGuidanceIds: string[] = [];
      let removedSourceCheckIds: string[] = [];
      let removedSourceFiles: string[] = [];
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
        const existingSourceFiles = new Set(sources.map((s) => s.name));
        const now = new Date().toISOString();
        const restored = restoreDismissedClaim(project, claimId, "scientist", now, { existingSourceFiles });
        removedGuidanceIds = restored.removedGuidanceIds;
        removedSourceCheckIds = restored.removedSourceCheckIds;
        removedSourceFiles = restored.removedSourceFiles;
        await writeProject(projectDir, restored.project);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, restored.project);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, {
        state,
        removedGuidanceIds,
        removedSourceCheckIds,
        removedSourceFiles,
      });
    });
  }

  async function handleConfirmClaimWording(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Confirming claim wording requires a JSON object.");
      }
      const req = body as Partial<V2ConfirmClaimWordingRequest>;
      if (typeof req.expectedBasis !== "string" || req.expectedBasis.trim() === "") {
        throw new V2HttpError(400, "expectedBasis is required and must be a non-empty string.");
      }
      const expectedBasis = req.expectedBasis.trim();

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const target = project.claims.find((c) => c.id === claimId);
        if (!target) {
          throw new V2HttpError(404, `Claim "${claimId}" not found.`);
        }
        if (target.retiredAt !== undefined) {
          throw new V2HttpError(409, `Cannot confirm wording on retired claim "${claimId}".`);
        }
        const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
        const evaluated = evaluateProject(project, onDiskHashes);
        const evaluatedTarget = evaluated.claims.find((c) => c.claim.id === claimId);
        const currentBasis =
          evaluatedTarget?.wordingConfirmBasis ??
          computeClaimWordingBasis(
            target,
            project.checks,
            evaluatedTarget?.supersededCheckIds !== undefined
              ? new Set(evaluatedTarget.supersededCheckIds)
              : undefined,
          );
        if (expectedBasis !== currentBasis) {
          throw new V2HttpError(
            409,
            "Claim wording or linked evidence has changed since you reviewed it. Review the current wording and evidence, then confirm again.",
          );
        }
        const now = new Date().toISOString();
        const confirmedClaim: Claim = {
          ...target,
          wordingConfirmedBasis: currentBasis,
          updatedAt: now,
        };
        validateClaim(confirmedClaim);
        const nextProject: DraftProject = {
          ...project,
          claims: project.claims.map((c) => (c.id === claimId ? confirmedClaim : c)),
          updatedAt: now,
        };
        await writeProject(projectDir, nextProject);
        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, nextProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, { state: await buildProjectState(projectId, projectDir) });
    });
  }

  async function handleRefreshQuestionAnswer(
    projectId: string,
    questionId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(questionId)) {
      throw new V2HttpError(400, `Invalid question ID "${questionId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Refreshing a question answer requires a JSON object.");
      }
      const req = body as Partial<V2RefreshQuestionAnswerRequest>;
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      const currentProject = await readProject(projectDir);
      const normalizedQuestions = getNormalizedProjectQuestions(currentProject);
      if (!normalizedQuestions.some((q) => q.id === questionId)) {
        throw new V2HttpError(404, `Question "${questionId}" not found.`);
      }

      const refreshToken = `refresh-${randomBytes(4).toString("hex")}`;
      assertAndReserveOutermostRun(projectId, refreshToken);
      let refreshResult: Awaited<ReturnType<V2AgentRunner["runAnswerRefreshSynthesis"]>>;
      try {
        lastErrorByProject.delete(projectId);
        refreshResult = await agentRunner.runAnswerRefreshSynthesis(projectId, projectDir, {
          questionId,
          ...(choice !== undefined ? { choice } : {}),
        });
      } finally {
        releaseOutermostRun(projectId, refreshToken, { allowDrain: true });
      }

      emitChanged(projectId);
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, {
        state,
        clearedStaleReason: refreshResult.clearedStaleReason,
        ...(refreshResult.synthesisError !== undefined ? { synthesisError: refreshResult.synthesisError } : {}),
        ...(refreshResult.stopped ? { stopped: true } : {}),
      });
    });
  }

  async function handleUpsertSourceSamplingRecord(
    projectId: string,
    rawSourceName: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      let safeSourceName: string;
      try {
        safeSourceName = assertSafeRelativePath(rawSourceName.trim(), "sourceName");
      } catch (err) {
        throw new V2HttpError(400, err instanceof Error ? err.message : "Invalid sourceName.");
      }

      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Saving a source sampling record requires a JSON object.");
      }
      const req = body as Partial<V2UpsertSourceSamplingRecordRequest>;
      if (typeof req.sampledPopulation !== "string" || req.sampledPopulation.trim() === "") {
        throw new V2HttpError(400, "sampledPopulation must be a non-empty string.");
      }
      if (typeof req.sampleIdSystem !== "string" || req.sampleIdSystem.trim() === "") {
        throw new V2HttpError(400, "sampleIdSystem must be a non-empty string.");
      }
      if (typeof req.cohortId !== "string" || req.cohortId.trim() === "") {
        throw new V2HttpError(400, "cohortId must be a non-empty string.");
      }
      if (typeof req.sourceHash !== "string" || req.sourceHash.trim() === "") {
        throw new V2HttpError(400, "sourceHash is required and must be a non-empty string.");
      }
      const expectedSourceHash = req.sourceHash.trim();
      let sampleIdColumn: string | undefined;
      if (req.sampleIdColumn !== undefined) {
        if (typeof req.sampleIdColumn !== "string" || req.sampleIdColumn.trim() === "") {
          throw new V2HttpError(400, "sampleIdColumn must be a non-empty string when provided.");
        }
        sampleIdColumn = req.sampleIdColumn.trim();
      }

      const idRefreshWarnings: string[] = [];
      let savedRecord!: SourceSamplingRecord;
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const sourcesDir = await resolveSafeProjectPath(projectDir, SOURCES_DIR, SOURCES_DIR);
        const sourceFullPath = await resolveStrictFileInside(sourcesDir, safeSourceName, "sourceName");
        const actualHash = await sha256File(sourceFullPath);
        if (expectedSourceHash !== actualHash) {
          throw new V2HttpError(
            409,
            `Source "${safeSourceName}" on disk has changed (expected SHA-256 ${expectedSourceHash}, found ${actualHash}). Reload and confirm the current version.`,
          );
        }

        const fileKind = await classifyInputFileFromPath(sourceFullPath, safeSourceName);
        let normalizedHeaders: string[] | undefined;
        if (fileKind === "tabular") {
          try {
            normalizedHeaders = await readCsvHeaderStreaming(sourceFullPath, safeSourceName);
          } catch (err) {
            throw new V2HttpError(
              400,
              `Could not parse column headers from "${safeSourceName}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        const isTabularSource = fileKind === "tabular" || (normalizedHeaders !== undefined && normalizedHeaders.length > 0);
        if (isTabularSource) {
          if (sampleIdColumn === undefined) {
            throw new V2HttpError(400, `sampleIdColumn is required for tabular source "${safeSourceName}".`);
          }
          if (normalizedHeaders !== undefined && !normalizedHeaders.includes(sampleIdColumn)) {
            throw new V2HttpError(
              400,
              `sampleIdColumn "${sampleIdColumn}" was not found in "${safeSourceName}" headers (${normalizedHeaders.join(", ")}).`,
            );
          }
        }

        const project = await readProject(projectDir);
        const now = new Date().toISOString();
        const validatedRecord = validateSourceSamplingRecord(
          {
            sourceFile: safeSourceName,
            sourceHash: actualHash,
            sampledPopulation: req.sampledPopulation!.trim(),
            sampleIdSystem: req.sampleIdSystem!.trim(),
            ...(sampleIdColumn !== undefined ? { sampleIdColumn } : {}),
            cohortId: req.cohortId!.trim(),
            confirmedBy: "scientist",
            confirmedAt: now,
          },
          `sourceSamplingRecords["${safeSourceName}"]`,
        );
        savedRecord = {
          ...validatedRecord,
          ...(sampleIdColumn !== undefined ? { sampleIdColumn } : {}),
        };
        const nextRecords: Record<string, SourceSamplingRecord> = {
          ...(project.sourceSamplingRecords ?? {}),
          [safeSourceName]: savedRecord,
        };

        let projectWithRefreshedChecks = project;
        if (isTabularSource) {
          const nextChecks: Record<string, Check> = { ...project.checks };
          let anyCheckUpdated = false;
          const fileHashCache = new Map<string, string>([[sourceFullPath, actualHash]]);
          const tabularExtractionCache = new Map<string, CachedTabularExtraction>();
          for (const [checkId, check] of Object.entries(project.checks)) {
            if (check.kind !== "data" || isCorruptCheckPlaceholder(check)) continue;
            if (!check.declaredInputs.includes(safeSourceName)) continue;
            const recordedHash =
              check.lastRun?.inputHashes !== undefined && Object.hasOwn(check.lastRun.inputHashes, safeSourceName)
                ? check.lastRun.inputHashes[safeSourceName]
                : undefined;
            const matchesExactVersion =
              recordedHash !== undefined
                ? recordedHash === actualHash
                : check.dataUnit.inputHashes.includes(actualHash);
            if (!matchesExactVersion) continue;

            let allInputsMatchVersion = true;
            for (const inp of check.declaredInputs) {
              try {
                const inpSafe = assertSafeRelativePath(inp, "declaredInputs");
                const inpFull = await resolveStrictFileInside(sourcesDir, inpSafe, "declaredInputs");
                const inpExpected =
                  check.lastRun?.inputHashes !== undefined && Object.hasOwn(check.lastRun.inputHashes, inp)
                    ? check.lastRun.inputHashes[inp]
                    : undefined;
                if (inpExpected !== undefined) {
                  let inpActual = fileHashCache.get(inpFull);
                  if (inpActual === undefined) {
                    inpActual = inpSafe === safeSourceName ? actualHash : await sha256File(inpFull);
                    fileHashCache.set(inpFull, inpActual);
                  }
                  if (inpActual !== inpExpected) {
                    allInputsMatchVersion = false;
                    break;
                  }
                }
              } catch {
                allInputsMatchVersion = false;
                break;
              }
            }
            if (!allInputsMatchVersion) continue;

            try {
              const refreshedUnit = await buildDataUnitForInputs(projectDir, check.declaredInputs, {
                ...(check.dataUnit.unitColumn !== undefined ? { unitColumn: check.dataUnit.unitColumn } : {}),
                ...(check.dataUnit.unitKind !== undefined ? { unitKind: check.dataUnit.unitKind } : {}),
                ...(check.dataUnit.studyId !== undefined ? { studyId: check.dataUnit.studyId } : {}),
                cohortIds: check.dataUnit.cohortIds,
                derivedFromHashes: check.dataUnit.derivedFromHashes,
                ...(check.lastRun?.inputFileKinds !== undefined ? { inputFileKinds: check.lastRun.inputFileKinds } : {}),
                sourceSamplingRecords: nextRecords,
                fileHashCache,
                tabularExtractionCache,
                strictTabularErrors: true,
              });
              const {
                unitColumn: _oldUnitColumn,
                unitColumnByInput: _oldUnitColumnByInput,
                unitIdHashes: _oldUnitIdHashes,
                hasMissingUnitIds: _oldHasMissingUnitIds,
                ...restDataUnit
              } = check.dataUnit;
              const nextDataUnit: DataUnit = {
                ...restDataUnit,
                unitIds: refreshedUnit.unitIds,
                ...(refreshedUnit.unitColumn !== undefined ? { unitColumn: refreshedUnit.unitColumn } : {}),
                ...(refreshedUnit.unitColumnByInput !== undefined
                  ? { unitColumnByInput: refreshedUnit.unitColumnByInput }
                  : {}),
                ...(refreshedUnit.hasMissingUnitIds === true ? { hasMissingUnitIds: true } : {}),
              };
              nextChecks[checkId] = {
                ...check,
                dataUnit: nextDataUnit,
              };
              anyCheckUpdated = true;
            } catch (refreshErr) {
              // Keep existing check dataUnit unchanged, but surface a clear warning to the caller & log.
              const reason = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
              const warning = `Could not refresh sample IDs for check "${checkId}": ${reason}`;
              idRefreshWarnings.push(warning);
              console.warn(`[v2/sampling-record] ${warning}`);
            }
          }
          if (anyCheckUpdated) {
            projectWithRefreshedChecks = { ...project, checks: nextChecks };
          }
        }

        const updatedProject = updateProjectMeta(
          projectWithRefreshedChecks,
          { sourceSamplingRecords: nextRecords },
          now,
        );
        await writeProject(projectDir, updatedProject);
        try {
          await writeDraftMarkdownFile(projectDir, updatedProject);
        } catch (draftErr) {
          // Roll back project.json before propagating so Undo is NEVER cleared if the save reports an error.
          try {
            await writeProject(projectDir, project);
          } catch (rollbackErr) {
            const draftMsg = draftErr instanceof Error ? draftErr.message : String(draftErr);
            const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
            throw new Error(
              `Failed to write DRAFT.md (${draftMsg}); rollback of project.json also failed (${rollbackMsg})`,
              { cause: draftErr },
            );
          }
          throw draftErr;
        }
        await invalidateUndoForScientistEdit(projectId, projectDir);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      const state = await buildProjectState(projectId, projectDir);
      const payload: V2UpsertSourceSamplingRecordResponse = {
        record: savedRecord,
        state,
        ...(idRefreshWarnings.length > 0
          ? {
              warnings: idRefreshWarnings,
              idRefreshWarning: idRefreshWarnings.join("; "),
            }
          : {}),
      };
      sendJson(response, payload);
    });
  }

  async function handleSelectQuestion(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Selecting a question requires a JSON object.");
      }
      const req = body as Partial<V2SelectQuestionRequest>;
      if (typeof req.question !== "string" || req.question.trim() === "") {
        throw new V2HttpError(400, "Selected question must be a non-empty string.");
      }
      if (req.startRun !== undefined && typeof req.startRun !== "boolean") {
        throw new V2HttpError(400, "startRun must be a boolean.");
      }
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);
      const selectedQuestion = req.question.trim();

      const shouldStartRun = req.startRun !== false;
      let reservedRunToken: string | undefined;
      if (shouldStartRun) {
        reservedRunToken = `run-${randomBytes(4).toString("hex")}`;
        assertAndReserveOutermostRun(projectId, reservedRunToken);
      }

      let handedOffToRun = false;
      let shouldRunFollowUpDirection = false;
      try {
        await withProjectLock(projectDir, async () => {
          if (deletingProjects.has(projectId)) {
            throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
          }
          const project = await readProject(projectDir);
          const now = new Date().toISOString();
          let updatedProject = updateProjectMeta(
            project,
            {
              question: selectedQuestion,
              suggestedQuestions: null,
              answerSummary: null,
            },
            now,
          );
          updatedProject = autoSkipOpenDirectionBrief(updatedProject, now);
          await writeProject(projectDir, updatedProject);
          if (reservedRunToken !== undefined) {
            // Consume prior snapshots without flagging our own pre-launch reservedRunToken as edited-during-run.
            await consumeAllOtherSnapshots(projectDir);
          } else {
            await invalidateUndoForScientistEdit(projectId, projectDir);
          }
          await writeDraftMarkdownFile(projectDir, updatedProject);
          bumpProjectRevision(projectId);
        });

        if (shouldStartRun) {
          lastErrorByProject.delete(projectId);
          handedOffToRun = true;
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "intake",
            ({ onWorkerIngested }) =>
              agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, { onWorkerIngested }),
            { reservedRunToken },
          );
        }
      } catch (err) {
        if (reservedRunToken !== undefined && !handedOffToRun) {
          releaseOutermostRun(projectId, reservedRunToken);
        }
        throw err;
      }

      emitChanged(projectId, { bump: shouldStartRun });
      sendJson(response, await buildProjectState(projectId, projectDir), shouldStartRun ? 202 : 200);
    });
  }

  async function handleStartDirection(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Starting a direction check requires a JSON object.");
      }
      const req = body as Partial<V2StartDirectionRequest>;
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      const reservedRunToken = `dir-${randomBytes(4).toString("hex")}`;
      assertAndReserveOutermostRun(projectId, reservedRunToken);
      let handedOffToRun = false;
      try {
        const project = await readProject(projectDir);
        const sources = await inspectSourcesQuick(projectDir, { fetchedSources: project.fetchedSources ?? [] });
        if (sources.length === 0) {
          throw new V2HttpError(400, "Add at least one source file before running a direction check.");
        }
        if (project.claims.some((c) => c.retiredAt === undefined)) {
          throw new V2HttpError(409, "Direction check is only available before findings exist on this project.");
        }
        lastErrorByProject.delete(projectId);
        handedOffToRun = true;
        await launchDirectionGrillRun(projectId, projectDir, choice, { reservedRunToken });
      } catch (err) {
        if (!handedOffToRun) {
          releaseOutermostRun(projectId, reservedRunToken);
        }
        throw err;
      }

      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleResolveDirection(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Resolving direction requires a JSON object.");
      }
      const req = body as Partial<V2ResolveDirectionRequest>;
      if (req.action !== "apply" && req.action !== "skip") {
        throw new V2HttpError(400, 'action must be "apply" or "skip".');
      }
      if (req.allowWebSearch !== undefined && typeof req.allowWebSearch !== "boolean") {
        throw new V2HttpError(400, "allowWebSearch must be a boolean.");
      }
      if (req.allowWebSearch === true && (await readSearchState(projectDir)).allowWebSearch !== true) {
        throw new V2HttpError(
          403,
          "Web search is turned off for this project. Turn Web search on to allow web search.",
        );
      }
      let parsedAnswers: Record<string, DirectionAnswer> | undefined;
      if (req.answers !== undefined) {
        if (!isPlainObject(req.answers)) {
          throw new V2HttpError(400, "answers must be an object mapping question IDs to answers.");
        }
        parsedAnswers = {};
        for (const [qId, rawAns] of Object.entries(req.answers)) {
          if (!isPlainObject(rawAns)) {
            throw new V2HttpError(400, `answers["${qId}"] must be an object.`);
          }
          if (rawAns.optionId !== undefined && typeof rawAns.optionId !== "string") {
            throw new V2HttpError(400, `answers["${qId}"].optionId must be a string.`);
          }
          if (rawAns.otherText !== undefined) {
            if (typeof rawAns.otherText !== "string") {
              throw new V2HttpError(400, `answers["${qId}"].otherText must be a string.`);
            }
            if (rawAns.otherText.trim().length > MAX_NOTE_LENGTH) {
              throw new V2HttpError(
                400,
                `Custom direction answer must be at most ${MAX_NOTE_LENGTH} characters.`,
              );
            }
          }
          parsedAnswers[qId] = {
            ...(typeof rawAns.optionId === "string" ? { optionId: rawAns.optionId } : {}),
            ...(typeof rawAns.otherText === "string" ? { otherText: rawAns.otherText } : {}),
          };
        }
      }
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      // If the user skips while the direction grill is still scanning, abort the in-flight direction run cleanly
      // and wait for its slot to release; any non-direction active run still receives 409 Conflict below.
      let abortedInFlightDirection = false;
      if (req.action === "skip") {
        const inFlightDirection = activeDirectionGrillByProject.get(projectId);
        if (
          inFlightDirection !== undefined &&
          !autopilot.readStatus(projectId).isRunning &&
          listMergedActiveRuns(projectId).every((r) => r.kind === "direction" || r.background === true)
        ) {
          abortedInFlightDirection = true;
          await inFlightDirection.launched.stop();
          await inFlightDirection.settled.catch(() => {});
        }
      }

      const reservedRunToken = `run-${randomBytes(4).toString("hex")}`;
      assertAndReserveOutermostRun(projectId, reservedRunToken);

      let handedOffToRun = false;
      let shouldRunFollowUpDirection = false;
      try {
        await withProjectLock(projectDir, async () => {
          if (deletingProjects.has(projectId)) {
            throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
          }
          if (req.allowWebSearch === true && (await readSearchState(projectDir)).allowWebSearch !== true) {
            throw new V2HttpError(
              403,
              "Web search is turned off for this project. Turn Web search on to allow web search.",
            );
          }
          const project = await readProject(projectDir);
          if (project.claims.some((c) => c.retiredAt === undefined)) {
            throw new V2HttpError(409, "Cannot resolve direction questions after findings already exist.");
          }
          const brief = project.directionBrief;
          const now = new Date().toISOString();

          let nextQuestion = project.question;
          let nextGuidance: ProjectGuidanceItem[] | undefined;
          let nextBrief: ProjectDirectionBrief;

          if (req.action === "apply") {
            if (!brief || brief.questions.length === 0) {
              throw new V2HttpError(400, "No direction questions are available to apply.");
            }
            if (brief.status !== "awaiting-user") {
              throw new V2HttpError(409, "Direction brief has already been resolved.");
            }
            const guidanceList: ProjectGuidanceItem[] = [...(project.guidance ?? [])];
            const existingTexts = new Set(guidanceList.map((g) => g.text.trim().toLowerCase()));
            const existingIds = new Set(guidanceList.map((g) => g.id));
            const normalizedAnswers: Record<string, DirectionAnswer> = {};
            const wasBlankQuestion = project.question.trim() === "";

            for (const q of brief.questions) {
              const rawAns = parsedAnswers?.[q.id];
              const trimmedOther = rawAns?.otherText?.trim();
              let chosenText: string;
              if (trimmedOther !== undefined && trimmedOther.length > 0) {
                if (trimmedOther.length > MAX_NOTE_LENGTH) {
                  throw new V2HttpError(
                    400,
                    `Custom direction answer must be at most ${MAX_NOTE_LENGTH} characters.`,
                  );
                }
                chosenText = trimmedOther;
                normalizedAnswers[q.id] = { otherText: chosenText };
              } else if (rawAns?.optionId !== undefined) {
                const chosenOption = q.options.find((opt) => opt.id === rawAns.optionId);
                if (chosenOption === undefined) {
                  throw new V2HttpError(400, "Unknown option selected for direction question.");
                }
                chosenText = chosenOption.label.trim();
                normalizedAnswers[q.id] = { optionId: chosenOption.id };
              } else {
                const chosenOption = q.options.find((opt) => opt.recommended === true) ?? q.options[0]!;
                chosenText = chosenOption.label.trim();
                normalizedAnswers[q.id] = { optionId: chosenOption.id };
              }

              if (q.effect === "sets-question" && wasBlankQuestion) {
                nextQuestion = chosenText;
              } else if (q.effect === "focus") {
                const key = chosenText.toLowerCase();
                if (!existingTexts.has(key) && guidanceList.length < 50) {
                  let guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
                  while (existingIds.has(guidanceId)) {
                    guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
                  }
                  existingIds.add(guidanceId);
                  existingTexts.add(key);
                  guidanceList.push({
                    id: guidanceId,
                    text: chosenText,
                    createdAt: now,
                  });
                }
              }
            }

            if (guidanceList.length !== (project.guidance ?? []).length) {
              nextGuidance = guidanceList;
            }
            const onlyAskedMainQuestion =
              brief.questions.length > 0 && brief.questions.every((q) => q.effect === "sets-question");
            if (wasBlankQuestion && onlyAskedMainQuestion && nextQuestion.trim() !== "") {
              shouldRunFollowUpDirection = true;
            }
            nextBrief = {
              ...brief,
              status: "applied",
              answers: normalizedAnswers,
              resolvedBy: "scientist",
              resolvedAt: now,
            };
          } else {
            if (
              !abortedInFlightDirection &&
              (brief?.status === "applied" || brief?.status === "skipped")
            ) {
              throw new V2HttpError(409, "Direction questions have already been resolved.");
            }
            // action === "skip": if the project question was blank and a sets-question prompt exists,
            // fall back to its recommended option so Skip launches a real investigation immediately.
            if (project.question.trim() === "") {
              const setsQuestion = brief?.questions.find((q) => q.effect === "sets-question");
              const fallbackOption =
                setsQuestion?.options.find((opt) => opt.recommended === true) ?? setsQuestion?.options[0];
              if (fallbackOption !== undefined) {
                nextQuestion = fallbackOption.label.trim();
              }
            }
            nextBrief = {
              ...(brief ?? { questions: [], createdAt: now }),
              status: "skipped",
              resolvedBy: "scientist",
              resolvedAt: now,
            };
          }

          let updatedProject = updateProjectMeta(
            project,
            {
              question: nextQuestion,
              directionBrief: nextBrief,
              suggestedQuestions: null,
              answerSummary: null,
            },
            now,
          );
          if (nextGuidance !== undefined) {
            updatedProject = { ...updatedProject, guidance: nextGuidance };
          }
          await writeProject(projectDir, updatedProject);
          await consumeAllOtherSnapshots(projectDir);
          await writeDraftMarkdownFile(projectDir, updatedProject);
          bumpProjectRevision(projectId);
        });

        lastErrorByProject.delete(projectId);
        handedOffToRun = true;
        if (shouldRunFollowUpDirection) {
          await launchDirectionGrillRun(projectId, projectDir, choice, { reservedRunToken });
        } else {
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "intake",
            ({ onWorkerIngested }) =>
              agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, { onWorkerIngested }),
            {
              reservedRunToken,
              ...(req.allowWebSearch === false ? { suppressAutoRecommend: true } : {}),
            },
          );
        }
      } catch (err) {
        if (!handedOffToRun) {
          releaseOutermostRun(projectId, reservedRunToken);
        }
        throw err;
      }

      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleSearchSources(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Search request requires a JSON object.");
      }
      const req = body as Partial<V2SearchRequest>;
      if (req.query !== undefined && typeof req.query !== "string") {
        throw new V2HttpError(400, "Search query must be a string.");
      }
      if (req.claimId !== undefined && !isValidId(req.claimId)) {
        throw new V2HttpError(400, `Invalid claimId "${String(req.claimId)}".`);
      }
      if (req.questionId !== undefined && (typeof req.questionId !== "string" || !isValidId(req.questionId.trim()))) {
        throw new V2HttpError(400, `Invalid questionId "${String(req.questionId)}".`);
      }
      const requestedQuestionId = req.questionId?.trim();
      if (req.kind !== undefined && req.kind !== "papers" && req.kind !== "data" && req.kind !== "any") {
        throw new V2HttpError(400, `Invalid search kind "${String(req.kind)}".`);
      }
      if (req.recommendOnly !== undefined && typeof req.recommendOnly !== "boolean") {
        throw new V2HttpError(400, "recommendOnly must be a boolean.");
      }
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      let effectiveQuestionId = requestedQuestionId;
      if (req.claimId !== undefined || requestedQuestionId !== undefined) {
        const currentProject = await readProject(projectDir);
        const normalizedQuestions = getNormalizedProjectQuestions(currentProject);
        const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
        if (
          requestedQuestionId !== undefined &&
          !normalizedQuestions.some((q) => q.id === requestedQuestionId)
        ) {
          throw new V2HttpError(404, `Question "${requestedQuestionId}" not found.`);
        }
        if (req.claimId !== undefined) {
          const targetClaim = currentProject.claims.find((c) => c.id === req.claimId);
          if (!targetClaim) {
            throw new V2HttpError(404, `Claim "${req.claimId}" not found.`);
          }
          if (targetClaim.retiredAt !== undefined) {
            throw new V2HttpError(409, `Cannot search for retired claim "${req.claimId}".`);
          }
          const claimQuestionIds = getClaimQuestionIds(targetClaim, primaryQuestionId);
          if (requestedQuestionId !== undefined) {
            if (!claimQuestionIds.includes(requestedQuestionId)) {
              throw new V2HttpError(
                409,
                `Claim "${req.claimId}" does not belong to question "${requestedQuestionId}".`,
              );
            }
          } else {
            effectiveQuestionId = claimQuestionIds[0];
          }
        }
      }

      const persistedWebSearch = (await readSearchState(projectDir)).allowWebSearch === true;
      if (!persistedWebSearch) {
        throw new V2HttpError(403, "Web search is turned off for this project. Turn Web search on to search online.");
      }
      const recommendOnly = req.recommendOnly !== false;
      lastErrorByProject.delete(projectId);
      const searchOptions = {
        ...(req.query !== undefined && req.query.trim() !== "" ? { query: req.query.trim() } : {}),
        ...(req.claimId !== undefined ? { claimId: req.claimId } : {}),
        ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
        ...(req.kind !== undefined ? { kind: req.kind } : {}),
        ...(recommendOnly ? { recommendOnly: true } : {}),
        requirePersistedWebSearch: true,
        ...(choice !== undefined ? { choice } : {}),
      };
      const launched = await launchTrackedUserRun(
        projectId,
        projectDir,
        "search",
        async () => {
          if ((await readSearchState(projectDir)).allowWebSearch !== true) {
            throw new V2HttpError(403, "Web search is turned off for this project. Turn Web search on to search online.");
          }
          return agentRunner.startSearchRun(projectId, projectDir, searchOptions);
        },
        effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : undefined,
      );
      emitChanged(projectId);
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { runId: launched.runId, state }, 202);
    });
  }

  async function handleRemoveSource(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Removing a source requires a JSON object.");
      }
      const req = body as Partial<V2RemoveSourceRequest>;
      if (typeof req.sourceName !== "string" || req.sourceName.trim() === "") {
        throw new V2HttpError(400, "sourceName must be a non-empty relative path.");
      }
      const safeSourceName = assertSafeRelativePath(req.sourceName.trim(), "sourceName");

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const fileExists = await checkProjectSourceFileExists(projectDir, safeSourceName);

        const matchingFetched = (project.fetchedSources ?? []).filter((rec) => rec.relPath === safeSourceName);
        const affectedCheckIds = new Set<string>();
        for (const check of Object.values(project.checks)) {
          if (check.declaredInputs.includes(safeSourceName) || check.passage?.sourceFile === safeSourceName) {
            affectedCheckIds.add(check.id);
          }
        }

        if (!fileExists && matchingFetched.length === 0 && affectedCheckIds.size === 0) {
          throw new V2HttpError(404, `Source "${safeSourceName}" not found.`);
        }

        // Snapshot original project/claims/affected check.json files before mutating
        // so any failure during blocklist write, project write, or unlink rolls back cleanly.
        // Search-state blocklist changes are rolled back transactionally via withSearchStateLock
        // so concurrent PATCH /search-settings toggles are never clobbered.
        const [projectPath, claimsPath] = await Promise.all([
          resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE),
          resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE),
        ]);
        const [originalProjectJson, originalClaimsJson] = await Promise.all([
          readFile(projectPath, "utf8"),
          readFile(claimsPath, "utf8"),
        ]);
        const originalAffectedChecks = new Map<string, string>();
        for (const checkId of affectedCheckIds) {
          const checkJsonPath = await resolveSafeProjectPath(
            projectDir,
            `${CHECKS_DIR}/${checkId}/check.json`,
            `checks/${checkId}/check.json`,
          );
          const checkText = await readFile(checkJsonPath, "utf8").catch((err: unknown) => {
            if (isErrnoWithCode(err, "ENOENT")) return undefined;
            throw err;
          });
          if (checkText !== undefined) {
            originalAffectedChecks.set(checkJsonPath, checkText);
          }
        }

        const now = new Date().toISOString();
        const onDiskHashesBefore = await readOnDiskCheckHashes(projectDir, project);
        const evaluatedBefore = evaluateProject(project, onDiskHashesBefore);

        const nextChecks: Record<string, Check> = {};
        for (const [checkId, check] of Object.entries(project.checks)) {
          if (affectedCheckIds.has(checkId)) {
            const existingRemoved = check.sourceRemovedFiles ?? [];
            const nextRemoved = existingRemoved.includes(safeSourceName)
              ? existingRemoved
              : [...existingRemoved, safeSourceName];
            nextChecks[checkId] = { ...check, verdict: "stale", sourceRemovedFiles: nextRemoved };
          } else {
            nextChecks[checkId] = check;
          }
        }

        const normalizedQuestions = getNormalizedProjectQuestions(project);
        const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
        const retiredEvidenceByParent = new Map<string, string[]>();
        const retiredClaimIds = new Set<string>();
        const affectedQuestionIds = new Set<string>();

        for (const claim of project.claims) {
          if (claim.retiredAt !== undefined) continue;
          const supersededCheckIds = computeSupersededCheckIdsForClaim(
            claim,
            project.checks,
            evaluatedBefore.checkFreshness,
          );
          const activeEvidence = claim.evidence.filter((link) => !supersededCheckIds.has(link.checkId));
          const touchesAffected = activeEvidence.some((link) => affectedCheckIds.has(link.checkId));
          if (touchesAffected) {
            for (const qId of getClaimQuestionIds(claim, primaryQuestionId)) {
              affectedQuestionIds.add(qId);
            }
          }
          if (activeEvidence.length === 0 || !touchesAffected) continue;
          const allActiveEvidenceSourceRemoved = activeEvidence.every((link) => {
            const linked = Object.hasOwn(nextChecks, link.checkId) ? nextChecks[link.checkId] : undefined;
            return linked?.sourceRemovedFiles !== undefined && linked.sourceRemovedFiles.length > 0;
          });
          if (!allActiveEvidenceSourceRemoved) continue;
          retiredClaimIds.add(claim.id);
          const parentEvidenceIds = [
            ...claim.evidence.filter((e) => e.role !== "context").map((e) => e.checkId),
            ...(claim.refinedFromCheckIds ?? []),
          ];
          if (parentEvidenceIds.length > 0) {
            retiredEvidenceByParent.set(claim.id, parentEvidenceIds);
          }
        }

        // Also mark any question whose stored Answer directly cites an affected check or whose retired claim linked it
        // when no live claim referenced the removed source.
        if (affectedCheckIds.size > 0) {
          for (const q of normalizedQuestions) {
            if (q.answerSummary !== undefined) {
              for (const checkId of affectedCheckIds) {
                if (q.answerSummary.includes(`{{${checkId}:`)) {
                  affectedQuestionIds.add(q.id);
                  break;
                }
              }
            }
          }
          if (affectedQuestionIds.size === 0) {
            for (const claim of project.claims) {
              if (claim.evidence.some((link) => affectedCheckIds.has(link.checkId))) {
                for (const qId of getClaimQuestionIds(claim, primaryQuestionId)) {
                  affectedQuestionIds.add(qId);
                }
              }
            }
          }
        }

        const retiredReason = `Source removed: ${safeSourceName}`;
        const nextClaims = project.claims.map((claim) => {
          if (retiredClaimIds.has(claim.id)) {
            return {
              ...claim,
              retiredAt: now,
              retiredReason,
              retiredKind: "source-removed" as const,
              updatedAt: now,
            };
          }
          if (claim.refinedFrom !== undefined && retiredEvidenceByParent.has(claim.refinedFrom)) {
            const preserved = Array.from(
              new Set([...(claim.refinedFromCheckIds ?? []), ...retiredEvidenceByParent.get(claim.refinedFrom)!]),
            );
            return { ...claim, refinedFromCheckIds: preserved, updatedAt: now };
          }
          return claim;
        });

        const nextTrackedChanges = project.trackedChanges.map((item) =>
          item.status === "pending" && retiredClaimIds.has(item.claimId)
            ? { ...item, status: "rejected" as const, resolvedAt: now, resolvedBy: "scientist" as const }
            : item,
        );

        const remainingFetched = (project.fetchedSources ?? []).filter((rec) => rec.relPath !== safeSourceName);
        let remainingSamplingRecords = project.sourceSamplingRecords;
        if (remainingSamplingRecords !== undefined && Object.hasOwn(remainingSamplingRecords, safeSourceName)) {
          const { [safeSourceName]: _droppedSampling, ...restSampling } = remainingSamplingRecords;
          remainingSamplingRecords = Object.keys(restSampling).length > 0 ? restSampling : undefined;
        }
        const {
          fetchedSources: _droppedFetched,
          sourceSamplingRecords: _droppedSamplingRecords,
          ...projectBase
        } = project;
        let updatedProject: DraftProject = {
          ...projectBase,
          checks: nextChecks,
          claims: nextClaims,
          trackedChanges: nextTrackedChanges,
          ...(remainingFetched.length > 0 ? { fetchedSources: remainingFetched } : {}),
          ...(remainingSamplingRecords !== undefined ? { sourceSamplingRecords: remainingSamplingRecords } : {}),
          updatedAt: now,
        };
        updatedProject = markQuestionsAnswerStale(updatedProject, affectedQuestionIds, "source-removed", now);

        const addedUrlsToRollback: string[] = [];
        const addedDoisToRollback: string[] = [];
        const priorBlockedDois = new Set<string>();
        try {
          if (matchingFetched.length > 0) {
            await withSearchStateLock(projectDir, async () => {
              const beforeState = await readSearchState(projectDir);
              const priorUrls = new Set(beforeState.blockedUrls);
              for (const doi of beforeState.blockedDois) {
                priorBlockedDois.add(doi);
              }
              for (const rec of matchingFetched) {
                const afterState = await addBlockedSourceUnlocked(projectDir, {
                  url: rec.requestedUrl,
                  finalUrl: rec.finalUrl,
                  ...(rec.doi !== undefined ? { doi: rec.doi } : {}),
                });
                for (const u of afterState.blockedUrls) {
                  if (!priorUrls.has(u) && !addedUrlsToRollback.includes(u)) {
                    addedUrlsToRollback.push(u);
                  }
                }
                for (const d of afterState.blockedDois) {
                  if (!priorBlockedDois.has(d) && !addedDoisToRollback.includes(d)) {
                    addedDoisToRollback.push(d);
                  }
                }
              }
            });
          }
          await writeProject(projectDir, updatedProject);
          if (fileExists) {
            await removeProjectSourceFile(projectDir, safeSourceName);
          }
        } catch (err) {
          const rollbackErrors: string[] = [];
          const recordRollbackError = (label: string, rollbackErr: unknown): void => {
            const msg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
            rollbackErrors.push(`${label}: ${msg}`);
          };

          try {
            await writeTextAtomicFile(projectPath, originalProjectJson);
          } catch (rollbackErr) {
            recordRollbackError(PROJECT_FILE, rollbackErr);
          }
          try {
            await writeTextAtomicFile(claimsPath, originalClaimsJson);
          } catch (rollbackErr) {
            recordRollbackError(CLAIMS_FILE, rollbackErr);
          }
          for (const [checkJsonPath, originalText] of originalAffectedChecks.entries()) {
            try {
              await writeTextAtomicFile(checkJsonPath, originalText);
            } catch (rollbackErr) {
              recordRollbackError(`checks/${path.basename(path.dirname(checkJsonPath))}/check.json`, rollbackErr);
            }
          }
          if (addedUrlsToRollback.length > 0 || addedDoisToRollback.length > 0) {
            try {
              await withSearchStateLock(projectDir, async () => {
                for (const url of addedUrlsToRollback) {
                  await removeBlockedSourceUnlocked(projectDir, { url });
                }
                for (const doi of addedDoisToRollback) {
                  await removeBlockedSourceUnlocked(projectDir, { doi });
                }
                // Re-preserve any DOI that was already blocked before this call if a doi.org URL removal touched it.
                for (const doi of priorBlockedDois) {
                  const current = await readSearchState(projectDir);
                  if (!current.blockedDois.includes(doi)) {
                    await addBlockedSourceUnlocked(projectDir, { doi });
                  }
                }
              });
            } catch (rollbackErr) {
              recordRollbackError("v2-search-state.json", rollbackErr);
            }
          }

          if (rollbackErrors.length > 0) {
            const origMessage = err instanceof Error ? err.message : String(err);
            throw new Error(`${origMessage} (rollback also failed: ${rollbackErrors.join("; ")})`);
          }
          throw err;
        }

        await invalidateUndoForScientistEdit(projectId, projectDir);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleUpdateSearchSettings(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Updating search settings requires a JSON object.");
      }
      const req = body as Partial<V2SearchSettingsRequest>;
      if (typeof req.allowWebSearch !== "boolean") {
        throw new V2HttpError(400, "allowWebSearch must be a boolean.");
      }
      // Stored strictly in work/v2-search-state.json outside project.json so Undo stays valid.
      await setAllowWebSearch(projectDir, req.allowWebSearch);
      if (req.allowWebSearch === false) {
        autoRecommendPendingByProject.delete(projectId);
        abortProjectRecommendationDownloads(projectId, "web-search-disabled");
        for (const run of listMergedActiveRuns(projectId)) {
          if (run.kind === "search") {
            await agentRunner.stopRun(projectId, run.id);
          }
        }
      }
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleReadNewSources(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Reading new sources requires a JSON object.");
      }
      const req = body as Partial<V2ReadNewSourcesRequest>;
      if (
        !Array.isArray(req.sourceNames) ||
        req.sourceNames.length === 0 ||
        req.sourceNames.some((s) => typeof s !== "string" || s.trim() === "")
      ) {
        throw new V2HttpError(400, "sourceNames must be a non-empty array of source filenames.");
      }
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      lastErrorByProject.delete(projectId);
      const launched = await launchTrackedUserRun(projectId, projectDir, "read-new-sources", ({ onWorkerIngested }) =>
        agentRunner.startReadNewSourcesRun(projectId, projectDir, req.sourceNames!, {
          ...(choice !== undefined ? { choice } : {}),
          onWorkerIngested,
        }),
      );
      emitChanged(projectId);
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { runId: launched.runId, state }, 202);
    });
  }

  async function handleAskProject(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Ask request requires a JSON object.");
      }
      const req = body as Partial<V2AskRequest>;
      if (typeof req.prompt !== "string" || req.prompt.trim() === "") {
        throw new V2HttpError(400, "Prompt must be a non-empty string.");
      }
      if (req.kind !== undefined && req.kind !== "ask" && req.kind !== "literature") {
        throw new V2HttpError(400, `Invalid ask kind "${String(req.kind)}".`);
      }
      if (req.claimId !== undefined && !isValidId(req.claimId)) {
        throw new V2HttpError(400, `Invalid claimId "${String(req.claimId)}".`);
      }
      if (req.saveAsFocus !== undefined && typeof req.saveAsFocus !== "boolean") {
        throw new V2HttpError(400, "saveAsFocus must be a boolean.");
      }
      if (req.isHypothesis !== undefined && typeof req.isHypothesis !== "boolean") {
        throw new V2HttpError(400, "isHypothesis must be a boolean.");
      }
      if (req.allowWebSearch !== undefined && typeof req.allowWebSearch !== "boolean") {
        throw new V2HttpError(400, "allowWebSearch must be a boolean.");
      }
      if (req.planOnly !== undefined && typeof req.planOnly !== "boolean") {
        throw new V2HttpError(400, "planOnly must be a boolean.");
      }
      if (req.planOnly === true && req.claimId === undefined) {
        throw new V2HttpError(400, "planOnly requires a target claimId.");
      }
      if (req.runPlannedTests !== undefined && typeof req.runPlannedTests !== "boolean") {
        throw new V2HttpError(400, "runPlannedTests must be a boolean.");
      }
      if (req.runPlannedTests === true && req.claimId === undefined) {
        throw new V2HttpError(400, "runPlannedTests requires a target claimId.");
      }
      if (req.questionId !== undefined && (typeof req.questionId !== "string" || !isValidId(req.questionId.trim()))) {
        throw new V2HttpError(400, `Invalid questionId "${String(req.questionId)}".`);
      }
      const requestedQuestionId = req.questionId?.trim();

      const trimmedPrompt = req.prompt.trim();

      let effectiveQuestionId = requestedQuestionId;
      if (req.claimId !== undefined || requestedQuestionId !== undefined) {
        const currentProject = await readProject(projectDir);
        const normalizedQuestions = getNormalizedProjectQuestions(currentProject);
        const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
        if (
          requestedQuestionId !== undefined &&
          !normalizedQuestions.some((q) => q.id === requestedQuestionId)
        ) {
          throw new V2HttpError(404, `Question "${requestedQuestionId}" not found.`);
        }
        if (req.claimId !== undefined) {
          const targetClaim = currentProject.claims.find((c) => c.id === req.claimId);
          if (!targetClaim) {
            throw new V2HttpError(404, `Claim "${req.claimId}" not found.`);
          }
          if (targetClaim.retiredAt !== undefined) {
            throw new V2HttpError(
              409,
              req.saveAsFocus === true
                ? `Cannot attach guidance to retired claim "${req.claimId}".`
                : `Cannot target retired claim "${req.claimId}".`,
            );
          }
          const claimQuestionIds = getClaimQuestionIds(targetClaim, primaryQuestionId);
          if (requestedQuestionId !== undefined) {
            if (!claimQuestionIds.includes(requestedQuestionId)) {
              throw new V2HttpError(
                409,
                `Claim "${req.claimId}" does not belong to question "${requestedQuestionId}".`,
              );
            }
          } else {
            effectiveQuestionId = claimQuestionIds[0];
          }
        }
      }

      // Save as a persistent Focus chip without launching an agent run.
      if (req.saveAsFocus === true) {
        if (trimmedPrompt.length > MAX_NOTE_LENGTH) {
          throw new V2HttpError(400, `Focus note must be at most ${MAX_NOTE_LENGTH} characters.`);
        }
        await withProjectLock(projectDir, async () => {
          if (deletingProjects.has(projectId)) {
            throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
          }
          const project = await readProject(projectDir);
          if ((project.guidance ?? []).length >= 50) {
            throw new V2HttpError(400, "Project guidance list is limited to 50 notes; remove older notes first.");
          }
          const normalizedQuestions = getNormalizedProjectQuestions(project);
          const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
          if (
            requestedQuestionId !== undefined &&
            !normalizedQuestions.some((q) => q.id === requestedQuestionId)
          ) {
            throw new V2HttpError(404, `Question "${requestedQuestionId}" not found.`);
          }
          if (req.claimId !== undefined) {
            const targetClaim = project.claims.find((c) => c.id === req.claimId);
            if (!targetClaim) {
              throw new V2HttpError(404, `Claim "${req.claimId}" not found.`);
            }
            if (targetClaim.retiredAt !== undefined) {
              throw new V2HttpError(409, `Cannot attach guidance to retired claim "${req.claimId}".`);
            }
            if (
              requestedQuestionId !== undefined &&
              !getClaimQuestionIds(targetClaim, primaryQuestionId).includes(requestedQuestionId)
            ) {
              throw new V2HttpError(
                409,
                `Claim "${req.claimId}" does not belong to question "${requestedQuestionId}".`,
              );
            }
          }
          const now = new Date().toISOString();
          const existingIds = new Set((project.guidance ?? []).map((g) => g.id));
          let guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
          while (existingIds.has(guidanceId)) {
            guidanceId = assertValidId(`guid-${randomBytes(4).toString("hex")}`, "guidanceId");
          }
          const guidanceItem: ProjectGuidanceItem = {
            id: guidanceId,
            text: trimmedPrompt,
            ...(req.claimId !== undefined ? { claimId: req.claimId } : {}),
            createdAt: now,
          };
          const updatedProject: DraftProject = {
            ...project,
            guidance: [...(project.guidance ?? []), guidanceItem],
            updatedAt: now,
          };
          await writeProject(projectDir, updatedProject);
          await invalidateUndoForScientistEdit(projectId, projectDir);
          await writeDraftMarkdownFile(projectDir, updatedProject);
          bumpProjectRevision(projectId);
        });
        emitChanged(projectId, { bump: false });
        const state = await buildProjectState(projectId, projectDir);
        sendJson(response, { runId: null, state }, 201);
        return;
      }

      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      lastErrorByProject.delete(projectId);

      // Route explicit web-search prompts directly to the isolated two-turn search run
      // (empty-workspace Turn A with webAccess: true -> verified local Turn B with webAccess: false),
      // ONLY when persisted project web-search consent is enabled and the caller did not force local-only (`allowWebSearch: false`).
      // NEVER pass `webAccess: true` into any analysis worker mounting the user's `sources/`.
      const searchIntent =
        req.planOnly !== true && req.allowWebSearch !== false && req.kind !== "literature" && req.isHypothesis !== true
          ? detectAskWebSearchIntent(trimmedPrompt)
          : ({ isSearch: false } as const);
      if (searchIntent.isSearch) {
        const persistedWebSearch = (await readSearchState(projectDir)).allowWebSearch === true;
        if (!persistedWebSearch) {
          if (req.allowWebSearch === true) {
            throw new V2HttpError(
              403,
              "Web search is turned off for this project. Turn Web search on to search online.",
            );
          }
          // When allowWebSearch was omitted and persisted consent is off, fall through to local-only ask.
        } else {
          const askSearchOptions = {
            query: trimmedPrompt,
            ...(req.claimId !== undefined ? { claimId: req.claimId } : {}),
            ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
            kind: searchIntent.kind,
            requirePersistedWebSearch: true,
            ...(choice !== undefined ? { choice } : {}),
          };
          await launchTrackedUserRun(
            projectId,
            projectDir,
            "search",
            async () => {
              // Re-check persisted web-search consent after undo-snapshot creation / source hashing
              // so a concurrent Web OFF toggle immediately blocks launching Turn A web access.
              if ((await readSearchState(projectDir)).allowWebSearch !== true) {
                throw new V2HttpError(
                  403,
                  "Web search is turned off for this project. Turn Web search on to search online.",
                );
              }
              return agentRunner.startSearchRun(projectId, projectDir, askSearchOptions);
            },
            effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : undefined,
          );
          emitChanged(projectId);
          sendJson(response, await buildProjectState(projectId, projectDir), 202);
          return;
        }
      }

      const isHypothesis = req.isHypothesis === true || detectHypothesisIntent(trimmedPrompt);
      const explicitWebProhibition = detectAskWebAccessProhibition(trimmedPrompt);
      await launchTrackedUserRun(
        projectId,
        projectDir,
        req.kind ?? "ask",
        ({ onWorkerIngested }) =>
          req.planOnly !== true && req.kind === "literature"
            ? agentRunner.startAskRun(projectId, projectDir, trimmedPrompt, {
                ...(req.claimId !== undefined ? { claimId: req.claimId } : {}),
                kind: "literature",
                ...(isHypothesis ? { isHypothesis: true } : {}),
                ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
                ...(choice !== undefined ? { choice } : {}),
              })
            : agentRunner.startOrchestratedAskRun(projectId, projectDir, trimmedPrompt, {
                ...(req.claimId !== undefined ? { claimId: req.claimId } : {}),
                ...(req.kind !== undefined ? { kind: req.kind } : {}),
                ...(isHypothesis ? { isHypothesis: true } : {}),
                ...(req.planOnly === true ? { planOnly: true } : {}),
                ...(req.runPlannedTests !== undefined ? { runPlannedTests: req.runPlannedTests } : {}),
                ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
                ...(choice !== undefined ? { choice } : {}),
                onWorkerIngested,
              }),
        {
          ...(req.allowWebSearch === false || req.planOnly === true || explicitWebProhibition
            ? { suppressAutoRecommend: true }
            : {}),
          ...(effectiveQuestionId !== undefined ? { questionId: effectiveQuestionId } : {}),
        },
      );
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleTestAll(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Test-all request requires a JSON object.");
      }
      const req = body as Partial<V2TestAllRequest>;
      if (req.questionId !== undefined && (typeof req.questionId !== "string" || !isValidId(req.questionId.trim()))) {
        throw new V2HttpError(400, `Invalid questionId "${String(req.questionId)}".`);
      }
      const requestedQuestionId = req.questionId?.trim();
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      const project = await readProject(projectDir);
      const hashes = await readOnDiskCheckHashes(projectDir, project);
      const evaluated = evaluateProject(project, hashes);
      const primaryQuestionId = getNormalizedProjectQuestions(project)[0]?.id ?? DEFAULT_QUESTION_ID;

      let targetIds: string[];
      if (Array.isArray(req.claimIds) && req.claimIds.length > 0) {
        targetIds = req.claimIds.filter((id): id is string => typeof id === "string" && isValidId(id));
      } else {
        targetIds = evaluated.claims
          .filter(
            (c) =>
              c.claim.retiredAt === undefined &&
              isHypothesisClaim(c, project.checks, evaluated.checkFreshness) &&
              (c.claim.needsData === undefined || c.claim.needsData.trim() === "") &&
              (requestedQuestionId === undefined ||
                getClaimQuestionIds(c.claim, primaryQuestionId).includes(requestedQuestionId)),
          )
          .map((c) => c.claim.id);
      }
      if (targetIds.length === 0) {
        throw new V2HttpError(400, "No runnable next tests are waiting.");
      }

      lastErrorByProject.delete(projectId);
      await launchTrackedUserRun(
        projectId,
        projectDir,
        "orchestrate",
        ({ onWorkerIngested }) =>
          agentRunner.startParallelNextTestsRun(projectId, projectDir, targetIds, {
            ...(choice !== undefined ? { choice } : {}),
            ...(requestedQuestionId !== undefined ? { questionId: requestedQuestionId } : {}),
            onWorkerIngested,
          }),
        requestedQuestionId !== undefined ? { questionId: requestedQuestionId } : undefined,
      );
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleAddRecommendation(
    projectId: string,
    recommendationId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // Capture read-queue epoch and abort signal synchronously before ANY await
    // (project resolution, request body parsing, provider settings, or recommendation lock)
    // so a Stop arriving at any point after request entry cancels automatic reading for this Add.
    const downloadStartEpoch = getReadQueueEpoch(projectId);
    const requestAbortSignal = getReadQueueSignal(projectId);
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readOptionalJsonBody(request);
      const req = isPlainObject(body) ? (body as Partial<V2AddRecommendationRequest>) : {};
      if (req.questionId !== undefined && (typeof req.questionId !== "string" || !isValidId(req.questionId.trim()))) {
        throw new V2HttpError(400, `Invalid questionId "${String(req.questionId)}".`);
      }
      const requestedQuestionId = req.questionId?.trim();
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      const wantsAnalyze = req.analyze !== false;

      await withRecommendationLock(projectId, async () => {
        const downloadAbortController = new AbortController();
        let activeDownloadControllers = recommendationDownloadAbortByProject.get(projectId);
        if (!activeDownloadControllers) {
          activeDownloadControllers = new Set();
          recommendationDownloadAbortByProject.set(projectId, activeDownloadControllers);
        }
        activeDownloadControllers.add(downloadAbortController);
        let result: Awaited<ReturnType<V2AgentRunner["addRecommendedSourceToProject"]>>;
        try {
          const searchStateBefore = await readSearchState(projectDir);
          const recBefore = searchStateBefore.recommendedSources.find((r) => r.id === recommendationId);
          if (recBefore !== undefined) {
            const currentSources = await inspectSourcesQuick(projectDir);
            const nonLocal = await filterRecommendationsAgainstLocalSources(
              projectDir,
              currentSources,
              [recBefore],
              options.pdfToolsFolder,
            );
            if (nonLocal.length === 0) {
              await removeRecommendedSource(projectDir, recommendationId);
              emitChanged(projectId);
              const state = await buildProjectState(projectId, projectDir);
              sendJson(response, { ok: true, alreadyLocal: true, analysisStarted: false, state }, 200);
              return;
            }
          }

          if (downloadAbortController.signal.aborted || searchStateBefore.allowWebSearch !== true) {
            throw new V2HttpError(
              403,
              "Web search is turned off for this project. Turn Web search on to download online recommendations.",
            );
          }

          // Download and promote FIRST (never 409 on active run).
          result = await agentRunner.addRecommendedSourceToProject(
            projectId,
            projectDir,
            recommendationId,
            {
              ...(choice !== undefined ? { choice } : {}),
              signal: downloadAbortController.signal,
            },
          );
          if (!result.ok) {
            if (downloadAbortController.signal.aborted || (await readSearchState(projectDir)).allowWebSearch !== true) {
              throw new V2HttpError(403, result.reason);
            }
            emitChanged(projectId);
            const state = await buildProjectState(projectId, projectDir);
            sendJson(response, { ok: false, reason: result.reason, state }, 200);
            return;
          }
        } finally {
          activeDownloadControllers.delete(downloadAbortController);
          if (activeDownloadControllers.size === 0) {
            recommendationDownloadAbortByProject.delete(projectId);
          }
        }

        let hasExistingFindings = false;
        let hasQuestion = false;
        await withProjectLock(projectDir, async () => {
          if (deletingProjects.has(projectId)) {
            throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
          }
          const project = await readProject(projectDir);
          hasExistingFindings = project.claims.some((c) => c.retiredAt === undefined);
          hasQuestion = project.question.trim() !== "";
          await invalidateUndoForScientistEdit(projectId, projectDir);
          await writeDraftMarkdownFile(projectDir, project);
          bumpProjectRevision(projectId);
        });

        if (!wantsAnalyze || requestAbortSignal.aborted || getReadQueueEpoch(projectId) !== downloadStartEpoch) {
          emitChanged(projectId, { bump: false });
          const state = await buildProjectState(projectId, projectDir);
          sendJson(response, { ok: true, relPath: result.relPath, analysisStarted: false, state }, 200);
          return;
        }

        // If an outermost run is active, queue this downloaded source for batched reading once the active run finishes.
        if (isOutermostRunActive(projectId)) {
          enqueueReadSources(projectId, projectDir, [result.relPath], requestedQuestionId, choice);
          emitChanged(projectId, { bump: false });
          const state = await buildProjectState(projectId, projectDir);
          sendJson(
            response,
            { ok: true, relPath: result.relPath, queuedForAnalysis: true, analysisStarted: false, state },
            200,
          );
          return;
        }

        // Otherwise reserve and launch analysis now; if launch fails AFTER download succeeded,
        // keep the downloaded file in sources/ and report analysisError cleanly.
        const reservedRunToken = `rec-${randomBytes(4).toString("hex")}`;
        let handedOffToRun = false;
        try {
          assertAndReserveOutermostRun(projectId, reservedRunToken);
          lastErrorByProject.delete(projectId);
          handedOffToRun = true;
          if (hasExistingFindings) {
            await launchTrackedUserRun(
              projectId,
              projectDir,
              "read-new-sources",
              ({ onWorkerIngested }) =>
                agentRunner.startReadNewSourcesRun(projectId, projectDir, [result.relPath], {
                  ...(choice !== undefined ? { choice } : {}),
                  ...(requestedQuestionId !== undefined ? { questionId: requestedQuestionId } : {}),
                  signal: requestAbortSignal,
                  onWorkerIngested,
                }),
              {
                reservedRunToken,
                ...(requestedQuestionId !== undefined ? { questionId: requestedQuestionId } : {}),
                abortSignal: requestAbortSignal,
              },
            );
          } else if (hasQuestion) {
            await launchTrackedUserRun(
              projectId,
              projectDir,
              "intake",
              ({ onWorkerIngested }) =>
                agentRunner.startOrchestratedIntakeRun(projectId, projectDir, choice, {
                  ...(requestedQuestionId !== undefined ? { questionId: requestedQuestionId } : {}),
                  signal: requestAbortSignal,
                  onWorkerIngested,
                }),
              {
                reservedRunToken,
                ...(requestedQuestionId !== undefined ? { questionId: requestedQuestionId } : {}),
                abortSignal: requestAbortSignal,
              },
            );
          } else {
            await launchDirectionGrillRun(
              projectId,
              projectDir,
              choice,
              { reservedRunToken, abortSignal: requestAbortSignal },
            );
          }
          emitChanged(projectId, { bump: true });
          const state = await buildProjectState(projectId, projectDir);
          sendJson(response, { ok: true, relPath: result.relPath, analysisStarted: true, state }, 200);
        } catch (err) {
          if (
            err instanceof ReadQueueCancelledError ||
            requestAbortSignal.aborted ||
            getReadQueueEpoch(projectId) !== downloadStartEpoch
          ) {
            if (!handedOffToRun) {
              releaseOutermostRun(projectId, reservedRunToken, { allowDrain: true });
            }
            emitChanged(projectId, { bump: false });
            const state = await buildProjectState(projectId, projectDir);
            sendJson(response, { ok: true, relPath: result.relPath, analysisStarted: false, state }, 200);
            return;
          }
          if (!handedOffToRun) {
            releaseOutermostRun(projectId, reservedRunToken, { allowDrain: false });
            if (err instanceof V2HttpError && err.status === 409) {
              enqueueReadSources(projectId, projectDir, [result.relPath], requestedQuestionId, choice);
              emitChanged(projectId, { bump: false });
              const state = await buildProjectState(projectId, projectDir);
              sendJson(
                response,
                { ok: true, relPath: result.relPath, queuedForAnalysis: true, analysisStarted: false, state },
                200,
              );
              return;
            }
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          emitChanged(projectId, { bump: false });
          const state = await buildProjectState(projectId, projectDir);
          sendJson(
            response,
            { ok: true, relPath: result.relPath, analysisStarted: false, analysisError: errMsg, state },
            200,
          );
        }
      });
    });
  }

  async function handleDismissRecommendation(
    projectId: string,
    recommendationId: string,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      await dismissRecommendedSource(projectDir, recommendationId);
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleBreakIt(
    projectId: string,
    claimId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!isValidId(claimId)) {
      throw new V2HttpError(400, `Invalid claim ID "${claimId}".`);
    }
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Break-It request requires a JSON object.");
      }
      const mode = body.mode;
      if (mode !== "agent" && mode !== "deterministic") {
        throw new V2HttpError(400, 'Break-It mode must be "agent" or "deterministic".');
      }

      const project = await readProject(projectDir);
      const targetClaim = project.claims.find((c) => c.id === claimId);
      if (!targetClaim) {
        throw new V2HttpError(404, `Claim "${claimId}" not found.`);
      }
      if (targetClaim.retiredAt !== undefined) {
        throw new V2HttpError(409, `Cannot run Break-It on retired claim "${claimId}".`);
      }

      if (mode === "deterministic") {
        if (
          body.targetCheckId !== undefined &&
          (typeof body.targetCheckId !== "string" || !isValidId(body.targetCheckId))
        ) {
          throw new V2HttpError(400, `Invalid targetCheckId "${String(body.targetCheckId)}".`);
        }
        if (
          body.supersedesCheckId !== undefined &&
          (typeof body.supersedesCheckId !== "string" || !isValidId(body.supersedesCheckId))
        ) {
          throw new V2HttpError(400, `Invalid supersedesCheckId "${String(body.supersedesCheckId)}".`);
        }
        if (body.refutesClaimOnFailure !== undefined && typeof body.refutesClaimOnFailure !== "boolean") {
          throw new V2HttpError(400, "refutesClaimOnFailure must be a boolean.");
        }
        const deterministicKind =
          typeof body.deterministicKind === "string"
            ? (body.deterministicKind as V2DeterministicBreakItKind)
            : undefined;
        if (body.refutesClaimOnFailure === true && deterministicKind !== "negative-control") {
          throw new V2HttpError(400, 'refutesClaimOnFailure is only supported for "negative-control" checks.');
        }

        let resolvedSourceFile = typeof body.sourceFile === "string" ? body.sourceFile : undefined;
        const explicitBodyParams: Record<string, unknown> | undefined = isPlainObject(body.params)
          ? { ...body.params }
          : undefined;
        let resolvedParams: Record<string, unknown> | undefined = explicitBodyParams
          ? { ...explicitBodyParams }
          : undefined;
        const targetCheckId = typeof body.targetCheckId === "string" ? body.targetCheckId : undefined;
        const supersedesCheckId = typeof body.supersedesCheckId === "string" ? body.supersedesCheckId : undefined;

        const existingTargetCheck =
          targetCheckId !== undefined && Object.hasOwn(project.checks, targetCheckId)
            ? project.checks[targetCheckId]
            : undefined;
        if (targetCheckId !== undefined) {
          const onDiskHashesForTarget = await readOnDiskCheckHashes(projectDir, project);
          const evalForTarget = evaluateProject(project, onDiskHashesForTarget);
          const supersededOnClaim = computeSupersededCheckIdsForClaim(
            targetClaim,
            project.checks,
            evalForTarget.checkFreshness,
          );
          const targetLink = targetClaim.evidence.find((e) => e.checkId === targetCheckId);
          if (
            existingTargetCheck === undefined ||
            targetLink === undefined ||
            (targetLink.role !== "primary" && targetLink.role !== "replication") ||
            supersededOnClaim.has(targetCheckId)
          ) {
            throw new V2HttpError(
              409,
              `Target check "${targetCheckId}" is no longer an active primary/replication check on finding "${claimId}". Accept the proposed wording update via Use this first (to update any live value references), then click Use this to accept removal of the obsolete stress test and run fresh stress tests on the current primary check.`,
            );
          }
        }
        const expectedTargetRunHash =
          existingTargetCheck !== undefined ? computeTargetCheckRunHash(existingTargetCheck) : undefined;
        let oldCheck: Check | undefined;
        if (supersedesCheckId !== undefined) {
          oldCheck = Object.hasOwn(project.checks, supersedesCheckId) ? project.checks[supersedesCheckId] : undefined;
          const linkedOnClaim = targetClaim.evidence.some((e) => e.checkId === supersedesCheckId);
          if (!oldCheck || !linkedOnClaim) {
            throw new V2HttpError(
              400,
              `supersedesCheckId "${supersedesCheckId}" does not exist on claim "${claimId}".`,
            );
          }
          if (deterministicKind !== undefined && !deterministicCheckMatchesKind(oldCheck, deterministicKind)) {
            throw new V2HttpError(
              400,
              `supersedesCheckId "${supersedesCheckId}" does not match deterministicKind "${deterministicKind}".`,
            );
          }
          if ((oldCheck.targetCheckId ?? undefined) !== (targetCheckId ?? undefined)) {
            throw new V2HttpError(
              400,
              `supersedesCheckId "${supersedesCheckId}" targets "${oldCheck.targetCheckId ?? "none"}", expected "${targetCheckId ?? "none"}".`,
            );
          }
        }
        if (existingTargetCheck?.design !== undefined && deterministicKind !== undefined) {
          if (
            existingTargetCheck.design.comparison.kind === "threshold" &&
            (deterministicKind === "label-permutation" ||
              deterministicKind === "leave-one-group-out" ||
              deterministicKind === "subgroup-reversal" ||
              deterministicKind === "negative-control")
          ) {
            throw new V2HttpError(
              409,
              `Target check "${targetCheckId}" uses a threshold design (threshold_column "${existingTargetCheck.design.comparison.threshold_column}") and does not support two-group "${deterministicKind}" stress tests.`,
            );
          }
          if (existingTargetCheck.design.comparison.kind !== "threshold" && deterministicKind === "cutoff-sweep") {
            throw new V2HttpError(
              409,
              `Target check "${targetCheckId}" uses a ${existingTargetCheck.design.comparison.kind} design (condition_column "${existingTargetCheck.design.comparison.condition_column}") without a declared cutoff and does not support "cutoff-sweep" stress tests.`,
            );
          }
        }
        const oldParams =
          oldCheck !== undefined ? await readCheckParams(projectDir, supersedesCheckId!).catch(() => undefined) : undefined;

        const paramsOmittedOrEmpty =
          explicitBodyParams === undefined || Object.keys(explicitBodyParams).length === 0;
        const hasPartialSupersedeOverride =
          supersedesCheckId !== undefined &&
          oldParams !== undefined &&
          explicitBodyParams !== undefined &&
          Object.keys(explicitBodyParams).length > 0 &&
          (explicitBodyParams.value_column === undefined ||
            (deterministicKind === "cutoff-sweep" &&
              explicitBodyParams.baseline_cutoff === undefined &&
              explicitBodyParams.cutoffs === undefined) ||
            (deterministicKind === "negative-control" && explicitBodyParams.control_label === undefined));
        // Auto-plan deterministic parameters against the CURRENT targetCheck.design when params are
        // omitted/empty or partially overriding a superseded check (preserving scientist-configured settings).
        const wantsAutoPlan = targetCheckId !== undefined && (paramsOmittedOrEmpty || hasPartialSupersedeOverride);
        const targetDesignChanged =
          oldCheck?.targetCheckRunHash !== undefined &&
          expectedTargetRunHash !== undefined &&
          oldCheck.targetCheckRunHash !== expectedTargetRunHash;

        const normalizeLegacyAbsParam = (
          obj: Record<string, unknown>,
          kind: V2DeterministicBreakItKind | undefined,
        ): Record<string, unknown> => {
          const out = { ...obj };
          if (kind === "negative-control") {
            if (out.max_control_abs_effect === undefined && out.max_control_abs !== undefined) {
              out.max_control_abs_effect = out.max_control_abs;
            }
            delete out.max_control_abs;
          }
          delete out.refutes_claim_on_failure;
          return out;
        };

        const stripSourcesPrefix = (rawPath: string): string =>
          rawPath.startsWith(`${SOURCES_DIR}/`) ? rawPath.slice(SOURCES_DIR.length + 1) : rawPath;

        let allowCustomGroupColumn = false;
        const mergeScientistSettingsFromOldParams = (
          plannedParams: Record<string, unknown>,
          supersededParams: Record<string, unknown> | undefined,
          profile?: CsvProfile,
        ): Record<string, unknown> => {
          let effectiveOldParams = supersededParams;
          // If the caller explicitly overrides group_column/stratum_column in the request body,
          // do not fail on a removed column from the superseded check.
          if (
            effectiveOldParams !== undefined &&
            explicitBodyParams !== undefined &&
            (deterministicKind === "leave-one-group-out" || deterministicKind === "subgroup-reversal")
          ) {
            const groupColKey = deterministicKind === "leave-one-group-out" ? "group_column" : "stratum_column";
            if (typeof explicitBodyParams[groupColKey] === "string" && explicitBodyParams[groupColKey].trim().length > 0) {
              const { [groupColKey]: _overriddenGroupCol, ...restOld } = effectiveOldParams;
              effectiveOldParams = restOld;
            }
          }
          let merged: Record<string, unknown>;
          try {
            merged =
              deterministicKind !== undefined
                ? mergePreservedDeterministicBreakItParams(
                    deterministicKind,
                    effectiveOldParams,
                    plannedParams,
                    targetDesignChanged,
                    profile,
                  )
                : { ...plannedParams };
          } catch (err) {
            if (err instanceof DeterministicBreakItConflictError) {
              throw new V2HttpError(409, err.message);
            }
            throw err;
          }
          if (explicitBodyParams !== undefined) {
            const normalizedOverride = normalizeLegacyAbsParam(explicitBodyParams, deterministicKind);
            Object.assign(merged, normalizedOverride);
          }
          if (
            (deterministicKind === "leave-one-group-out" || deterministicKind === "subgroup-reversal") &&
            supersededParams !== undefined
          ) {
            const groupColKey = deterministicKind === "leave-one-group-out" ? "group_column" : "stratum_column";
            const preservedCol = typeof merged[groupColKey] === "string" ? merged[groupColKey].trim() : undefined;
            const designGroups = existingTargetCheck?.design?.group_columns ?? [];
            if (preservedCol !== undefined && preservedCol.length > 0 && !designGroups.includes(preservedCol)) {
              allowCustomGroupColumn = true;
            }
          }
          return merged;
        };

        if (wantsAutoPlan && (existingTargetCheck !== undefined || resolvedSourceFile === undefined)) {
          if (deterministicKind === undefined) {
            throw new V2HttpError(400, "deterministicKind is required when auto-planning Break-It parameters.");
          }
          const targetCheck = existingTargetCheck;
          if (!targetCheck) {
            throw new V2HttpError(404, `Target check "${targetCheckId}" not found.`);
          }
          if (targetCheck.kind !== "data" || targetCheck.design === undefined) {
            if (oldParams !== undefined) {
              const normalizedOld = normalizeLegacyAbsParam(oldParams, deterministicKind);
              const normalizedOverride =
                explicitBodyParams !== undefined ? normalizeLegacyAbsParam(explicitBodyParams, deterministicKind) : {};
              resolvedParams = { ...normalizedOld, ...normalizedOverride };
              if (resolvedSourceFile === undefined) {
                if (typeof resolvedParams.input_csv === "string" && resolvedParams.input_csv.trim().length > 0) {
                  resolvedSourceFile = stripSourcesPrefix(resolvedParams.input_csv.trim());
                } else if (oldCheck?.declaredInputs[0] !== undefined) {
                  resolvedSourceFile = oldCheck.declaredInputs[0];
                }
              }
            } else {
              throw new V2HttpError(
                409,
                `Target check "${targetCheckId}" changed structure and no longer has a matching design. Run a new analysis on this finding, accept the proposed removal of the obsolete check and stress test via Use this (after clicking Use this on the proposed wording update first to update any live value references), and run fresh stress tests.`,
              );
            }
          } else {
            const safeCsvRel = assertSafeRelativePath(targetCheck.design.input_csv, "design.input_csv");
            const sourcesDir = await resolveSafeProjectPath(projectDir, SOURCES_DIR, SOURCES_DIR);
            const csvFullPath = await resolveStrictFileInside(sourcesDir, safeCsvRel, "design.input_csv");
            const csvStat = await stat(csvFullPath);
            const profile =
              csvStat.size <= MAX_CSV_PROFILE_FULL_BYTES
                ? await profileCsvFile(csvFullPath, safeCsvRel)
                : await profileCsvFileStreaming(csvFullPath, safeCsvRel);
            const plannedList = planDeterministicBreakIts(targetCheck.design, profile).filter(
              (p) => p.kind === deterministicKind,
            );
            if (plannedList.length === 0) {
              if (oldParams !== undefined) {
                const resolvedDelimiter = profile.delimiter ?? detectTabularDelimiter(safeCsvRel);
                const skipLines =
                  typeof profile.skippedPreambleLines === "number" &&
                  Number.isInteger(profile.skippedPreambleLines) &&
                  profile.skippedPreambleLines >= 0
                    ? profile.skippedPreambleLines
                    : 0;
                const hasRRowNames = profile.hasRRowNames === true;
                const tableHeaders = profile.columns.map((c) => c.name).filter((name) => name.length > 0);
                const hasNonDefaultDelimiter =
                  profile.delimiter !== undefined &&
                  (profile.delimiter !== "," || detectTabularDelimiter(safeCsvRel) !== ",");
                const updatedDesignBase: Record<string, unknown> = {
                  ...normalizeLegacyAbsParam(oldParams, deterministicKind),
                  input_csv: targetCheck.design.input_csv,
                  value_column: targetCheck.design.value_column,
                  table_delimiter: resolvedDelimiter,
                  table_skip_lines: skipLines,
                  table_has_r_row_names: hasRRowNames,
                  ...(tableHeaders.length > 0 ? { table_headers: tableHeaders } : {}),
                };
                if (hasNonDefaultDelimiter && profile.delimiter !== undefined) {
                  updatedDesignBase.delimiter = profile.delimiter;
                } else {
                  delete updatedDesignBase.delimiter;
                }
                if (tableHeaders.length === 0) {
                  delete updatedDesignBase.table_headers;
                }
                if (targetCheck.design.comparison.kind === "two-group") {
                  updatedDesignBase.condition_column = targetCheck.design.comparison.condition_column;
                  if (deterministicKind === "negative-control") {
                    updatedDesignBase.active_label = targetCheck.design.comparison.group_a;
                    updatedDesignBase.baseline_label = targetCheck.design.comparison.group_b;
                    if (targetCheck.design.comparison.control_label !== undefined) {
                      updatedDesignBase.control_label = targetCheck.design.comparison.control_label;
                    }
                  } else {
                    updatedDesignBase.group_a = targetCheck.design.comparison.group_a;
                    updatedDesignBase.group_b = targetCheck.design.comparison.group_b;
                  }
                } else if (targetCheck.design.comparison.kind === "threshold") {
                  updatedDesignBase.threshold_column = targetCheck.design.comparison.threshold_column;
                  updatedDesignBase.baseline_cutoff = targetCheck.design.comparison.cutoff;
                  if (targetCheck.design.low_operator !== undefined) {
                    updatedDesignBase.low_operator = targetCheck.design.low_operator;
                  }
                }
                if (deterministicKind === "label-permutation") {
                  if (targetCheck.design.estimand !== undefined) {
                    updatedDesignBase.estimand = targetCheck.design.estimand;
                  }
                  if (targetCheck.design.claimAssertion !== undefined) {
                    updatedDesignBase.claim_assertion = targetCheck.design.claimAssertion;
                  }
                  if (targetCheck.design.block_column !== undefined) {
                    updatedDesignBase.block_column = targetCheck.design.block_column;
                  }
                  if (targetCheck.design.unit_column !== undefined) {
                    updatedDesignBase.unit_column = targetCheck.design.unit_column;
                  }
                } else if (deterministicKind === "negative-control") {
                  if (targetCheck.design.unit_column !== undefined && updatedDesignBase.control_csv === undefined) {
                    updatedDesignBase.unit_column = targetCheck.design.unit_column;
                  }
                } else if (deterministicKind === "duplicate-rows") {
                  if (targetCheck.design.unit_column !== undefined) {
                    updatedDesignBase.id_column = targetCheck.design.unit_column;
                  }
                  if (targetCheck.design.visit_column !== undefined) {
                    updatedDesignBase.visit_column = targetCheck.design.visit_column;
                  }
                  const requiredFactorCols = deriveRequiredFactorColumnsFromDesign(targetCheck.design);
                  if (requiredFactorCols.length > 0) {
                    updatedDesignBase.factor_columns = requiredFactorCols;
                  }
                } else if (targetCheck.design.unit_column !== undefined && updatedDesignBase.unit_column !== undefined) {
                  updatedDesignBase.unit_column = targetCheck.design.unit_column;
                }
                resolvedSourceFile ??= safeCsvRel;
                resolvedParams = mergeScientistSettingsFromOldParams(updatedDesignBase, oldParams, profile);
              } else {
                throw new V2HttpError(
                  400,
                  `Target check "${targetCheckId}" design does not plan a deterministic "${deterministicKind}" check.`,
                );
              }
            } else {
              let chosenPlanned = plannedList[0]!;
              if (plannedList.length > 1 && oldParams !== undefined) {
                const matched = plannedList.find((candidate) => {
                  if (typeof oldParams.group_column === "string" && candidate.params.group_column === oldParams.group_column) {
                    return true;
                  }
                  if (typeof oldParams.stratum_column === "string" && candidate.params.stratum_column === oldParams.stratum_column) {
                    return true;
                  }
                  return false;
                });
                if (matched !== undefined) {
                  chosenPlanned = matched;
                }
              }
              resolvedSourceFile ??= chosenPlanned.sourceFile;
              resolvedParams = mergeScientistSettingsFromOldParams(chosenPlanned.params, oldParams, profile);
            }
          }
        }

        let resolvedRefutesClaimOnFailure: boolean | undefined;
        if (typeof body.refutesClaimOnFailure === "boolean") {
          resolvedRefutesClaimOnFailure = body.refutesClaimOnFailure;
        } else if (
          deterministicKind === "negative-control" &&
          wantsAutoPlan &&
          oldCheck?.refutesClaimOnFailure === true
        ) {
          resolvedRefutesClaimOnFailure = true;
        }

        const req: V2BreakItRequest = {
          mode: "deterministic",
          ...(deterministicKind !== undefined ? { deterministicKind } : {}),
          ...(resolvedSourceFile !== undefined ? { sourceFile: resolvedSourceFile } : {}),
          ...(resolvedParams !== undefined ? { params: resolvedParams } : {}),
          ...(targetCheckId !== undefined ? { targetCheckId } : {}),
          ...(supersedesCheckId !== undefined ? { supersedesCheckId } : {}),
          ...(resolvedRefutesClaimOnFailure !== undefined
            ? { refutesClaimOnFailure: resolvedRefutesClaimOnFailure }
            : {}),
        };
        let result;
        try {
          result = await runDeterministicWithSnapshot(projectId, projectDir, "break-it", () =>
            agentRunner.runDeterministicBreakIt(projectDir, claimId, req, {
              actor: "scientist",
              ...(allowCustomGroupColumn ? { allowCustomGroupColumn: true } : {}),
              ...(expectedTargetRunHash !== undefined ? { expectedTargetRunHash } : {}),
            }),
          );
        } catch (err) {
          if (err instanceof DeterministicBreakItConflictError) {
            throw new V2HttpError(409, err.message);
          }
          if (err instanceof TypeError) {
            throw new V2HttpError(400, "Missing or invalid Break-It parameter.");
          }
          throw err;
        }
        lastBriefingByProject.set(projectId, result.diff);
        lastErrorByProject.delete(projectId);
        emitChanged(projectId);
        sendJson(response, await buildProjectState(projectId, projectDir));
        return;
      }

      const normalizedQuestions = getNormalizedProjectQuestions(project);
      const primaryQuestionId = normalizedQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
      const targetClaimQuestionIds = getClaimQuestionIds(targetClaim, primaryQuestionId);
      let breakItQuestionId: string | undefined;
      if (body.questionId !== undefined) {
        if (typeof body.questionId !== "string" || !isValidId(body.questionId.trim())) {
          throw new V2HttpError(400, `Invalid questionId "${String(body.questionId)}".`);
        }
        const requestedQId = body.questionId.trim();
        if (!normalizedQuestions.some((q) => q.id === requestedQId)) {
          throw new V2HttpError(404, `Question "${requestedQId}" not found.`);
        }
        if (!targetClaimQuestionIds.includes(requestedQId)) {
          throw new V2HttpError(409, `Claim "${claimId}" does not belong to question "${requestedQId}".`);
        }
        breakItQuestionId = requestedQId;
      } else {
        breakItQuestionId = targetClaimQuestionIds[0];
      }

      const choice =
        body.choice !== undefined
          ? validateAgentProgramChoice(body.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);
      lastErrorByProject.delete(projectId);
      await launchTrackedUserRun(
        projectId,
        projectDir,
        "break-it",
        ({ onWorkerIngested }) =>
          agentRunner.startBreakItRun(projectId, projectDir, claimId, choice, {
            onWorkerIngested,
            ...(breakItQuestionId !== undefined ? { questionId: breakItQuestionId } : {}),
          }),
        breakItQuestionId !== undefined ? { questionId: breakItQuestionId } : undefined,
      );
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleStopRun(
    projectId: string,
    runId: string | undefined,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
      if (runId !== undefined) {
        if (!isValidId(runId)) {
          throw new V2HttpError(400, `Invalid run ID "${runId}".`);
        }
        abortProjectPostProcessing(projectId, runId);
        cancelPendingReadQueue(projectId);
        await agentRunner.stopRun(projectId, runId);
      } else {
        abortProjectPostProcessing(projectId);
        autoRecommendPendingByProject.delete(projectId);
        cancelPendingReadQueue(projectId);
        await agentRunner.stopProjectRuns(projectId);
      }
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleStartAutopilot(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Starting autopilot requires a JSON config object.");
      }
      const choice =
        body.choice !== undefined
          ? validateAgentProgramChoice(body.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      if (body.mode !== undefined && body.mode !== "guided" && body.mode !== "full-auto") {
        throw new V2HttpError(400, 'Autopilot mode must be "guided" or "full-auto".');
      }

      if (body.allowWebSearch !== undefined && typeof body.allowWebSearch !== "boolean") {
        throw new V2HttpError(400, "allowWebSearch must be a boolean.");
      }
      if (body.allowWebSearch === true && (await readSearchState(projectDir)).allowWebSearch !== true) {
        throw new V2HttpError(
          403,
          "Web search is turned off for this project. Turn Web search on to allow web search during Full Auto.",
        );
      }
      if (body.questionId !== undefined && (typeof body.questionId !== "string" || !isValidId(body.questionId.trim()))) {
        throw new V2HttpError(400, `Invalid questionId "${String(body.questionId)}".`);
      }

      const config: V2AutopilotConfig = {
        scope: (body.scope ?? "all") as V2AutopilotScope,
        maxDurationMs: body.maxDurationMs as number,
        maxRuns: (body.maxRuns ?? 25) as number,
        stopWhen: (body.stopWhen ?? "separated") as V2AutopilotStopWhen,
        mode: (body.mode ?? "full-auto") as "guided" | "full-auto",
        ...(choice !== undefined ? { choice } : {}),
        ...(typeof body.crossProviderBreakIt === "boolean"
          ? { crossProviderBreakIt: body.crossProviderBreakIt }
          : {}),
        ...(typeof body.allowWebSearch === "boolean" ? { allowWebSearch: body.allowWebSearch } : {}),
        ...(typeof body.questionId === "string" ? { questionId: body.questionId.trim() } : {}),
      };

      const apReserveToken = `ap-launch-${randomBytes(4).toString("hex")}`;
      assertAndReserveOutermostRun(projectId, apReserveToken);
      try {
        await autopilot.start(projectId, projectDir, config);
        lastRunNoticeByProject.delete(projectId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already running")) {
          throw new V2HttpError(409, msg);
        }
        throw new V2HttpError(400, msg);
      } finally {
        // releaseOutermostRun already checks !autopilot.readStatus(projectId).isRunning, so
        // normal startup will not drain prematurely, while Stop-during-startup drains post-Stop Adds.
        releaseOutermostRun(projectId, apReserveToken);
      }
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleStopAutopilot(projectId: string, response: ServerResponse): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
      cancelPendingReadQueue(projectId);
      const status = await autopilot.stop(projectId);
      if (status.lastBriefing !== undefined) {
        lastBriefingByProject.set(projectId, status.lastBriefing);
      }
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir));
    });
  }

  async function handleOpenSource(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
    const body = await readJsonBody(request);
    if (!isPlainObject(body)) {
      throw new V2HttpError(400, "Opening a source page requires a JSON object.");
    }
    const req = body as Partial<V2OpenSourceRequest>;
    if (typeof req.sourceFile !== "string" || req.sourceFile.trim() === "") {
      throw new V2HttpError(400, "sourceFile must be a non-empty relative path.");
    }
    if (typeof req.page !== "number" || !Number.isInteger(req.page) || req.page < 1) {
      throw new V2HttpError(400, "page must be an integer >= 1.");
    }

    const sourcesDir = await resolveSafeProjectPath(projectDir, SOURCES_DIR, SOURCES_DIR);
    const absPath = await resolveStrictFileInside(sourcesDir, req.sourceFile, "sourceFile");
    await options.openSourcePage(absPath, req.page);
    response.writeHead(204, API_HEADERS);
    response.end();
  }

  async function resolveValidatedExportTarget(
    projectId: string,
    projectDir: string,
    rawDestinationFolder: string,
  ): Promise<string> {
    const trimmed = rawDestinationFolder.trim();
    if (trimmed === "" || trimmed.includes("\0")) {
      throw new V2HttpError(400, "Choose an absolute destination folder path.");
    }
    if (!path.isAbsolute(trimmed)) {
      throw new V2HttpError(400, "The destination folder must be an absolute path.");
    }
    if (trimmed.split(/[\\/]/).includes("..")) {
      throw new V2HttpError(400, "The destination folder path cannot contain '..' segments.");
    }

    const forbiddenFolders = [
      projectDir,
      options.boardsFolder,
      ...(options.appDataFolder !== undefined ? [options.appDataFolder] : []),
    ];

    const normalized = path.resolve(trimmed);
    const existingStat = await lstat(normalized).catch((err: unknown) => {
      if (isErrnoWithCode(err, "ENOENT")) return undefined;
      throw err;
    });

    if (existingStat !== undefined) {
      const verified = await validateExportDestinationFolder(normalized, forbiddenFolders);
      const entries = await readdir(verified.realDest);
      if (entries.length === 0) {
        return verified.realDest;
      }
      // Existing non-empty directory (e.g. ~/Desktop from native folder picker): allocate a fresh child folder.
      const baseName = `${projectId}-export`;
      for (let attempt = 1; ; attempt += 1) {
        const childName = attempt === 1 ? baseName : `${baseName}-${attempt}`;
        const candidate = path.join(verified.realDest, childName);
        const exists = await lstat(candidate).then(() => true, () => false);
        if (!exists) return candidate;
      }
    }

    // Destination does not exist yet: validate its parent directory strictly, and ensure target isn't inside any forbidden folder.
    const parentDir = path.dirname(normalized);
    const leafName = path.basename(normalized);
    if (!isValidSourceBasename(leafName)) {
      throw new V2HttpError(400, `Invalid export folder name "${leafName}".`);
    }
    const verifiedParent = await validateExportDestinationFolder(parentDir, forbiddenFolders);
    const targetPath = path.join(verifiedParent.realDest, leafName);
    for (const forbidden of forbiddenFolders) {
      const realForbidden = await realpath(forbidden).catch(() => path.resolve(forbidden));
      if (isSameOrInside(targetPath, realForbidden)) {
        throw new V2HttpError(
          400,
          "The destination folder cannot be inside the boards folder, project folder, or app data folder.",
        );
      }
    }
    return targetPath;
  }

  async function handleExportProject(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
      const body = await readJsonBody(request);
      if (!isPlainObject(body)) {
        throw new V2HttpError(400, "Exporting requires a JSON object with destinationFolder.");
      }
      const req = body as Partial<V2ExportRequest>;
      if (typeof req.destinationFolder !== "string" || req.destinationFolder.trim() === "") {
        throw new V2HttpError(400, "destinationFolder must be a non-empty absolute path.");
      }
      if (
        req.tolerance !== undefined &&
        (typeof req.tolerance !== "number" || !Number.isFinite(req.tolerance) || req.tolerance < 0)
      ) {
        throw new V2HttpError(400, "tolerance must be a finite non-negative number.");
      }

      if (hasForegroundRunActive(projectId)) {
        throw new V2HttpError(409, "Cannot export while an analysis run or autopilot session is active.");
      }
      const exportToken = `export-${randomBytes(4).toString("hex")}`;
      activeOutermostRunByProject.set(projectId, exportToken);
      let exported: Awaited<ReturnType<typeof exportReproducibleBundle>>;
      try {
        const targetDir = await resolveValidatedExportTarget(projectId, projectDir, req.destinationFolder);
        exported = await exportReproducibleBundle(projectDir, targetDir, {
          ...(req.tolerance !== undefined ? { tolerance: req.tolerance } : {}),
        });
      } finally {
        releaseOutermostRun(projectId, exportToken);
      }

      options.onExportCreated?.(exported.destDir);
      const payload: V2ExportResponse = {
        exportFolder: exported.destDir,
        runAllPath: exported.runAllPath,
        exportedSources: exported.exportedSources,
        exportedChecks: exported.exportedChecks,
        ...(exported.skippedChecks.length > 0 ? { skippedChecks: exported.skippedChecks } : {}),
        ...(exported.warnings.length > 0 ? { warnings: exported.warnings } : {}),
        ...(exported.referenceSources.length > 0 ? { referenceSources: exported.referenceSources } : {}),
      };
      sendJson(response, payload, 201);
    });
  }

  async function handleEvents(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
    let closed = false;
    let sending = Promise.resolve();
    let sendQueued = false;
    let waitingForDrain = false;
    let pendingStatePayload: string | undefined;
    let pendingProgressPayload: string | undefined;

    response.writeHead(200, {
      ...API_HEADERS,
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });

    const onDrain = () => {
      waitingForDrain = false;
      if (closed || isClosed || response.writableEnded || response.destroyed || deletingProjects.has(projectId)) {
        return;
      }
      if (pendingStatePayload !== undefined) {
        const nextPayload = pendingStatePayload;
        pendingStatePayload = undefined;
        pendingProgressPayload = undefined;
        writeSsePayload(nextPayload, "state");
      } else if (pendingProgressPayload !== undefined) {
        const nextPayload = pendingProgressPayload;
        pendingProgressPayload = undefined;
        writeSsePayload(nextPayload, "progress");
      }
    };

    const writeSsePayload = (payload: string, kind: "state" | "progress"): void => {
      if (closed || isClosed || response.writableEnded || response.destroyed) return;
      if (waitingForDrain) {
        // Backpressure active: never let a progress tick overwrite a queued full state snapshot.
        if (kind === "state") {
          pendingStatePayload = payload;
          pendingProgressPayload = undefined;
        } else if (pendingStatePayload === undefined) {
          pendingProgressPayload = payload;
        }
        return;
      }
      const ok = response.write(payload);
      if (!ok) {
        waitingForDrain = true;
        response.once("drain", onDrain);
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      waitingForDrain = false;
      pendingStatePayload = undefined;
      pendingProgressPayload = undefined;
      clearInterval(heartbeat);
      response.off("drain", onDrain);
      events.off("changed", onChanged);
      events.off("progress", onProgress);
      activeSseConnections.delete(connectionHandle);
      if (!response.writableEnded && !response.destroyed) {
        response.end();
      }
    };

    const connectionHandle = { projectId, close: cleanup };
    activeSseConnections.add(connectionHandle);

    const pushSnapshot = () => {
      if (closed || isClosed || sendQueued) return;
      if (deletingProjects.has(projectId)) {
        cleanup();
        return;
      }
      sendQueued = true;
      sending = sending
        .then(async () => {
          sendQueued = false;
          if (closed || isClosed || deletingProjects.has(projectId)) return;
          const snapshot = await buildProjectState(projectId, projectDir);
          if (closed || isClosed || response.writableEnded || response.destroyed) return;
          let serialized = serializedStateSseCache.get(snapshot);
          if (serialized === undefined) {
            serialized = `event: state\ndata: ${JSON.stringify(snapshot)}\n\n`;
            serializedStateSseCache.set(snapshot, serialized);
          }
          writeSsePayload(serialized, "state");
        })
        .catch(() => {
          cleanup();
        });
    };

    const onChanged = (changedProjectId: string) => {
      if (changedProjectId === projectId) {
        pushSnapshot();
      }
    };

    const onProgress = (progressProjectId: string, payload: V2ProgressSseEvent, serialized?: string) => {
      if (progressProjectId !== projectId || closed || isClosed) return;
      if (deletingProjects.has(projectId)) {
        cleanup();
        return;
      }
      writeSsePayload(serialized ?? `event: progress\ndata: ${JSON.stringify(payload)}\n\n`, "progress");
    };

    const heartbeat = setInterval(() => {
      if (closed || response.writableEnded || response.destroyed) {
        cleanup();
        return;
      }
      if (!waitingForDrain) {
        response.write(": heartbeat\n\n");
      }
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();

    request.on("close", cleanup);
    events.on("changed", onChanged);
    events.on("progress", onProgress);
    pushSnapshot();
  }

  function mapError(error: unknown): { status: number; message: string; extra?: Record<string, unknown> } {
    if (error instanceof V2HttpError) {
      return { status: error.status, message: error.message };
    }
    if (error instanceof CheckRerunFailedError) {
      return {
        status: 422,
        message: error.message,
        extra: {
          detail: error.reason,
          ...(error.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
          ...(error.stderrTail !== undefined ? { stderrTail: error.stderrTail } : {}),
          ...(error.stdoutTail !== undefined ? { stdoutTail: error.stdoutTail } : {}),
        },
      };
    }
    if (error instanceof ProjectNotFoundError) {
      return { status: 404, message: error.message };
    }
    if (error instanceof InvalidExportRequest) {
      return { status: 400, message: error.message };
    }
    if (error instanceof SandboxUnavailableError || error instanceof AgentProgramUnavailable) {
      return { status: 503, message: error.message };
    }
    if (error instanceof SnapshotStaleError || error instanceof TrackedChangeConflictError) {
      return { status: 409, message: error.message };
    }
    if (error instanceof Error) {
      const msg = error.message;
      if (
        error.name === "CheckTimeoutError" ||
        /timed out after .* previous verified results were preserved/i.test(msg)
      ) {
        return { status: 504, message: msg };
      }
      if (
        /^(?:Timed out trying to |SHA-256 mismatch .*micromamba)/i.test(msg) ||
        /Failed to (?:create|install|download|verify|export|extract|freeze) .*(?:Python|micromamba|uv pip|uv venv|packages|environment)/i.test(
          msg,
        )
      ) {
        return { status: 502, message: msg };
      }
      if (/not found/i.test(msg)) {
        return { status: 404, message: msg };
      }
      if (/was not started:|not signed in|not installed|cannot start/i.test(msg)) {
        return { status: 503, message: msg };
      }
      if (
        /already exists|already running|already accepted|already rejected|already been undone|already explains|cannot generate rivals|retired|unresolved live value|has not been accepted yet|forms a cycle|still references check/i.test(
          msg,
        )
      ) {
        return { status: 409, message: msg };
      }
      if (
        /Invalid |must be |must not |cannot export|Permission denied|requires |escapes |Malformed /i.test(msg)
      ) {
        return { status: 400, message: msg };
      }
    }
    return { status: 500, message: "The server could not complete the v2 request." };
  }

  async function dispatch(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (isClosed) {
      throw new V2HttpError(503, "The server is closing.");
    }
    const parts = url.pathname.split("/").slice(1).map(decodeSegment);
    if (parts[0] !== "api" || parts[1] !== "v2") {
      return false;
    }

    const method = request.method ?? "GET";

    // /api/v2/projects
    if (parts.length === 3 && parts[2] === "projects") {
      if (method === "GET") {
        sendJson(response, await listProjects());
        return true;
      }
      if (method === "POST") {
        await handleCreateProject(request, response);
        return true;
      }
      throw new V2HttpError(405, `Method ${method} not allowed.`);
    }

    // /api/v2/projects/:id/...
    if (parts[2] === "projects" && parts[3] !== undefined) {
      const projectId = parts[3];

      if (parts.length === 4) {
        if (method === "GET") {
          const projectDir = await resolveProjectDir(projectId, { allowIdMismatch: true });
          sendJson(response, await buildProjectState(projectId, projectDir));
          return true;
        }
        if (method === "DELETE") {
          await handleDeleteProject(projectId, response);
          return true;
        }
        throw new V2HttpError(405, `Method ${method} not allowed.`);
      }

      const section = parts[4];

      if (parts.length === 5 && section === "meta" && method === "PATCH") {
        await handleUpdateMeta(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "sources" && method === "POST") {
        await handleAddSources(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "sources" && method === "DELETE") {
        await handleRemoveSource(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "sources" && parts[5] === "read-new" && method === "POST") {
        await handleReadNewSources(projectId, request, response);
        return true;
      }

      if (
        parts.length >= 7 &&
        section === "sources" &&
        parts[parts.length - 1] === "sampling-record" &&
        method === "PUT"
      ) {
        await handleUpsertSourceSamplingRecord(projectId, parts.slice(5, -1).join("/"), request, response);
        return true;
      }

      if (parts.length === 5 && section === "pin" && method === "POST") {
        await handlePinClaim(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "question" && parts[5] === "select" && method === "POST") {
        await handleSelectQuestion(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "questions" && method === "POST") {
        await handleAddQuestion(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "questions" && parts[5] !== undefined && method === "PATCH") {
        await handleEditQuestion(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "questions" &&
        parts[5] !== undefined &&
        parts[6] === "refresh-answer" &&
        method === "POST"
      ) {
        await handleRefreshQuestionAnswer(projectId, parts[5], request, response);
        return true;
      }

      if (parts.length === 5 && section === "direction" && method === "POST") {
        await handleStartDirection(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "direction" && parts[5] === "resolve" && method === "POST") {
        await handleResolveDirection(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "search" && method === "POST") {
        await handleSearchSources(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "search-settings" && method === "PATCH") {
        await handleUpdateSearchSettings(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "intake" && method === "POST") {
        await handleStartIntake(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "claims" && method === "POST") {
        await handleAddClaim(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "claims" && parts[5] !== undefined && method === "PATCH") {
        await handleEditClaim(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "break-it" &&
        method === "POST"
      ) {
        await handleBreakIt(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "confirm" &&
        method === "POST"
      ) {
        await handleConfirmClaim(projectId, parts[5], response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "confirm-wording" &&
        method === "POST"
      ) {
        await handleConfirmClaimWording(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "dismiss" &&
        method === "POST"
      ) {
        await handleDismissClaim(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "restore" &&
        method === "POST"
      ) {
        await handleRestoreClaim(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "rivals" &&
        method === "POST"
      ) {
        await handleStartRivals(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "claims" &&
        parts[5] !== undefined &&
        parts[6] === "quick-confound" &&
        method === "POST"
      ) {
        await handleQuickConfound(projectId, parts[5], request, response);
        return true;
      }

      if (parts.length === 5 && section === "guidance" && method === "POST") {
        await handleAddGuidance(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "guidance" && parts[5] !== undefined && method === "DELETE") {
        await handleDeleteGuidance(projectId, parts[5], response);
        return true;
      }

      if (parts.length === 5 && section === "question-suggestion" && method === "POST") {
        await handleQuestionSuggestion(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "undo-full-auto" && method === "POST") {
        await handleUndoFullAuto(projectId, response);
        return true;
      }

      if (parts.length === 6 && section === "checks" && parts[5] !== undefined && method === "GET") {
        await handleReadCheckDetail(projectId, parts[5], response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "checks" &&
        parts[5] !== undefined &&
        parts[6] === "figure" &&
        method === "GET"
      ) {
        await handleServeCheckFigure(projectId, parts[5], response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "checks" &&
        parts[5] !== undefined &&
        parts[6] === "params" &&
        (method === "PATCH" || method === "POST")
      ) {
        await handleUpdateCheckParams(projectId, parts[5], request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "changes" &&
        parts[5] !== undefined &&
        (parts[6] === "accept" || parts[6] === "reject") &&
        method === "POST"
      ) {
        await handleResolveChange(projectId, parts[5], parts[6], request, response);
        return true;
      }

      if (parts.length === 5 && section === "ask" && method === "POST") {
        await handleAskProject(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "test-all" && method === "POST") {
        await handleTestAll(projectId, request, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "recommendations" &&
        parts[5] !== undefined &&
        parts[6] === "add" &&
        method === "POST"
      ) {
        await handleAddRecommendation(projectId, decodeURIComponent(parts[5]), request, response);
        return true;
      }

      if (
        parts.length === 6 &&
        section === "recommendations" &&
        parts[5] !== undefined &&
        method === "DELETE"
      ) {
        await handleDismissRecommendation(projectId, decodeURIComponent(parts[5]), response);
        return true;
      }

      if (parts.length === 6 && section === "runs" && parts[5] === "stop" && method === "POST") {
        await handleStopRun(projectId, undefined, response);
        return true;
      }

      if (
        parts.length === 7 &&
        section === "runs" &&
        parts[5] !== undefined &&
        parts[6] === "stop" &&
        method === "POST"
      ) {
        await handleStopRun(projectId, parts[5], response);
        return true;
      }

      if (parts.length === 6 && section === "autopilot" && parts[5] === "start" && method === "POST") {
        await handleStartAutopilot(projectId, request, response);
        return true;
      }

      if (parts.length === 6 && section === "autopilot" && parts[5] === "stop" && method === "POST") {
        await handleStopAutopilot(projectId, response);
        return true;
      }

      if (parts.length === 5 && section === "open-source" && method === "POST") {
        await handleOpenSource(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "export" && method === "POST") {
        await handleExportProject(projectId, request, response);
        return true;
      }

      if (parts.length === 5 && section === "events" && method === "GET") {
        await handleEvents(projectId, request, response);
        return true;
      }
    }

    throw new V2HttpError(404, "Not found.");
  }

  return {
    async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
      if (!url.pathname.startsWith("/api/v2/") && url.pathname !== "/api/v2") {
        return false;
      }
      try {
        return await dispatch(request, response, url);
      } catch (err) {
        const mapped = mapError(err);
        if (mapped.status === 500) {
          console.error(`${request.method} ${request.url} (v2) failed:`, err);
        }
        if (response.headersSent) {
          response.destroy();
          return true;
        }
        sendJson(response, { error: mapped.message, ...(mapped.extra ?? {}) }, mapped.status);
        return true;
      }
    },

    async close(): Promise<void> {
      isClosed = true;
      for (const timer of throttledEmitTimerByProject.values()) {
        clearTimeout(timer);
      }
      throttledEmitTimerByProject.clear();
      for (const abortMap of postProcessingAbortByProject.values()) {
        for (const controller of abortMap.values()) {
          controller.abort();
        }
      }
      postProcessingAbortByProject.clear();
      for (const controllers of recommendationDownloadAbortByProject.values()) {
        for (const controller of controllers) {
          controller.abort("server-closed");
        }
      }
      recommendationDownloadAbortByProject.clear();
      inFlightStateBuildByProject.clear();
      queuedReadSourcesByProject.clear();
      readQueueEpochByProject.clear();
      for (const controller of readQueueAbortByProject.values()) {
        controller.abort("router-closed");
      }
      readQueueAbortByProject.clear();
      lastRunNoticeByProject.clear();
      for (const conn of [...activeSseConnections]) {
        conn.close();
      }
      activeSseConnections.clear();
      await Promise.allSettled([autopilot.close(), agentRunner.close()]);
      while (inFlightOpsByProject.size > 0) {
        const pending = Array.from(inFlightOpsByProject.values()).flatMap((set) => Array.from(set));
        if (pending.length === 0) break;
        await Promise.allSettled(pending);
      }
    },
  };
}
