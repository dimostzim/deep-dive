// HTTP & SSE route handler for Deep Dive v2 Living Results Draft projects.
// Mounts under /api/v2/* behind src/server/server.ts's host, origin, Sec-Fetch-Site, and token/cookie auth checks.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { AgentProgram } from "../agent-programs/agent-program.ts";
import { isAgentProgramChoice } from "../server/board-store.ts";
import { InvalidExportRequest, validateExportDestinationFolder } from "../server/export-pinned.ts";
import type { AgentProgramChoice } from "../shared/api.ts";
import { inspectSourcesQuick, V2AgentRunner, type V2LaunchedRun, type V2PythonEnvResolver } from "./agent-runner.ts";
import type {
  V2AddClaimRequest,
  V2AskRequest,
  V2AutopilotConfig,
  V2AutopilotScope,
  V2AutopilotStopWhen,
  V2BreakItRequest,
  V2CheckDetailResponse,
  V2CreateProjectRequest,
  V2DeterministicBreakItKind,
  V2EditClaimRequest,
  V2ExportRequest,
  V2ExportResponse,
  V2FigureItem,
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
} from "./api-types.ts";
import { V2AutopilotController, type AutopilotLimitsCache } from "./autopilot.ts";
import { buildPersistedBriefing, readPersistedBriefing, writePersistedBriefing } from "./briefing.ts";
import { parseCsvRecords, profileCsvFile } from "./csv-profile.ts";
import { renderDraftMarkdown } from "./draft-renderer.ts";
import { evaluateProject } from "./evaluator.ts";
import { exportReproducibleBundle } from "./export-runner.ts";
import {
  SandboxUnavailableError,
  updateCheckParamsAndRerunSandboxed,
  type V2SandboxMode,
} from "./sandbox-runner.ts";
import { getLatestUndoableSnapshot, SnapshotStaleError, undoFullAutoSnapshot } from "./snapshot.ts";
import {
  assertSafeRelativePath,
  assertValidId,
  createProjectFolder,
  isValidId,
  ProjectNotFoundError,
  readCheckParams,
  readOnDiskCheckHashes,
  readProject,
  resolveSafeProjectPath,
  sha256File,
  validateClaim,
  withProjectLock,
  writeProject,
} from "./store.ts";
import { acceptChange, confirmClaim, rejectChange } from "./tracked-changes.ts";
import type {
  BriefingDiff,
  Check,
  Claim,
  ClaimPrimaryStatus,
  DraftProject,
  ProjectGuidanceItem,
} from "./types.ts";

const API_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "frame-ancestors 'none'",
};
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 25_000;
const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const DRAFT_MD_FILE = "DRAFT.md";
const SOURCES_DIR = "sources";
const CHECKS_DIR = "checks";
const DEFAULT_SCRIPT_FILE = "script.py";
const DEFAULT_OUT_DIR = "out";
const WORK_CHOICE_REL = "work/v2-agent-choice.json";
const MAX_NOTE_LENGTH = 500;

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
        await copyFile(source.absPath, destPath, constants.COPYFILE_EXCL);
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

  const figures: V2FigureItem[] = [];
  for (const check of orderedChecks) {
    if (check.kind === "data" && check.result?.figurePath) {
      const cacheKey = await computeFigureCacheKey(projectDir, check);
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
      const cacheKey = await computeFigureCacheKey(projectDir, check);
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

async function writeDraftMarkdownFile(projectDir: string, project: DraftProject): Promise<void> {
  const onDiskHashes = await readOnDiskCheckHashes(projectDir, project);
  const evaluated = evaluateProject(project, onDiskHashes);
  const draftPath = await resolveSafeProjectPath(projectDir, DRAFT_MD_FILE, DRAFT_MD_FILE);
  const tmpPath = `${draftPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, renderDraftMarkdown(evaluated), "utf8");
    await rename(tmpPath, draftPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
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

export function createV2ServerRouter(options: V2ServerRouterOptions): V2ServerRouter {
  const agentRunner = new V2AgentRunner({
    agentPrograms: options.agentPrograms,
    packageCacheFolder: options.packageCacheFolder,
    pythonsFolder: options.pythonsFolder,
    uvPath: options.uvPath,
    ...(options.pdfToolsFolder !== undefined ? { pdfToolsFolder: options.pdfToolsFolder } : {}),
    ...(options.pythonCommand !== undefined ? { pythonCommand: options.pythonCommand } : {}),
    ...(options.resolvePythonEnv !== undefined ? { resolvePythonEnv: options.resolvePythonEnv } : {}),
    ...(options.requireFigure !== undefined ? { requireFigure: options.requireFigure } : {}),
    ...(options.sandboxMode !== undefined ? { sandboxMode: options.sandboxMode } : {}),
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
  const lastErrorByProject = new Map<string, string>();
  const choiceByProject = new Map<string, AgentProgramChoice>();
  const deletingProjects = new Set<string>();
  const inFlightOpsByProject = new Map<string, Set<Promise<unknown>>>();
  const activeSseConnections = new Set<{ projectId: string; close(): void }>();
  let isClosed = false;

  const emitChanged = (projectId: string, options?: { bump?: boolean }): void => {
    if (options?.bump !== false && !deletingProjects.has(projectId)) {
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
    emitChanged(projectId);
  });

  autopilot.on("changed", (projectId: string) => {
    if (deletingProjects.has(projectId)) return;
    const status = autopilot.readStatus(projectId);
    if (!status.isRunning && status.lastBriefing !== undefined) {
      lastBriefingByProject.set(projectId, status.lastBriefing);
    }
    emitChanged(projectId);
  });

  function attachRunOutcomeHandler(projectId: string, projectDir: string, launched: V2LaunchedRun): void {
    void launched.done
      .then(async (outcome) => {
        if (deletingProjects.has(projectId)) return;
        if (outcome.ingestion !== undefined) {
          lastBriefingByProject.set(projectId, outcome.ingestion.diff);
          const latestUndo = await getLatestUndoableSnapshot(projectDir).catch(() => undefined);
          const persisted = buildPersistedBriefing(
            outcome.ingestion.before,
            outcome.ingestion.after,
            outcome.ingestion.diff,
            {
              runId: outcome.runId,
              mode: "single-run",
              runLabel: launched.report.label,
              runsCompleted: Math.max(1, outcome.ingestion.executedCheckCount),
              undoAvailable: Boolean(latestUndo),
              ...(latestUndo !== undefined ? { snapshotId: latestUndo.snapshotId } : {}),
            },
          );
          await writePersistedBriefing(projectDir, persisted).catch(() => {});
        }
        if (outcome.error !== undefined) {
          lastErrorByProject.set(projectId, outcome.error);
        } else if (!outcome.stopped) {
          lastErrorByProject.delete(projectId);
        }
        emitChanged(projectId);
      })
      .catch((error) => {
        console.error(`Unhandled error processing v2 run outcome for project "${projectId}":`, error);
      });
  }

  async function resolveBoardsReal(): Promise<string> {
    await mkdir(options.boardsFolder, { recursive: true });
    return realpath(options.boardsFolder);
  }

  async function resolveProjectDir(projectId: string, opts?: { allowDeleting?: boolean }): Promise<string> {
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

  async function buildProjectState(projectId: string, projectDir: string): Promise<V2ProjectStateResponse> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Capture revision BEFORE reading disk so a slow read can never stamp a newer revision onto stale data.
      const rev = getProjectRevision(projectId);
      const project = await readProject(projectDir);
      const [onDiskHashes, sources, savedChoice, figures, rawPersistedBriefing, latestUndo] = await Promise.all([
        readOnDiskCheckHashes(projectDir, project),
        inspectSourcesQuick(projectDir),
        resolveProjectChoice(projectId, projectDir),
        collectFigures(projectId, projectDir, project),
        readPersistedBriefing(projectDir),
        getLatestUndoableSnapshot(projectDir),
      ]);
      const evaluated = evaluateProject(project, onDiskHashes);
      const draftMarkdown = renderDraftMarkdown(evaluated);
      const activeRuns = agentRunner.listActiveRuns(projectId);
      const autopilotStatus = autopilot.readStatus(projectId);
      const undoAvailable = Boolean(latestUndo);
      const persistedBriefing =
        rawPersistedBriefing !== undefined
          ? { ...rawPersistedBriefing, undoAvailable }
          : undefined;
      const lastBriefing =
        lastBriefingByProject.get(projectId) ?? autopilotStatus.lastBriefing ?? persistedBriefing?.diff;
      const lastError = lastErrorByProject.get(projectId);

      if (getProjectRevision(projectId) !== rev && attempt < maxAttempts) {
        continue;
      }

      return {
        revision: rev,
        evaluated,
        draftMarkdown,
        sources,
        figures,
        activeRuns,
        autopilot: autopilotStatus,
        ...(lastBriefing !== undefined ? { lastBriefing } : {}),
        ...(persistedBriefing !== undefined ? { persistedBriefing } : {}),
        undoAvailable,
        guidance: project.guidance ?? [],
        ...(lastError !== undefined ? { lastError } : {}),
        ...(savedChoice !== undefined ? { agentProgramChoice: savedChoice } : {}),
      };
    }

    // Unreachable, satisfies TypeScript return analysis.
    throw new V2HttpError(500, "Failed to read consistent project state.");
  }

  async function listProjects(): Promise<V2ProjectSummary[]> {
    const boardsReal = await resolveBoardsReal();
    const entries = await readdir(boardsReal, { withFileTypes: true });
    const summaries: V2ProjectSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!isValidId(entry.name)) continue;
      const projectDir = path.join(boardsReal, entry.name);
      const hasProjectJson = await lstat(path.join(projectDir, PROJECT_FILE)).then(
        (s) => !s.isSymbolicLink() && s.isFile(),
        () => false,
      );
      const hasClaimsJson = await lstat(path.join(projectDir, CLAIMS_FILE)).then(
        (s) => !s.isSymbolicLink() && s.isFile(),
        () => false,
      );
      if (!hasProjectJson || !hasClaimsJson) continue;

      try {
        const project = await readProject(projectDir);
        const [onDiskHashes, sources] = await Promise.all([
          readOnDiskCheckHashes(projectDir, project),
          inspectSourcesQuick(projectDir),
        ]);
        const evaluated = evaluateProject(project, onDiskHashes);
        const liveClaims = evaluated.claims.filter((c) => c.claim.retiredAt === undefined);
        const statusCounts = makeEmptyStatusCounts();
        for (const claim of liveClaims) {
          statusCounts[claim.primaryStatus] = (statusCounts[claim.primaryStatus] ?? 0) + 1;
        }
        const hasActiveRun =
          agentRunner.listActiveRuns(project.id).length > 0 || autopilot.readStatus(project.id).isRunning;
        summaries.push({
          id: project.id,
          title: project.title,
          question: project.question,
          claimCount: liveClaims.length,
          statusCounts,
          pendingChangeCount: evaluated.pendingChanges.length,
          sourceCount: sources.length,
          hasActiveRun,
          updatedAt: project.updatedAt,
        });
      } catch (err) {
        console.warn(`Skipping unreadable v2 project folder "${entry.name}":`, err instanceof Error ? err.message : err);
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
    const question =
      typeof rawQuestion === "string" && rawQuestion.trim() !== ""
        ? rawQuestion.trim()
        : `Explore ${title}`;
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
    const choice =
      body.choice !== undefined ? validateAgentProgramChoice(body.choice, options.agentPrograms) : undefined;

    const req: V2CreateProjectRequest = {
      title,
      question,
      scopeNotes,
      ...(validatedSources.length > 0 ? { sourcePaths: validatedSources.map((s) => s.absPath) } : {}),
      ...(choice !== undefined ? { choice } : {}),
      ...(rawStartIntake !== undefined ? { startIntake: rawStartIntake } : {}),
    };

    const { id, projectDir } = await allocateProjectFolder(req.title);
    try {
      const project = await createProjectFolder(projectDir, {
        id,
        title: req.title,
        question,
        scopeNotes,
      });
      const copied = await copyValidatedSourcesIntoProject(projectDir, validatedSources);
      await writeDraftMarkdownFile(projectDir, project);
      mutationRevisionByProject.set(id, 1);
      if (choice !== undefined) {
        choiceByProject.set(id, choice);
        await writeSavedProjectChoice(projectDir, choice);
        await options.writeLastAgentProgramChoice?.(choice).catch(() => {});
      }
      if (req.startIntake !== false && copied.length > 0) {
        const launched = await agentRunner.startIntakeRun(id, projectDir, choice);
        attachRunOutcomeHandler(id, projectDir, launched);
      }
    } catch (err) {
      await rm(projectDir, { recursive: true, force: true }).catch(() => {});
      throw err;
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
        lastErrorByProject.delete(projectId);
        choiceByProject.delete(projectId);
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

        const updatedProject: DraftProject = {
          ...project,
          title,
          question,
          scopeNotes,
          requireBreakItForReplication,
          updatedAt: new Date().toISOString(),
        };
        await writeProject(projectDir, updatedProject);
        await writeDraftMarkdownFile(projectDir, updatedProject);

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

      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        await copyValidatedSourcesIntoProject(projectDir, validated);
        const project = await readProject(projectDir);
        const updatedProject: DraftProject = { ...project, updatedAt: new Date().toISOString() };
        await writeProject(projectDir, updatedProject);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      sendJson(response, await buildProjectState(projectId, projectDir));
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
      const launched = await agentRunner.startIntakeRun(projectId, projectDir, choice);
      attachRunOutcomeHandler(projectId, projectDir, launched);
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

      const trimmedText = req.text.trim();
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const now = new Date().toISOString();
        const claimId = generateNextClaimId(project);
        const newClaim: Claim = {
          id: claimId,
          text: trimmedText,
          evidence: [],
          ...(competingGroupId !== undefined ? { competingGroupId } : {}),
          authoredBy: { actor: "scientist" },
          createdAt: now,
          updatedAt: now,
        };
        validateClaim(newClaim);

        const updatedProject: DraftProject = {
          ...project,
          claims: [...project.claims, newClaim],
          updatedAt: now,
        };
        await writeProject(projectDir, updatedProject);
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
      if (typeof req.text !== "string" || req.text.trim() === "") {
        throw new V2HttpError(400, "Claim text must be a non-empty string.");
      }
      const trimmedText = req.text.trim();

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

        const nextCompetingGroupId = parsedCompetingGroup.provided
          ? parsedCompetingGroup.value
          : existing.competingGroupId;

        const now = new Date().toISOString();
        // Hand-editing a claim confirms it as scientist-owned so Full Auto will never overwrite or retire it.
        const { competingGroupId: _droppedGroup, reviewState: _clearedReview, ...existingBase } = existing;
        const editedClaim: Claim = {
          ...existingBase,
          text: trimmedText,
          ...(nextCompetingGroupId !== undefined ? { competingGroupId: nextCompetingGroupId } : {}),
          authoredBy: { actor: "scientist" },
          updatedAt: now,
        };
        validateClaim(editedClaim);

        const updatedProject: DraftProject = {
          ...project,
          claims: project.claims.map((c) => (c.id === claimId ? editedClaim : c)),
          updatedAt: now,
        };
        await writeProject(projectDir, updatedProject);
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
    const projectDir = await resolveProjectDir(projectId);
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
      check,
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
    const projectDir = await resolveProjectDir(projectId);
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

      const resolvedEnv =
        options.pythonCommand === undefined && options.resolvePythonEnv !== undefined
          ? await options.resolvePythonEnv()
          : undefined;
      const effectivePythonCommand = options.pythonCommand ?? resolvedEnv?.pythonPath;

      const rerun = await updateCheckParamsAndRerunSandboxed(projectDir, checkId, req.paramsPatch, {
        pythonsFolder: options.pythonsFolder,
        uvPath: options.uvPath,
        sandboxMode: options.sandboxMode ?? "os",
        ...(effectivePythonCommand !== undefined ? { pythonCommand: effectivePythonCommand } : {}),
        ...(resolvedEnv?.envLockHash !== undefined ? { envLockHash: resolvedEnv.envLockHash } : {}),
        ...(resolvedEnv?.mplCacheDir !== undefined ? { mplCacheDir: resolvedEnv.mplCacheDir } : {}),
      });

      lastBriefingByProject.set(projectId, rerun.diff);
      lastErrorByProject.delete(projectId);
      emitChanged(projectId);

      const state = await buildProjectState(projectId, projectDir);
      const payload: V2UpdateParamsResponse = {
        state,
        diff: rerun.diff,
        check: rerun.check,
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

        const nextProject =
          action === "accept"
            ? acceptChange(project, changeId, "scientist")
            : rejectChange(project, changeId, "scientist", undefined, resolutionNote);

        await writeProject(projectDir, nextProject);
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
      const launched = await agentRunner.startRivalsRun(projectId, projectDir, claimId, choice);
      attachRunOutcomeHandler(projectId, projectDir, launched);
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

      // Locate primary/replication check with design first, then any linked data CSV, then first project CSV.
      const linkedChecks = claim.evidence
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
            item.check.design?.comparison.kind === "two-group",
        )?.check ??
        linkedChecks.find(
          (item) => item.check.kind === "data" && item.check.design?.comparison.kind === "two-group",
        )?.check;

      const design = primaryWithTwoGroupDesign?.design;
      if (!design || design.comparison.kind !== "two-group") {
        throw new V2HttpError(
          400,
          "Cannot run a quick confound check because this finding has no linked two-group comparison design.",
        );
      }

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
      let strataWithBothGroups = 0;
      let rawCsv: string;
      try {
        rawCsv = await readFile(csvFullPath, "utf8");
      } catch (readErr) {
        throw new V2HttpError(
          400,
          `Could not read CSV "${safeSourceRel}" for confound check: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
        );
      }
      const records = parseCsvRecords(rawCsv);
      const headers = (records[0] ?? []).map((h) => h.trim());
      const stratIdx = headers.indexOf(column);
      const condIdx = headers.indexOf(conditionColumn);
      if (stratIdx === -1 || condIdx === -1) {
        throw new V2HttpError(
          400,
          `CSV "${safeSourceRel}" is missing required column "${stratIdx === -1 ? column : conditionColumn}".`,
        );
      }
      const condsByStratum = new Map<string, Set<string>>();
      for (let i = 1; i < records.length; i += 1) {
        const row = records[i]!;
        const strat = (row[stratIdx] ?? "").trim();
        const cond = (row[condIdx] ?? "").trim();
        if (!strat || (cond !== groupA && cond !== groupB)) continue;
        let set = condsByStratum.get(strat);
        if (!set) {
          set = new Set();
          condsByStratum.set(strat, set);
        }
        set.add(cond);
      }
      for (const set of condsByStratum.values()) {
        if (set.has(groupA) && set.has(groupB)) {
          strataWithBothGroups += 1;
        }
      }

      const breakItRequest: V2BreakItRequest =
        strataWithBothGroups >= 2
          ? {
              mode: "deterministic",
              deterministicKind: "subgroup-reversal",
              sourceFile: safeSourceRel,
              params: {
                input_csv: safeSourceRel,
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
              params: {
                input_csv: safeSourceRel,
                group_column: column,
                condition_column: conditionColumn,
                value_column: valueColumn,
                group_a: groupA,
                group_b: groupB,
              },
            };

      const result = await agentRunner.runDeterministicBreakIt(projectDir, claimId, breakItRequest, {
        actor: "scientist",
      });
      lastBriefingByProject.set(projectId, result.diff);
      lastErrorByProject.delete(projectId);
      emitChanged(projectId);
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { state, check: result.check });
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
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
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
      await withProjectLock(projectDir, async () => {
        if (deletingProjects.has(projectId)) {
          throw new V2HttpError(409, `Project "${projectId}" is being deleted.`);
        }
        const project = await readProject(projectDir);
        const currentGuidance = project.guidance ?? [];
        if (!currentGuidance.some((g) => g.id === guidanceId)) {
          throw new V2HttpError(404, `Guidance item "${guidanceId}" not found.`);
        }
        const remaining = currentGuidance.filter((g) => g.id !== guidanceId);
        const now = new Date().toISOString();
        const { guidance: _dropped, ...baseProject } = project;
        const updatedProject: DraftProject = {
          ...baseProject,
          ...(remaining.length > 0 ? { guidance: remaining } : {}),
          updatedAt: now,
        };
        await writeProject(projectDir, updatedProject);
        await writeDraftMarkdownFile(projectDir, updatedProject);
        bumpProjectRevision(projectId);
      });

      emitChanged(projectId, { bump: false });
      const state = await buildProjectState(projectId, projectDir);
      sendJson(response, { state });
    });
  }

  async function handleUndoFullAuto(
    projectId: string,
    response: ServerResponse,
  ): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
      if (agentRunner.listActiveRuns(projectId).length > 0 || autopilot.readStatus(projectId).isRunning) {
        throw new V2HttpError(409, "Cannot undo Full Auto while an analysis run or autopilot session is active.");
      }

      const latest = await getLatestUndoableSnapshot(projectDir);
      if (!latest) {
        throw new V2HttpError(404, "No undoable Full Auto snapshot is available for this project.");
      }

      const { restoredChecksRemoved } = await undoFullAutoSnapshot(projectDir, latest.snapshotId);
      lastBriefingByProject.delete(projectId);
      lastErrorByProject.delete(projectId);
      autopilot.clearProject(projectId);
      emitChanged(projectId);

      const state = await buildProjectState(projectId, projectDir);
      const payload: V2UndoFullAutoResponse = {
        state,
        restoredChecksRemoved,
      };
      sendJson(response, payload);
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
      const choice =
        req.choice !== undefined
          ? validateAgentProgramChoice(req.choice, options.agentPrograms)
          : await resolveProjectChoice(projectId, projectDir);

      lastErrorByProject.delete(projectId);
      const launched = await agentRunner.startAskRun(projectId, projectDir, req.prompt.trim(), {
        ...(req.claimId !== undefined ? { claimId: req.claimId } : {}),
        ...(req.kind !== undefined ? { kind: req.kind } : {}),
        ...(choice !== undefined ? { choice } : {}),
      });
      attachRunOutcomeHandler(projectId, projectDir, launched);
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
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
        const req: V2BreakItRequest = {
          mode: "deterministic",
          ...(typeof body.deterministicKind === "string"
            ? { deterministicKind: body.deterministicKind as V2DeterministicBreakItKind }
            : {}),
          ...(typeof body.sourceFile === "string" ? { sourceFile: body.sourceFile } : {}),
          ...(isPlainObject(body.params) ? { params: body.params } : {}),
        };
        let result;
        try {
          result = await agentRunner.runDeterministicBreakIt(projectDir, claimId, req, {
            actor: "scientist",
          });
        } catch (err) {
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

      const choice =
        body.choice !== undefined ? validateAgentProgramChoice(body.choice, options.agentPrograms) : undefined;
      lastErrorByProject.delete(projectId);
      const launched = await agentRunner.startBreakItRun(projectId, projectDir, claimId, choice);
      attachRunOutcomeHandler(projectId, projectDir, launched);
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
      const projectDir = await resolveProjectDir(projectId);
      if (runId !== undefined) {
        if (!isValidId(runId)) {
          throw new V2HttpError(400, `Invalid run ID "${runId}".`);
        }
        await agentRunner.stopRun(projectId, runId);
      } else {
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

      const config: V2AutopilotConfig = {
        scope: body.scope as V2AutopilotScope,
        maxDurationMs: body.maxDurationMs as number,
        maxRuns: body.maxRuns as number,
        stopWhen: body.stopWhen as V2AutopilotStopWhen,
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(choice !== undefined ? { choice } : {}),
        ...(typeof body.crossProviderBreakIt === "boolean"
          ? { crossProviderBreakIt: body.crossProviderBreakIt }
          : {}),
      };

      try {
        await autopilot.start(projectId, projectDir, config);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already running")) {
          throw new V2HttpError(409, msg);
        }
        throw new V2HttpError(400, msg);
      }
      emitChanged(projectId);
      sendJson(response, await buildProjectState(projectId, projectDir), 202);
    });
  }

  async function handleStopAutopilot(projectId: string, response: ServerResponse): Promise<void> {
    await trackProjectOp(projectId, async () => {
      const projectDir = await resolveProjectDir(projectId);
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
    const projectDir = await resolveProjectDir(projectId);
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
      const projectDir = await resolveProjectDir(projectId);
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

      const targetDir = await resolveValidatedExportTarget(projectId, projectDir, req.destinationFolder);
      const exported = await exportReproducibleBundle(projectDir, targetDir, {
        ...(req.tolerance !== undefined ? { tolerance: req.tolerance } : {}),
      });

      options.onExportCreated?.(exported.destDir);
      const payload: V2ExportResponse = {
        exportFolder: exported.destDir,
        runAllPath: exported.runAllPath,
        exportedSources: exported.exportedSources,
        exportedChecks: exported.exportedChecks,
        ...(exported.skippedChecks.length > 0 ? { skippedChecks: exported.skippedChecks } : {}),
        ...(exported.warnings.length > 0 ? { warnings: exported.warnings } : {}),
      };
      sendJson(response, payload, 201);
    });
  }

  async function handleEvents(
    projectId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const projectDir = await resolveProjectDir(projectId);
    let closed = false;
    let sending = Promise.resolve();
    let sendQueued = false;
    let waitingForDrain = false;
    let pendingPayload: string | undefined;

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
      if (pendingPayload !== undefined) {
        const nextPayload = pendingPayload;
        pendingPayload = undefined;
        writeSnapshotPayload(nextPayload);
      }
    };

    const writeSnapshotPayload = (payload: string): void => {
      if (closed || isClosed || response.writableEnded || response.destroyed) return;
      if (waitingForDrain) {
        // Backpressure active: retain only the latest snapshot payload until drain fires.
        pendingPayload = payload;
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
      pendingPayload = undefined;
      clearInterval(heartbeat);
      response.off("drain", onDrain);
      events.off("changed", onChanged);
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
          writeSnapshotPayload(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`);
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
    pushSnapshot();
  }

  function mapError(error: unknown): { status: number; message: string } {
    if (error instanceof V2HttpError) {
      return { status: error.status, message: error.message };
    }
    if (error instanceof ProjectNotFoundError) {
      return { status: 404, message: error.message };
    }
    if (error instanceof InvalidExportRequest) {
      return { status: 400, message: error.message };
    }
    if (error instanceof SandboxUnavailableError) {
      return { status: 503, message: error.message };
    }
    if (error instanceof SnapshotStaleError) {
      return { status: 409, message: error.message };
    }
    if (error instanceof Error) {
      const msg = error.message;
      if (/not found/i.test(msg)) {
        return { status: 404, message: msg };
      }
      if (
        /already exists|already running|already accepted|already rejected|already been undone|already explains|cannot generate rivals|retired/i.test(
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
          const projectDir = await resolveProjectDir(projectId);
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
        sendJson(response, { error: mapped.message }, mapped.status);
        return true;
      }
    },

    async close(): Promise<void> {
      isClosed = true;
      for (const conn of [...activeSseConnections]) {
        conn.close();
      }
      activeSseConnections.clear();
      await Promise.allSettled([autopilot.close(), agentRunner.close()]);
    },
  };
}
