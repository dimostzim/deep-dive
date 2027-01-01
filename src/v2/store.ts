// Atomic folder-backed persistence, strict validation, hashing, and CSV DataUnit extraction for Deep Dive v2.

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildQuestionAnswerBasisInput,
  isQuestionAnswerBasisStale,
  QUESTION_ANSWER_BASIS_PREFIX,
} from "./draft-renderer.ts";
import {
  checkQuotedTsvFieldStart,
  classifyInputFileKindByExtension,
  detectTabularDelimiter,
  detectTabularLayout,
  GzipDecompressionLimitError,
  isNumericMissingValueSentinel,
  MAX_TABULAR_FIELD_CHARS,
  normalizeTabularHeaders,
  parseTabularRecords,
  readTabularPrefixDecoded,
  streamDecodedTextChunks,
  Utf8StreamDecodeError,
  type TabularDelimiter,
  type TabularTextEncoding,
} from "./tabular-format.ts";
import type {
  ActorKind,
  Check,
  CheckDesignClaimAssertion,
  CheckDesignEstimand,
  CheckDesignLowOperator,
  CheckEnvironmentSpec,
  CheckKind,
  CheckOrigin,
  CheckResultPayload,
  CheckRole,
  CheckRunRecord,
  CheckVerdict,
  Claim,
  ClaimEvidenceLink,
  ClaimRelevanceRole,
  ClaimRetiredKind,
  DataUnit,
  DataUnitKind,
  DirectionBriefStatus,
  DirectionQuestionEffect,
  DraftProject,
  EvaluatedProject,
  EvidenceDirection,
  EvidenceSourceKind,
  FetchedSourceRecord,
  InputFileKind,
  KeyedTable,
  OnDiskCheckHashes,
  PassageEvidence,
  PlannedTest,
  PlannedTestRole,
  ProjectDirectionBrief,
  ProjectGuidanceItem,
  ProjectQuestion,
  QuestionAnswerStaleReason,
  QuestionSuggestion,
  QuestionSuggestionKind,
  SourceSamplingRecord,
  TrackedChange,
  TrackedChangeKind,
  TrackedChangeStatus,
} from "./types.ts";
import { V2_SCHEMA_VERSION } from "./types.ts";

export { detectTabularDelimiter };

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const DEFAULT_QUESTION_ID = "q-1";

const VALID_QUESTION_SUGGESTION_KINDS: ReadonlySet<string> = new Set<QuestionSuggestionKind>([
  "refine",
  "new-question",
]);

const VALID_ACTORS: ReadonlySet<string> = new Set<ActorKind>(["scientist", "agent"]);
const VALID_CHECK_KINDS: ReadonlySet<string> = new Set<CheckKind>(["data", "passage"]);
const VALID_CHECK_ORIGINS: ReadonlySet<string> = new Set<CheckOrigin>(["local", "fetched"]);
const VALID_EVIDENCE_SOURCE_KINDS: ReadonlySet<string> = new Set<EvidenceSourceKind>([
  "measured",
  "simulation",
  "published-values",
]);
const VALID_INPUT_FILE_KINDS: ReadonlySet<string> = new Set<InputFileKind>([
  "tabular",
  "binary-data",
  "pdf",
  "notes",
  "other",
]);
const VALID_CHECK_DESIGN_ESTIMANDS: ReadonlySet<string> = new Set<CheckDesignEstimand>([
  "mean-difference",
  "adjusted",
  "equivalence",
  "non-parametric",
]);
const VALID_CHECK_DESIGN_CLAIM_ASSERTIONS: ReadonlySet<string> = new Set<CheckDesignClaimAssertion>([
  "effect",
  "no-difference",
  "equivalence",
]);
const VALID_CHECK_DESIGN_LOW_OPERATORS: ReadonlySet<string> = new Set<CheckDesignLowOperator>(["lt", "le"]);
const VALID_ANSWER_STALE_REASONS: ReadonlySet<string> = new Set<QuestionAnswerStaleReason>([
  "dismissed",
  "source-removed",
  "synthesis-failed",
  "edited",
]);
const VALID_RELEVANCE_ROLES: ReadonlySet<string> = new Set<ClaimRelevanceRole>([
  "direct",
  "limitation",
  "alternative",
  "background",
]);
const VALID_CLAIM_RETIRED_KINDS: ReadonlySet<string> = new Set<ClaimRetiredKind>([
  "contradicted",
  "dismissed",
  "source-removed",
]);
const VALID_FETCHED_SOURCE_KINDS: ReadonlySet<string> = new Set<FetchedSourceRecord["kind"]>(["paper", "table"]);
const VALID_DIRECTION_EFFECTS: ReadonlySet<string> = new Set<DirectionQuestionEffect>(["sets-question", "focus"]);
const VALID_DIRECTION_STATUSES: ReadonlySet<string> = new Set<DirectionBriefStatus>(["awaiting-user", "applied", "skipped"]);
const VALID_DIRECTION_RESOLVED_BY: ReadonlySet<string> = new Set(["scientist", "full-auto"]);
const VALID_CHECK_ROLES: ReadonlySet<string> = new Set<CheckRole>(["primary", "replication", "control", "break-it", "context"]);
const VALID_PLANNED_TEST_ROLES: ReadonlySet<string> = new Set<PlannedTestRole>(["primary", "control", "break-it"]);
const VALID_CHECK_VERDICTS: ReadonlySet<string> = new Set<CheckVerdict>(["supports", "contradicts", "fragile", "inconclusive", "failed", "stale"]);
const VALID_RESULT_VERDICTS: ReadonlySet<string> = new Set<Exclude<CheckVerdict, "stale">>(["supports", "contradicts", "fragile", "inconclusive", "failed"]);
const VALID_DIRECTIONS: ReadonlySet<string> = new Set<EvidenceDirection>(["same", "opposite"]);
const VALID_UNIT_KINDS: ReadonlySet<string> = new Set<DataUnitKind>(["global", "local"]);
const VALID_CHANGE_KINDS: ReadonlySet<string> = new Set<TrackedChangeKind>([
  "add-claim",
  "reword-claim",
  "retire-claim",
  "remove-evidence",
  "reclassify-evidence",
]);
const VALID_CHANGE_STATUSES: ReadonlySet<string> = new Set<TrackedChangeStatus>(["pending", "accepted", "rejected"]);
const VALID_RESOLVED_BY: ReadonlySet<string> = new Set(["scientist", "full-auto"]);

const PROJECT_FILE = "project.json";
const CLAIMS_FILE = "claims.json";
const CHECKS_DIR = "checks";
const SOURCES_DIR = "sources";
const CHECK_FILE = "check.json";
const ROW_FINGERPRINTS_FILE = "row-fingerprints.json";
const DEFAULT_SCRIPT_FILE = "script.py";
const DEFAULT_PARAMS_FILE = "params.json";
const DEFAULT_OUT_DIR = "out";
const RESULT_FILE = "result.json";
const MAX_SHA256_CACHE_ENTRIES = 2048;
const MAX_ROW_FINGERPRINTS_CACHE_ENTRIES = 256;
const MAX_RESULT_JSON_CACHE_ENTRIES = 512;
const READ_PROJECT_CONCURRENCY = 16;
const READ_HASHES_CONCURRENCY = 16;
export const ROW_FINGERPRINT_CAP = 100_000;
export const MAX_ROW_FINGERPRINT_KEYS = ROW_FINGERPRINT_CAP;
const SHA256_LOWERCASE_HEX_PATTERN = /^[0-9a-f]{64}$/;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex = idx + 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export class ProjectNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectNotFoundError";
  }
}

const projectLockQueues = new Map<string, Promise<void>>();
const checkLockQueues = new Map<string, Promise<void>>();

function normalizeLockDirSync(projectDir: string): string {
  const resolved = path.resolve(projectDir);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      const realParent = realpathSync(path.dirname(resolved));
      return path.join(realParent, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

async function withKeyedLock<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  queues.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === chained) {
      queues.delete(key);
    }
  }
}

export async function withProjectLock<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeLockDirSync(projectDir);
  return withKeyedLock(projectLockQueues, key, fn);
}

export async function withCheckLock<T>(projectDir: string, checkId: string, fn: () => Promise<T>): Promise<T> {
  const safeCheckId = assertValidId(checkId, "checkId");
  const normalizedDir = normalizeLockDirSync(projectDir);
  return withKeyedLock(checkLockQueues, `${normalizedDir}::${safeCheckId}`, fn);
}

export interface ExtractCsvDataUnitOptions {
  unitColumn?: string;
  /** Optional scientist-confirmed sample ID column; preferred over heuristic unitColumn when present in headers. */
  sampleIdColumn?: string;
  /** Optional source filename relative to sources/ recorded in unitColumnByInput when unit IDs are extracted. */
  sourceFile?: string;
  unitKind?: DataUnitKind;
  studyId?: string;
  cohortIds?: string[];
  derivedFromHashes?: string[];
  delimiter?: TabularDelimiter;
  maxRowFingerprints?: number;
}

export interface CreateProjectInit {
  id: string;
  title: string;
  question?: string;
  questions?: ProjectQuestion[];
  previousQuestion?: string;
  questionSuggestion?: QuestionSuggestion;
  dismissedQuestionSuggestions?: string[];
  scopeNotes?: string;
  requireBreakItForReplication?: boolean;
  claims?: Claim[];
  checks?: Record<string, Check>;
  trackedChanges?: TrackedChange[];
  guidance?: ProjectGuidanceItem[];
  overviewSummary?: string;
  suggestedQuestions?: string[];
  directionBrief?: ProjectDirectionBrief;
  answerSummary?: string;
  fetchedSources?: FetchedSourceRecord[];
  sourceSamplingRecords?: Record<string, SourceSamplingRecord>;
  ancestryChecks?: Record<string, Check>;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateProjectMetaPatch {
  title?: string;
  question?: string;
  questions?: ProjectQuestion[] | null;
  previousQuestion?: string | null;
  questionSuggestion?: QuestionSuggestion | null;
  dismissedQuestionSuggestions?: string[] | null;
  scopeNotes?: string;
  requireBreakItForReplication?: boolean;
  overviewSummary?: string | null;
  suggestedQuestions?: string[] | null;
  directionBrief?: ProjectDirectionBrief | null;
  answerSummary?: string | null;
  fetchedSources?: FetchedSourceRecord[];
  sourceSamplingRecords?: Record<string, SourceSamplingRecord> | null;
}

export interface CheckSupplementalFiles {
  script?: string;
  params?: Record<string, unknown>;
}

interface StoredProjectMetadata {
  schemaVersion: typeof V2_SCHEMA_VERSION;
  id: string;
  title: string;
  question: string;
  questions?: ProjectQuestion[];
  previousQuestion?: string;
  questionSuggestion?: QuestionSuggestion;
  dismissedQuestionSuggestions?: string[];
  scopeNotes: string;
  requireBreakItForReplication: boolean;
  guidance?: ProjectGuidanceItem[];
  overviewSummary?: string;
  suggestedQuestions?: string[];
  directionBrief?: ProjectDirectionBrief;
  answerSummary?: string;
  fetchedSources?: FetchedSourceRecord[];
  sourceSamplingRecords?: Record<string, SourceSamplingRecord>;
  ancestryChecks?: Record<string, Check>;
  createdAt: string;
  updatedAt: string;
}

interface StoredClaimsDocument {
  schemaVersion: typeof V2_SCHEMA_VERSION;
  claims: Claim[];
  trackedChanges: TrackedChange[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value as string[];
}

function dedupeNonEmptyStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isValidId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export function normalizeQuestionSuggestionKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function sanitizePlannedTests(raw: unknown, label = "plannedTests"): PlannedTest[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} must be an array`);
  }
  const usedIds = new Set<string>();
  const out: PlannedTest[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const text = assertNonEmptyString(entry.text, `${label}[${i}].text`).trim();
    let role: PlannedTestRole | undefined;
    if (entry.role !== undefined && entry.role !== null) {
      if (typeof entry.role !== "string" || !VALID_PLANNED_TEST_ROLES.has(entry.role)) {
        throw new Error(`Invalid ${label}[${i}].role: "${String(entry.role)}"`);
      }
      role = entry.role as PlannedTestRole;
    }
    let id: string;
    if (typeof entry.id === "string" && entry.id.trim().length > 0 && isValidId(entry.id.trim()) && !usedIds.has(entry.id.trim())) {
      id = entry.id.trim();
    } else {
      do {
        id = `pt-${randomBytes(4).toString("hex")}`;
      } while (usedIds.has(id));
    }
    usedIds.add(id);
    out.push({
      id,
      text,
      ...(role !== undefined ? { role } : {}),
    });
  }
  return out;
}

export function assertValidId(id: unknown, label = "id"): string {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new Error(`Invalid ${label}: "${String(id)}" (must match ${ID_PATTERN.source})`);
  }
  return id;
}

export function assertSafeRelativePath(relPath: unknown, label = "path"): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty relative path`);
  }
  if (relPath.includes("\0")) {
    throw new Error(`Invalid ${label}: contains NUL byte`);
  }
  if (relPath.includes("\\")) {
    throw new Error(`Invalid ${label}: backslashes are not allowed ("${relPath}")`);
  }
  if (path.isAbsolute(relPath) || relPath.startsWith("/") || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`Invalid ${label}: absolute paths are not allowed ("${relPath}")`);
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Invalid ${label}: unsafe path segment "${segment}" in "${relPath}"`);
    }
  }
  return relPath;
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
  return candidate === rootReal || candidate.startsWith(rootReal + path.sep);
}

async function resolveSafeProjectPathWithRoot(
  rootReal: string,
  relPath: string,
  label = "path",
): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const segments = safeRel.split("/");
  let current = rootReal;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = path.resolve(current, segment);
    if (!isWithinRoot(rootReal, next)) {
      throw new Error(`Invalid ${label}: "${relPath}" escapes project root`);
    }
    try {
      const stat = await lstat(next);
      if (stat.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await realpath(next);
        } catch (err) {
          if (!isErrnoWithCode(err, "ENOENT")) throw err;
          // Dangling symlink: resolve its raw target relative to parent directory.
          const linkTarget = await readlink(next);
          targetReal = path.resolve(path.dirname(next), linkTarget);
        }
        if (!isWithinRoot(rootReal, targetReal)) {
          throw new Error(`Invalid ${label}: symlink "${relPath}" escapes project root`);
        }
        current = targetReal;
      } else {
        current = next;
      }
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        // Non-existent suffix: join remaining segments purely lexically under verified current.
        const remaining = segments.slice(i);
        const finalPath = path.resolve(current, ...remaining);
        if (!isWithinRoot(rootReal, finalPath)) {
          throw new Error(`Invalid ${label}: "${relPath}" escapes project root`);
        }
        return finalPath;
      }
      throw err;
    }
  }

  return current;
}

/**
 * Resolves a validated relative path inside projectDir and rejects any symlink component
 * (existing or dangling) whose target escapes the project root.
 */
export async function resolveSafeProjectPath(projectDir: string, relPath: string, label = "path"): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const rootReal = await realpath(projectDir);
  return resolveSafeProjectPathWithRoot(rootReal, safeRel, label);
}

/**
 * Resolves a relative file path inside projectDir while rejecting any symbolic link
 * component (including links targeting another path inside projectDir) and rejecting
 * non-directory parents or non-regular existing destinations (such as directories or FIFOs).
 */
export async function resolveSafeProjectFileNoSymlink(
  projectDir: string,
  relPath: string,
  label = "path",
): Promise<{ fullPath: string; exists: boolean }> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const rootReal = await realpath(projectDir);
  const segments = safeRel.split("/");
  let current = rootReal;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = path.resolve(current, segment);
    if (!isWithinRoot(rootReal, next)) {
      throw new Error(`Invalid ${label}: "${relPath}" escapes project root`);
    }
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink()) {
        throw new Error(
          i < segments.length - 1
            ? `Invalid ${label}: parent of "${relPath}" must not be a symbolic link`
            : `Invalid ${label}: "${relPath}" must not be a symbolic link`,
        );
      }
      if (i < segments.length - 1) {
        if (!info.isDirectory()) {
          throw new Error(`Invalid ${label}: parent of "${relPath}" is not a directory`);
        }
        current = next;
      } else {
        if (!info.isFile()) {
          throw new Error(`Invalid ${label}: "${relPath}" must be a regular file, not a directory or special file`);
        }
        return { fullPath: next, exists: true };
      }
    } catch (err) {
      if (isErrnoWithCode(err, "ENOENT")) {
        const finalPath = path.resolve(current, ...segments.slice(i));
        if (!isWithinRoot(rootReal, finalPath)) {
          throw new Error(`Invalid ${label}: "${relPath}" escapes project root`);
        }
        return { fullPath: finalPath, exists: false };
      }
      throw err;
    }
  }

  return { fullPath: current, exists: true };
}

/**
 * Atomically writes a regular file inside projectDir via a sibling exclusive temp file + rename,
 * rejecting any symlink component or non-regular file (e.g. directory) along the path or destination.
 */
export async function writeProjectFileNoSymlinkAtomic(
  projectDir: string,
  relPath: string,
  content: Buffer | string,
  label = "path",
): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath, label);
  const { fullPath } = await resolveSafeProjectFileNoSymlink(projectDir, safeRel, label);

  const rootReal = await realpath(projectDir);
  const segments = safeRel.split("/");
  let current = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const next = path.resolve(current, segments[i]!);
    if (!isWithinRoot(rootReal, next)) {
      throw new Error(`Invalid ${label}: "${relPath}" escapes project root`);
    }
    try {
      await mkdir(next);
    } catch (err) {
      if (!isErrnoWithCode(err, "EEXIST")) {
        throw err;
      }
    }
    const dirInfo = await lstat(next);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`Invalid ${label}: parent of "${relPath}" must be a regular directory`);
    }
    current = next;
  }

  const tmpPath = path.join(current, `.${segments[segments.length - 1]!}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    if (typeof content === "string") {
      await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx" });
    } else {
      await writeFile(tmpPath, content, { flag: "wx" });
    }
    try {
      const destInfo = await lstat(fullPath);
      if (destInfo.isSymbolicLink()) {
        throw new Error(`Invalid ${label}: "${relPath}" must not be a symbolic link`);
      }
      if (!destInfo.isFile()) {
        throw new Error(`Invalid ${label}: "${relPath}" must be a regular file, not a directory or special file`);
      }
    } catch (err) {
      if (!isErrnoWithCode(err, "ENOENT")) {
        throw err;
      }
    }
    await rename(tmpPath, fullPath);
    return fullPath;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

interface Sha256FileCacheEntry {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  dev: bigint;
  hash: string;
}

const sha256FileCache = new Map<string, Sha256FileCacheEntry>();

interface RowFingerprintsCacheEntry {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  dev: bigint;
  counts: Record<string, number>;
}

const rowFingerprintsCache = new Map<string, RowFingerprintsCacheEntry>();
const validatedFrozenRowFingerprints = new WeakSet<object>();

interface ResultJsonCacheEntry {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  dev: bigint;
  hash: string;
  normalizedPayload?: unknown;
  parseError: boolean;
}

const resultJsonCache = new Map<string, ResultJsonCacheEntry>();

async function readRowFingerprintsCached(filePath: string): Promise<Record<string, number> | undefined> {
  const resolved = path.resolve(filePath);
  const st = await stat(resolved, { bigint: true }).catch((err) => {
    if (isErrnoWithCode(err, "ENOENT")) {
      rowFingerprintsCache.delete(resolved);
      return undefined;
    }
    throw err;
  });
  if (st === undefined) {
    return undefined;
  }
  const cached = rowFingerprintsCache.get(resolved);
  if (
    cached !== undefined &&
    cached.size === st.size &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs &&
    cached.ino === st.ino &&
    cached.dev === st.dev
  ) {
    rowFingerprintsCache.delete(resolved);
    rowFingerprintsCache.set(resolved, cached);
    return cached.counts;
  }
  let fpRaw: string;
  try {
    fpRaw = await readFile(resolved, "utf8");
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      rowFingerprintsCache.delete(resolved);
      return undefined;
    }
    throw err;
  }
  const parsedFp = JSON.parse(fpRaw) as Record<string, number>;
  if (isPlainObject(parsedFp)) {
    Object.freeze(parsedFp);
    if (rowFingerprintsCache.size >= MAX_ROW_FINGERPRINTS_CACHE_ENTRIES) {
      const oldestKey = rowFingerprintsCache.keys().next().value;
      if (oldestKey !== undefined) {
        rowFingerprintsCache.delete(oldestKey);
      }
    }
    rowFingerprintsCache.set(resolved, {
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      ino: st.ino,
      dev: st.dev,
      counts: parsedFp,
    });
  }
  return parsedFp;
}

function streamSha256File(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => reject(err));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  const st = await stat(resolved, { bigint: true });
  const cached = sha256FileCache.get(resolved);
  if (
    cached !== undefined &&
    cached.size === st.size &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs &&
    cached.ino === st.ino &&
    cached.dev === st.dev
  ) {
    sha256FileCache.delete(resolved);
    sha256FileCache.set(resolved, cached);
    return cached.hash;
  }
  const hash = await streamSha256File(resolved);
  if (sha256FileCache.size >= MAX_SHA256_CACHE_ENTRIES) {
    const oldestKey = sha256FileCache.keys().next().value;
    if (oldestKey !== undefined) {
      sha256FileCache.delete(oldestKey);
    }
  }
  sha256FileCache.set(resolved, {
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    ino: st.ino,
    dev: st.dev,
    hash,
  });
  return hash;
}

export async function hashSourceFile(projectDir: string, sourceRelativePath: string): Promise<string> {
  const safeSource = assertSafeRelativePath(sourceRelativePath, "sourceFile");
  const fullPath = await resolveSafeProjectPath(projectDir, `${SOURCES_DIR}/${safeSource}`, "sourceFile");
  return sha256File(fullPath);
}

/**
 * RFC-4180 CSV/TSV/semicolon parser supporting quoted fields, escaped quotes, embedded newlines,
 * CRLF/LF line endings, and blank trailing lines. Delegates to canonical `tabular-format.ts`.
 */
export function parseCsvRecords(rawText: string, delimiter: TabularDelimiter = ","): string[][] {
  return parseTabularRecords(rawText, delimiter);
}

async function* streamCsvRecords(
  filePath: string,
  delimiter: TabularDelimiter = ",",
  streamSpec?: { encoding: TabularTextEncoding; isGzip: boolean; skipLeadingChars?: number },
): AsyncGenerator<string[]> {
  const formatLabel = delimiter === "\t" ? "TSV" : "CSV";
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStartedQuoted = false;
  let fieldClosedQuote = false;
  let rowHadQuotedField = false;
  let emittedRows = 0;
  let carry = "";

  const chunks = streamDecodedTextChunks(
    filePath,
    streamSpec?.encoding ?? "utf-8",
    streamSpec?.isGzip ?? false,
    streamSpec?.skipLeadingChars ?? 0,
  );

  const processBuffer = function* (text: string, isEof: boolean): Generator<string[], string> {
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 >= text.length && !isEof) {
            return text.slice(i);
          }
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
        if (ch === delimiter) {
          row.push(field);
          field = "";
          fieldStartedQuoted = false;
          fieldClosedQuote = false;
          i += 1;
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          if (ch === "\r" && i + 1 >= text.length && !isEof) {
            return text.slice(i);
          }
          row.push(field);
          field = "";
          fieldStartedQuoted = false;
          fieldClosedQuote = false;
          if (rowHadQuotedField || !(row.length === 1 && row[0]!.trim() === "")) {
            emittedRows += 1;
            yield row;
          }
          row = [];
          rowHadQuotedField = false;
          if (ch === "\r" && text[i + 1] === "\n") {
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (ch === " " || (delimiter !== "\t" && ch === "\t")) {
          i += 1;
          continue;
        }
        throw new Error(`Malformed ${formatLabel}: unexpected character "${ch}" after closing quote`);
      }

      if (ch === '"') {
        if (field.length === 0 && !fieldStartedQuoted) {
          if (delimiter !== "\t") {
            inQuotes = true;
            fieldStartedQuoted = true;
            rowHadQuotedField = true;
            i += 1;
            continue;
          }
          const tsvQuote = checkQuotedTsvFieldStart(text, i, isEof);
          if (tsvQuote === "need-more") {
            return text.slice(i);
          }
          if (tsvQuote === "too-large") {
            throw new Error(
              `Malformed TSV: quoted field exceeds maximum size of ${MAX_TABULAR_FIELD_CHARS} characters`,
            );
          }
          if (tsvQuote === "unclosed") {
            throw new Error(`Malformed TSV: unclosed quoted field (row ${emittedRows + 1})`);
          }
          if (tsvQuote === "yes") {
            inQuotes = true;
            fieldStartedQuoted = true;
            rowHadQuotedField = true;
            i += 1;
            continue;
          }
          field += ch;
          i += 1;
          continue;
        }
        if (delimiter === "\t") {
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
      if (ch === delimiter) {
        row.push(field);
        field = "";
        fieldStartedQuoted = false;
        i += 1;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && i + 1 >= text.length && !isEof) {
          return text.slice(i);
        }
        row.push(field);
        field = "";
        fieldStartedQuoted = false;
        if (rowHadQuotedField || !(row.length === 1 && row[0]!.trim() === "")) {
          emittedRows += 1;
          yield row;
        }
        row = [];
        rowHadQuotedField = false;
        if (ch === "\r" && text[i + 1] === "\n") {
          i += 2;
        } else {
          i += 1;
        }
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

  for await (const chunk of chunks) {
    const gen = processBuffer(carry + chunk, false);
    while (true) {
      const step = gen.next();
      if (step.done) {
        carry = step.value;
        break;
      }
      yield step.value;
    }
  }

  if (carry.length > 0) {
    const gen = processBuffer(carry, true);
    while (true) {
      const step = gen.next();
      if (step.done) {
        break;
      }
      yield step.value;
    }
  }

  if (inQuotes) {
    throw new Error(`Malformed ${formatLabel}: unclosed quoted field`);
  }
  if (field.length > 0 || row.length > 0 || fieldStartedQuoted) {
    row.push(field);
    if (rowHadQuotedField || !(row.length === 1 && row[0]!.trim() === "")) {
      yield row;
    }
  }
}

export async function extractCsvDataUnit(filePath: string, options: ExtractCsvDataUnitOptions = {}): Promise<DataUnit> {
  const fileHash = await sha256File(filePath);
  const maxRowFingerprints =
    options.maxRowFingerprints !== undefined
      ? Math.max(0, Math.floor(options.maxRowFingerprints))
      : ROW_FINGERPRINT_CAP;

  const runExtractionPass = async (forceEncoding?: TabularTextEncoding): Promise<DataUnit> => {
    const prefix = await readTabularPrefixDecoded(
      filePath,
      undefined,
      undefined,
      forceEncoding !== undefined ? { forceEncoding } : undefined,
    );
    if (prefix === null) {
      throw new Error(`Tabular file "${filePath}" contains binary bytes and cannot be decoded as text`);
    }
    const layout = detectTabularLayout(prefix.text, options.sourceFile ?? filePath, options.delimiter, {
      wasTruncated: prefix.wasTruncated,
    });
    const delimiter: TabularDelimiter = layout.delimiter;
    const formatLabel = delimiter === "\t" ? "TSV" : "CSV";

    let headers: string[] | undefined;
    let unitColIndex = -1;
    let trimmedUnitColumn: string | undefined;
    let usedConfirmedSampleIdCol = false;
    let hasMissingUnitIds = false;
    let sortedColumnEntries: Array<{ name: string; index: number }> = [];
    const unitIdSet = new Set<string>();
    const unitIds: string[] = [];
    const rowFingerprintCounts: Record<string, number> = {};
    let distinctFingerprintCount = 0;
    let rowFingerprintsTruncated = false;
    let rowIdx = 0;

    for await (const rec of streamCsvRecords(filePath, delimiter, {
      encoding: prefix.encoding,
      isGzip: prefix.isGzip,
      skipLeadingChars: layout.bodyStartOffset,
    })) {
      if (headers === undefined) {
        headers = normalizeTabularHeaders(layout.hasRRowNames ? ["__row_name", ...rec] : rec);

        const preferredSampleIdCol =
          options.sampleIdColumn !== undefined && options.sampleIdColumn.trim().length > 0
            ? options.sampleIdColumn.trim()
            : undefined;
        if (preferredSampleIdCol !== undefined && headers.includes(preferredSampleIdCol)) {
          trimmedUnitColumn = preferredSampleIdCol;
          unitColIndex = headers.indexOf(preferredSampleIdCol);
          usedConfirmedSampleIdCol = true;
        } else if (options.unitColumn !== undefined) {
          trimmedUnitColumn = options.unitColumn.trim();
          unitColIndex = headers.indexOf(trimmedUnitColumn);
          if (unitColIndex === -1) {
            throw new Error(
              `Requested unitColumn "${trimmedUnitColumn}" not found in ${formatLabel} "${filePath}" (available: ${headers.join(", ")})`,
            );
          }
        }

        // Sort headers by Unicode code-unit order so reordered columns hash identically across locales.
        sortedColumnEntries = headers
          .map((name, index) => ({ name, index }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        continue;
      }

      rowIdx += 1;
      if (rec.length !== headers.length) {
        throw new Error(
          `${formatLabel} file "${filePath}" row ${rowIdx + 1} has ${rec.length} columns; expected ${headers.length}`,
        );
      }
      if (unitColIndex !== -1) {
        const unitValue = rec[unitColIndex]!.trim();
        if (isNumericMissingValueSentinel(unitValue)) {
          if (usedConfirmedSampleIdCol) {
            hasMissingUnitIds = true;
          } else {
            throw new Error(
              `${formatLabel} file "${filePath}" row ${rowIdx + 1} has a blank identifier in unitColumn "${trimmedUnitColumn}"`,
            );
          }
        } else if (!unitIdSet.has(unitValue)) {
          unitIdSet.add(unitValue);
          unitIds.push(unitValue);
        }
      }
      const canonicalPairs: Array<[string, string]> = sortedColumnEntries.map(({ name, index }) => [name, rec[index]!]);
      const rowHash = sha256Text(JSON.stringify(canonicalPairs));
      if (Object.hasOwn(rowFingerprintCounts, rowHash)) {
        rowFingerprintCounts[rowHash] = rowFingerprintCounts[rowHash]! + 1;
      } else if (distinctFingerprintCount < maxRowFingerprints) {
        rowFingerprintCounts[rowHash] = 1;
        distinctFingerprintCount += 1;
      } else {
        rowFingerprintsTruncated = true;
      }
    }

    if (headers === undefined) {
      throw new Error(`${formatLabel} file "${filePath}" is empty`);
    }

    const safeSourceFile =
      options.sourceFile !== undefined && options.sourceFile.trim().length > 0
        ? assertSafeRelativePath(options.sourceFile.trim(), "sourceFile")
        : undefined;

    return {
      ...(options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
      ...(trimmedUnitColumn !== undefined ? { unitColumn: trimmedUnitColumn } : {}),
      ...(trimmedUnitColumn !== undefined && safeSourceFile !== undefined
        ? { unitColumnByInput: { [safeSourceFile]: trimmedUnitColumn } }
        : {}),
      ...(options.studyId !== undefined && options.studyId.trim().length > 0 ? { studyId: options.studyId.trim() } : {}),
      unitIds,
      inputHashes: [fileHash],
      derivedFromHashes: dedupeNonEmptyStrings(options.derivedFromHashes ?? []),
      cohortIds: dedupeNonEmptyStrings(options.cohortIds ?? []),
      rowFingerprintCounts,
      ...(rowFingerprintsTruncated ? { rowFingerprintsTruncated: true } : {}),
      ...(hasMissingUnitIds ? { hasMissingUnitIds: true } : {}),
    };
  };

  try {
    return await runExtractionPass();
  } catch (err) {
    if (err instanceof Utf8StreamDecodeError) {
      return await runExtractionPass("windows-1252");
    }
    throw err;
  }
}

function validateAuthorStamp(stamp: unknown, label: string): void {
  if (!isPlainObject(stamp)) {
    throw new Error(`${label} must be an object`);
  }
  if (typeof stamp.actor !== "string" || !VALID_ACTORS.has(stamp.actor)) {
    throw new Error(`Invalid ${label}.actor: "${String(stamp.actor)}"`);
  }
  if (stamp.agentProgram !== undefined && typeof stamp.agentProgram !== "string") {
    throw new Error(`${label}.agentProgram must be a string`);
  }
  if (stamp.model !== undefined && typeof stamp.model !== "string") {
    throw new Error(`${label}.model must be a string`);
  }
}

function validateDataUnit(unit: unknown, label: string): void {
  if (!isPlainObject(unit)) {
    throw new Error(`${label} must be an object`);
  }
  if (unit.unitKind !== undefined && (typeof unit.unitKind !== "string" || !VALID_UNIT_KINDS.has(unit.unitKind))) {
    throw new Error(`Invalid ${label}.unitKind: "${String(unit.unitKind)}"`);
  }
  if (unit.unitColumn !== undefined && typeof unit.unitColumn !== "string") {
    throw new Error(`${label}.unitColumn must be a string`);
  }
  if (unit.unitColumnByInput !== undefined) {
    if (!isPlainObject(unit.unitColumnByInput)) {
      throw new Error(`${label}.unitColumnByInput must be an object`);
    }
    for (const [src, col] of Object.entries(unit.unitColumnByInput)) {
      assertSafeRelativePath(src, `${label}.unitColumnByInput key`);
      assertNonEmptyString(col, `${label}.unitColumnByInput["${src}"]`);
    }
  }
  if (unit.studyId !== undefined && typeof unit.studyId !== "string") {
    throw new Error(`${label}.studyId must be a string`);
  }
  assertStringArray(unit.unitIds, `${label}.unitIds`);
  if (unit.unitIdHashes !== undefined) {
    const hashes = assertStringArray(unit.unitIdHashes, `${label}.unitIdHashes`);
    for (let i = 0; i < hashes.length; i += 1) {
      if (!SHA256_LOWERCASE_HEX_PATTERN.test(hashes[i]!)) {
        throw new Error(`${label}.unitIdHashes[${i}] must be a 64-character lowercase hex SHA-256 digest`);
      }
    }
  }
  assertStringArray(unit.inputHashes, `${label}.inputHashes`);
  assertStringArray(unit.derivedFromHashes, `${label}.derivedFromHashes`);
  assertStringArray(unit.cohortIds, `${label}.cohortIds`);

  if (!isPlainObject(unit.rowFingerprintCounts)) {
    throw new Error(`${label}.rowFingerprintCounts must be an object`);
  }
  const counts = unit.rowFingerprintCounts;
  if (!validatedFrozenRowFingerprints.has(counts)) {
    for (const hash in counts) {
      if (!Object.hasOwn(counts, hash)) continue;
      const count = counts[hash];
      if (hash.length === 0 || typeof count !== "number" || !Number.isInteger(count) || count <= 0) {
        throw new Error(`${label}.rowFingerprintCounts["${hash}"] must be a positive integer`);
      }
    }
    if (Object.isFrozen(counts)) {
      validatedFrozenRowFingerprints.add(counts);
    }
  }
  if (unit.rowFingerprintsTruncated !== undefined && typeof unit.rowFingerprintsTruncated !== "boolean") {
    throw new Error(`${label}.rowFingerprintsTruncated must be a boolean`);
  }
  if (unit.rowFingerprintsMissing !== undefined && typeof unit.rowFingerprintsMissing !== "boolean") {
    throw new Error(`${label}.rowFingerprintsMissing must be a boolean`);
  }
  if (unit.hasMissingUnitIds !== undefined && typeof unit.hasMissingUnitIds !== "boolean") {
    throw new Error(`${label}.hasMissingUnitIds must be a boolean`);
  }
}

function validateKeyedTable(table: unknown, label: string): void {
  if (!isPlainObject(table)) {
    throw new Error(`${label} must be an object`);
  }
  const keyColumn = assertNonEmptyString(table.keyColumn, `${label}.keyColumn`);
  const columns = assertStringArray(table.columns, `${label}.columns`);
  if (!columns.includes(keyColumn)) {
    throw new Error(`${label}.keyColumn "${keyColumn}" must appear in ${label}.columns`);
  }
  if (!Array.isArray(table.rows)) {
    throw new Error(`${label}.rows must be an array`);
  }
  for (let i = 0; i < table.rows.length; i += 1) {
    const row = table.rows[i];
    if (!isPlainObject(row)) {
      throw new Error(`${label}.rows[${i}] must be an object`);
    }
    for (const [col, cell] of Object.entries(row)) {
      if (cell === null) continue;
      if (typeof cell === "number") {
        if (!Number.isFinite(cell)) {
          throw new Error(`${label}.rows[${i}].${col} must be a finite number`);
        }
      } else if (typeof cell !== "string" && typeof cell !== "boolean") {
        throw new Error(`${label}.rows[${i}].${col} must be a string, finite number, boolean, or null`);
      }
    }
  }
}

export function validateMetricIntervals(raw: unknown, label: string): Record<string, { low: number; high: number }> {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const out: Record<string, { low: number; high: number }> = {};
  for (const [metric, entry] of Object.entries(raw)) {
    if (metric.trim().length === 0) {
      throw new Error(`${label} contains an empty metric key`);
    }
    if (!isPlainObject(entry)) {
      throw new Error(`${label}["${metric}"] must be an object with finite low and high bounds`);
    }
    if (typeof entry.low !== "number" || !Number.isFinite(entry.low)) {
      throw new Error(`${label}["${metric}"].low must be a finite number`);
    }
    if (typeof entry.high !== "number" || !Number.isFinite(entry.high)) {
      throw new Error(`${label}["${metric}"].high must be a finite number`);
    }
    if (entry.low > entry.high) {
      throw new Error(`${label}["${metric}"].low (${entry.low}) must be <= high (${entry.high})`);
    }
    out[metric] = { low: entry.low, high: entry.high };
  }
  return out;
}

export function validateMetricPrediction(
  raw: unknown,
  label: string,
): { metric: string; low: number | null; high: number | null } {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const metric = assertNonEmptyString(raw.metric, `${label}.metric`);
  const rawLow = raw.low === undefined ? null : raw.low;
  const rawHigh = raw.high === undefined ? null : raw.high;
  if (rawLow !== null && (typeof rawLow !== "number" || !Number.isFinite(rawLow))) {
    throw new Error(`${label}.low must be a finite number or null`);
  }
  if (rawHigh !== null && (typeof rawHigh !== "number" || !Number.isFinite(rawHigh))) {
    throw new Error(`${label}.high must be a finite number or null`);
  }
  if (rawLow === null && rawHigh === null) {
    throw new Error(`${label} must specify at least one finite bound (low or high)`);
  }
  if (rawLow !== null && rawHigh !== null && rawLow > rawHigh) {
    throw new Error(`${label}.low (${rawLow}) must be <= high (${rawHigh})`);
  }
  return { metric, low: rawLow, high: rawHigh };
}

/**
 * Normalizes a raw check result payload using the exact canonical field whitelist and lenient
 * optional-field handling (dropping non-object `details`, `null` optional fields, and extra
 * non-schema metadata keys) so check execution and on-disk staleness checks stay 100% consistent.
 */
function canonicalizeJsonNumbers(value: unknown): unknown {
  if (typeof value === "number") {
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonNumbers(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = canonicalizeJsonNumbers(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Deterministic JSON serializer matching Python's `_canonical_json` in `export-runner.ts`
 * (normalizing `-0` -> `0` and whole-number floats as integers without `.0`).
 */
export function canonicalJsonStringify(value: unknown, indent?: number): string {
  const canonical = canonicalizeJsonNumbers(value);
  return indent === undefined ? JSON.stringify(canonical) : `${JSON.stringify(canonical, null, indent)}\n`;
}

export function normalizeCheckResultPayload(raw: unknown): {
  payload: unknown;
  droppedDetailsWarning?: string;
} {
  if (!isPlainObject(raw)) {
    return { payload: raw };
  }
  const normalized: Record<string, unknown> = {};
  if (raw.verdict !== undefined) normalized.verdict = raw.verdict;
  if (raw.summary !== undefined) normalized.summary = raw.summary;
  if (raw.metrics !== undefined) normalized.metrics = canonicalizeJsonNumbers(raw.metrics);

  if (raw.intervals !== undefined && raw.intervals !== null) {
    if (isPlainObject(raw.intervals)) {
      const cleanedIntervals: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw.intervals)) {
        if (isPlainObject(v) && Object.hasOwn(v, "low") && Object.hasOwn(v, "high")) {
          cleanedIntervals[k] = {
            low: canonicalizeJsonNumbers(v.low),
            high: canonicalizeJsonNumbers(v.high),
          };
        } else {
          cleanedIntervals[k] = canonicalizeJsonNumbers(v);
        }
      }
      normalized.intervals = cleanedIntervals;
    } else {
      normalized.intervals = canonicalizeJsonNumbers(raw.intervals);
    }
  }

  if (raw.table !== undefined && raw.table !== null) {
    if (isPlainObject(raw.table)) {
      const cleanedTable: Record<string, unknown> = {};
      if (raw.table.keyColumn !== undefined) cleanedTable.keyColumn = raw.table.keyColumn;
      if (raw.table.columns !== undefined) cleanedTable.columns = raw.table.columns;
      if (raw.table.rows !== undefined) cleanedTable.rows = canonicalizeJsonNumbers(raw.table.rows);
      normalized.table = cleanedTable;
    } else {
      normalized.table = canonicalizeJsonNumbers(raw.table);
    }
  }

  if (raw.figurePath !== undefined && raw.figurePath !== null) {
    normalized.figurePath = raw.figurePath;
  }
  if (raw.needsData !== undefined && raw.needsData !== null) {
    normalized.needsData = raw.needsData;
  }

  let droppedDetailsWarning: string | undefined;
  if (raw.details !== undefined) {
    if (isPlainObject(raw.details)) {
      normalized.details = canonicalizeJsonNumbers(raw.details);
    } else {
      const actualType = Array.isArray(raw.details) ? "array" : raw.details === null ? "null" : typeof raw.details;
      droppedDetailsWarning = `Dropped non-object result.details (${actualType})`;
    }
  }

  return {
    payload: normalized,
    ...(droppedDetailsWarning !== undefined ? { droppedDetailsWarning } : {}),
  };
}

function validateCheckDesign(design: unknown, label: string): void {
  if (!isPlainObject(design)) {
    throw new Error(`${label} must be an object`);
  }
  assertSafeRelativePath(design.input_csv, `${label}.input_csv`);
  assertNonEmptyString(design.value_column, `${label}.value_column`);
  if (!isPlainObject(design.comparison)) {
    throw new Error(`${label}.comparison must be an object`);
  }
  const comp = design.comparison;
  if (comp.kind === "two-group") {
    assertNonEmptyString(comp.condition_column, `${label}.comparison.condition_column`);
    const groupA = assertNonEmptyString(comp.group_a, `${label}.comparison.group_a`);
    const groupB = assertNonEmptyString(comp.group_b, `${label}.comparison.group_b`);
    if (groupA === groupB) {
      throw new Error(`${label}.comparison.group_a and group_b must differ (got "${groupA}")`);
    }
    if (comp.control_label !== undefined) {
      assertNonEmptyString(comp.control_label, `${label}.comparison.control_label`);
    }
  } else if (comp.kind === "threshold") {
    assertNonEmptyString(comp.threshold_column, `${label}.comparison.threshold_column`);
    if (typeof comp.cutoff !== "number" || !Number.isFinite(comp.cutoff)) {
      throw new Error(`${label}.comparison.cutoff must be a finite number`);
    }
    if (comp.cutoff_param !== undefined) {
      assertNonEmptyString(comp.cutoff_param, `${label}.comparison.cutoff_param`);
    }
  } else {
    throw new Error(`Invalid ${label}.comparison.kind: "${String(comp.kind)}"`);
  }
  if (design.unit_column !== undefined) {
    assertNonEmptyString(design.unit_column, `${label}.unit_column`);
  }
  if (design.group_columns !== undefined) {
    const cols = assertStringArray(design.group_columns, `${label}.group_columns`);
    if (cols.length > 3) {
      throw new Error(`${label}.group_columns must contain at most 3 columns (got ${cols.length})`);
    }
    const seenCols = new Set<string>();
    for (let i = 0; i < cols.length; i += 1) {
      const col = assertNonEmptyString(cols[i], `${label}.group_columns[${i}]`);
      if (seenCols.has(col)) {
        throw new Error(`${label}.group_columns contains duplicate column "${col}"`);
      }
      seenCols.add(col);
    }
  }
  if (
    design.estimand !== undefined &&
    (typeof design.estimand !== "string" || !VALID_CHECK_DESIGN_ESTIMANDS.has(design.estimand))
  ) {
    throw new Error(`Invalid ${label}.estimand: "${String(design.estimand)}"`);
  }
  if (
    design.claimAssertion !== undefined &&
    (typeof design.claimAssertion !== "string" || !VALID_CHECK_DESIGN_CLAIM_ASSERTIONS.has(design.claimAssertion))
  ) {
    throw new Error(`Invalid ${label}.claimAssertion: "${String(design.claimAssertion)}"`);
  }
  if (design.visit_column !== undefined) {
    assertNonEmptyString(design.visit_column, `${label}.visit_column`);
  }
  if (design.block_column !== undefined) {
    assertNonEmptyString(design.block_column, `${label}.block_column`);
  }
  if (
    design.low_operator !== undefined &&
    (typeof design.low_operator !== "string" || !VALID_CHECK_DESIGN_LOW_OPERATORS.has(design.low_operator))
  ) {
    throw new Error(`Invalid ${label}.low_operator: "${String(design.low_operator)}"`);
  }
}

function validateCheckResultPayload(result: unknown, label: string): void {
  if (!isPlainObject(result)) {
    throw new Error(`${label} must be an object`);
  }
  if (typeof result.verdict !== "string" || !VALID_RESULT_VERDICTS.has(result.verdict)) {
    throw new Error(`Invalid ${label}.verdict: "${String(result.verdict)}"`);
  }
  if (typeof result.summary !== "string") {
    throw new Error(`${label}.summary must be a string`);
  }
  if (!isPlainObject(result.metrics)) {
    throw new Error(`${label}.metrics must be an object`);
  }
  for (const [key, val] of Object.entries(result.metrics)) {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        throw new Error(`${label}.metrics["${key}"] must be a finite number (got ${String(val)})`);
      }
    } else if (typeof val !== "string" && typeof val !== "boolean") {
      throw new Error(`${label}.metrics["${key}"] must be a finite number, string, or boolean`);
    }
  }
  if (result.intervals !== undefined) {
    validateMetricIntervals(result.intervals, `${label}.intervals`);
  }
  if (result.table !== undefined) {
    validateKeyedTable(result.table, `${label}.table`);
  }
  if (result.figurePath !== undefined) {
    assertSafeRelativePath(result.figurePath, `${label}.figurePath`);
  }
  if (result.needsData !== undefined) {
    assertNonEmptyString(result.needsData, `${label}.needsData`);
  }
  if (result.details !== undefined && !isPlainObject(result.details)) {
    throw new Error(`${label}.details must be an object`);
  }
}

function validatePassageEvidence(passage: unknown, label: string): void {
  if (!isPlainObject(passage)) {
    throw new Error(`${label} must be an object`);
  }
  assertSafeRelativePath(passage.sourceFile, `${label}.sourceFile`);
  assertNonEmptyString(passage.sourceHash, `${label}.sourceHash`);
  if (typeof passage.page !== "number" || !Number.isInteger(passage.page) || passage.page < 1) {
    throw new Error(`${label}.page must be a positive integer`);
  }
  if (typeof passage.quote !== "string") {
    throw new Error(`${label}.quote must be a string`);
  }
  if (passage.figureOrTable !== undefined && typeof passage.figureOrTable !== "string") {
    throw new Error(`${label}.figureOrTable must be a string`);
  }
  if (passage.surroundingContext !== undefined && typeof passage.surroundingContext !== "string") {
    throw new Error(`${label}.surroundingContext must be a string`);
  }
  if (passage.inconclusiveReason !== undefined && typeof passage.inconclusiveReason !== "string") {
    throw new Error(`${label}.inconclusiveReason must be a string`);
  }
  if (passage.cropPath !== undefined) {
    assertSafeRelativePath(passage.cropPath, `${label}.cropPath`);
  }
}

const MAX_CHECK_EXTRA_PACKAGES = 20;
const PIP_PACKAGE_SPEC_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\[[A-Za-z0-9._,-]{1,64}\])?(?:(?:==|!=|>=|<=|>|<|~=)[A-Za-z0-9.*_+-]{1,32}(?:,(?:==|!=|>=|<=|>|<|~=)[A-Za-z0-9.*_+-]{1,32}){0,3})?$/;
const CONDA_PACKAGE_SPEC_PATTERN =
  /^(?:(?:conda-forge|bioconda)::)?[a-z0-9][a-z0-9._-]{0,63}(?:(?:==|=|!=|>=|<=|>|<)[A-Za-z0-9.*_+-]{1,32})?$/;

export function validateCheckEnvironmentSpec(raw: unknown, label: string): CheckEnvironmentSpec {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const normalized: CheckEnvironmentSpec = {};
  if (raw.pipPackages !== undefined) {
    const list = assertStringArray(raw.pipPackages, `${label}.pipPackages`);
    if (list.length > MAX_CHECK_EXTRA_PACKAGES) {
      throw new Error(`${label}.pipPackages exceeds maximum of ${MAX_CHECK_EXTRA_PACKAGES} entries`);
    }
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < list.length; i += 1) {
      const spec = list[i]!.trim();
      if (!PIP_PACKAGE_SPEC_PATTERN.test(spec)) {
        throw new Error(
          `Invalid ${label}.pipPackages[${i}]: "${spec}" must be a clean PyPI package spec (no URLs, paths, or flags)`,
        );
      }
      const key = spec.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        cleaned.push(spec);
      }
    }
    if (cleaned.length > 0) {
      normalized.pipPackages = cleaned;
    }
  }
  if (raw.condaPackages !== undefined) {
    const list = assertStringArray(raw.condaPackages, `${label}.condaPackages`);
    if (list.length > MAX_CHECK_EXTRA_PACKAGES) {
      throw new Error(`${label}.condaPackages exceeds maximum of ${MAX_CHECK_EXTRA_PACKAGES} entries`);
    }
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < list.length; i += 1) {
      const spec = list[i]!.trim();
      if (!CONDA_PACKAGE_SPEC_PATTERN.test(spec)) {
        throw new Error(
          `Invalid ${label}.condaPackages[${i}]: "${spec}" must be a clean conda-forge/bioconda package spec`,
        );
      }
      const key = spec.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        cleaned.push(spec);
      }
    }
    if (cleaned.length > 0) {
      normalized.condaPackages = cleaned;
    }
  }
  if (raw.verifyTolerance !== undefined) {
    if (
      typeof raw.verifyTolerance !== "number" ||
      !Number.isFinite(raw.verifyTolerance) ||
      raw.verifyTolerance <= 0 ||
      raw.verifyTolerance > 0.1
    ) {
      throw new Error(`${label}.verifyTolerance must be a finite number in (0, 0.1]`);
    }
    normalized.verifyTolerance = raw.verifyTolerance;
  }
  return normalized;
}

function validateCheckRunRecord(lastRun: unknown, label: string): void {
  if (!isPlainObject(lastRun)) {
    throw new Error(`${label} must be an object`);
  }
  assertNonEmptyString(lastRun.command, `${label}.command`);
  assertStringArray(lastRun.args, `${label}.args`);
  assertNonEmptyString(lastRun.pythonVersion, `${label}.pythonVersion`);
  assertNonEmptyString(lastRun.scriptHash, `${label}.scriptHash`);
  assertNonEmptyString(lastRun.paramsHash, `${label}.paramsHash`);
  if (typeof lastRun.resultHash !== "string") {
    throw new Error(`${label}.resultHash must be a string`);
  }
  if (lastRun.envLockHash !== undefined) {
    assertNonEmptyString(lastRun.envLockHash, `${label}.envLockHash`);
  }
  if (lastRun.resolvedPackages !== undefined) {
    assertStringArray(lastRun.resolvedPackages, `${label}.resolvedPackages`);
  }
  if (lastRun.resolvedLockHash !== undefined) {
    assertNonEmptyString(lastRun.resolvedLockHash, `${label}.resolvedLockHash`);
  }
  if (lastRun.condaEnvHash !== undefined) {
    assertNonEmptyString(lastRun.condaEnvHash, `${label}.condaEnvHash`);
  }
  if (lastRun.device !== undefined) {
    assertNonEmptyString(lastRun.device, `${label}.device`);
  }
  if (!isPlainObject(lastRun.inputHashes)) {
    throw new Error(`${label}.inputHashes must be an object`);
  }
  for (const [src, hash] of Object.entries(lastRun.inputHashes)) {
    assertSafeRelativePath(src, `${label}.inputHashes key`);
    assertNonEmptyString(hash, `${label}.inputHashes["${src}"]`);
  }
  if (lastRun.inputFileKinds !== undefined) {
    if (!isPlainObject(lastRun.inputFileKinds)) {
      throw new Error(`${label}.inputFileKinds must be an object`);
    }
    for (const [src, kind] of Object.entries(lastRun.inputFileKinds)) {
      assertSafeRelativePath(src, `${label}.inputFileKinds key`);
      if (typeof kind !== "string" || !VALID_INPUT_FILE_KINDS.has(kind)) {
        throw new Error(`Invalid ${label}.inputFileKinds["${src}"]: "${String(kind)}"`);
      }
    }
  }
  if (typeof lastRun.exitCode !== "number" || !Number.isInteger(lastRun.exitCode)) {
    throw new Error(`${label}.exitCode must be an integer`);
  }
  if (typeof lastRun.durationMs !== "number" || !Number.isFinite(lastRun.durationMs) || lastRun.durationMs < 0) {
    throw new Error(`${label}.durationMs must be a finite non-negative number`);
  }
  assertNonEmptyString(lastRun.ranAt, `${label}.ranAt`);
}

function validateEvidenceLinks(links: unknown, label: string): void {
  if (!Array.isArray(links)) {
    throw new Error(`${label} must be an array`);
  }
  const seenCheckIds = new Set<string>();
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (!isPlainObject(link)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const checkId = assertValidId(link.checkId, `${label}[${i}].checkId`);
    if (seenCheckIds.has(checkId)) {
      throw new Error(`${label} contains duplicate checkId "${checkId}"`);
    }
    seenCheckIds.add(checkId);
    if (typeof link.role !== "string" || !VALID_CHECK_ROLES.has(link.role)) {
      throw new Error(`Invalid ${label}[${i}].role: "${String(link.role)}"`);
    }
    if (link.direction !== undefined && (typeof link.direction !== "string" || !VALID_DIRECTIONS.has(link.direction))) {
      throw new Error(`Invalid ${label}[${i}].direction: "${String(link.direction)}"`);
    }
    if (link.predicts !== undefined) {
      validateMetricPrediction(link.predicts, `${label}[${i}].predicts`);
      if (link.direction === "opposite") {
        throw new Error(`${label}[${i}] cannot specify both predicts and direction="opposite"`);
      }
    }
  }
}

export interface ValidateCheckOptions {
  /** True only when reading legacy on-disk check.json files that may contain exitCode === 0 with verdict === "failed". */
  allowLegacyExitZeroFailed?: boolean;
  /** Canonical project directory used to recognize previously loaded legacy exit-0 failed checks across object clones. */
  projectDir?: string;
}

export function validateCheck(check: Check, options?: ValidateCheckOptions): void {
  if (!isPlainObject(check)) {
    throw new Error("check must be an object");
  }
  assertValidId(check.id, "check.id");
  if (typeof check.kind !== "string" || !VALID_CHECK_KINDS.has(check.kind)) {
    throw new Error(`Invalid check.kind for "${check.id}": "${String(check.kind)}"`);
  }
  assertNonEmptyString(check.title, `check("${check.id}").title`);
  if (typeof check.role !== "string" || !VALID_CHECK_ROLES.has(check.role)) {
    throw new Error(`Invalid check.role for "${check.id}": "${String(check.role)}"`);
  }
  if (typeof check.verdict !== "string" || !VALID_CHECK_VERDICTS.has(check.verdict)) {
    throw new Error(`Invalid check.verdict for "${check.id}": "${String(check.verdict)}"`);
  }
  if (typeof check.summary !== "string") {
    throw new Error(`check("${check.id}").summary must be a string`);
  }
  if (check.refutesClaimOnFailure !== undefined && typeof check.refutesClaimOnFailure !== "boolean") {
    throw new Error(`check("${check.id}").refutesClaimOnFailure must be a boolean`);
  }
  validateDataUnit(check.dataUnit, `check("${check.id}").dataUnit`);
  const declaredInputs = assertStringArray(check.declaredInputs, `check("${check.id}").declaredInputs`);
  for (const input of declaredInputs) {
    assertSafeRelativePath(input, `check("${check.id}").declaredInputs entry`);
  }
  if (check.origin !== undefined && (typeof check.origin !== "string" || !VALID_CHECK_ORIGINS.has(check.origin))) {
    throw new Error(`Invalid check("${check.id}").origin: "${String(check.origin)}"`);
  }
  if (
    check.evidenceSourceKind !== undefined &&
    (typeof check.evidenceSourceKind !== "string" || !VALID_EVIDENCE_SOURCE_KINDS.has(check.evidenceSourceKind))
  ) {
    throw new Error(`Invalid check("${check.id}").evidenceSourceKind: "${String(check.evidenceSourceKind)}"`);
  }
  if (check.targetCheckId !== undefined) {
    assertValidId(check.targetCheckId, `check("${check.id}").targetCheckId`);
  }
  if (check.targetCheckRunHash !== undefined) {
    assertNonEmptyString(check.targetCheckRunHash, `check("${check.id}").targetCheckRunHash`);
  }
  if (check.builtInBreakItKind !== undefined) {
    assertNonEmptyString(check.builtInBreakItKind, `check("${check.id}").builtInBreakItKind`);
  }
  if (check.supersedesCheckId !== undefined) {
    const oldId = assertValidId(check.supersedesCheckId, `check("${check.id}").supersedesCheckId`);
    if (oldId === check.id) {
      throw new Error(`check("${check.id}").supersedesCheckId cannot reference itself`);
    }
  }
  if (check.supersedesMeta !== undefined) {
    if (!isPlainObject(check.supersedesMeta)) {
      throw new Error(`check("${check.id}").supersedesMeta must be an object`);
    }
    assertValidId(check.supersedesMeta.claimId, `check("${check.id}").supersedesMeta.claimId`);
    if (check.supersedesMeta.claimIds !== undefined) {
      const claimIds = assertStringArray(check.supersedesMeta.claimIds, `check("${check.id}").supersedesMeta.claimIds`);
      if (claimIds.length === 0) {
        throw new Error(`check("${check.id}").supersedesMeta.claimIds must be non-empty when provided`);
      }
      for (let i = 0; i < claimIds.length; i += 1) {
        assertValidId(claimIds[i], `check("${check.id}").supersedesMeta.claimIds[${i}]`);
      }
    }
    if (check.supersedesMeta.claimRoles !== undefined) {
      if (!isPlainObject(check.supersedesMeta.claimRoles)) {
        throw new Error(`check("${check.id}").supersedesMeta.claimRoles must be an object`);
      }
      for (const [claimIdKey, claimRoleVal] of Object.entries(check.supersedesMeta.claimRoles)) {
        assertValidId(claimIdKey, `check("${check.id}").supersedesMeta.claimRoles key`);
        if (typeof claimRoleVal !== "string" || !VALID_CHECK_ROLES.has(claimRoleVal)) {
          throw new Error(
            `Invalid check("${check.id}").supersedesMeta.claimRoles["${claimIdKey}"]: "${String(claimRoleVal)}"`,
          );
        }
      }
    }
    if (typeof check.supersedesMeta.role !== "string" || !VALID_CHECK_ROLES.has(check.supersedesMeta.role)) {
      throw new Error(
        `Invalid check("${check.id}").supersedesMeta.role: "${String(check.supersedesMeta.role)}"`,
      );
    }
    if (check.supersedesMeta.kind !== undefined) {
      assertNonEmptyString(check.supersedesMeta.kind, `check("${check.id}").supersedesMeta.kind`);
    }
  }
  if (check.sourceRemovedFiles !== undefined) {
    const removed = assertStringArray(check.sourceRemovedFiles, `check("${check.id}").sourceRemovedFiles`);
    for (const file of removed) {
      assertSafeRelativePath(file, `check("${check.id}").sourceRemovedFiles entry`);
    }
  }
  if (check.scriptPath !== undefined) {
    assertSafeRelativePath(check.scriptPath, `check("${check.id}").scriptPath`);
  }
  if (check.paramsPath !== undefined) {
    assertSafeRelativePath(check.paramsPath, `check("${check.id}").paramsPath`);
  }
  if (check.outDir !== undefined) {
    assertSafeRelativePath(check.outDir, `check("${check.id}").outDir`);
  }
  if (check.design !== undefined) {
    if (check.kind !== "data") {
      throw new Error(`check("${check.id}").design is only allowed on data checks`);
    }
    validateCheckDesign(check.design, `check("${check.id}").design`);
    if (!declaredInputs.includes(check.design.input_csv)) {
      throw new Error(
        `check("${check.id}").design.input_csv ("${check.design.input_csv}") must appear in declaredInputs`,
      );
    }
  }
  if (check.environment !== undefined) {
    if (check.kind !== "data") {
      throw new Error(`check("${check.id}").environment is only allowed on data checks`);
    }
    validateCheckEnvironmentSpec(check.environment, `check("${check.id}").environment`);
  }
  if (check.result !== undefined) {
    validateCheckResultPayload(check.result, `check("${check.id}").result`);
  }
  if (check.passage !== undefined) {
    validatePassageEvidence(check.passage, `check("${check.id}").passage`);
  }
  if (check.lastRun !== undefined) {
    validateCheckRunRecord(check.lastRun, `check("${check.id}").lastRun`);
  }
  const isKnownLegacyExitZeroFailed =
    options?.projectDir !== undefined &&
    legacyExitZeroFailedChecks.has(resolveLegacyCheckKeySync(options.projectDir, check.id));
  if (
    check.kind === "data" &&
    check.lastRun?.exitCode === 0 &&
    (check.verdict === "failed" || check.result?.verdict === "failed") &&
    options?.allowLegacyExitZeroFailed !== true &&
    !isKnownLegacyExitZeroFailed
  ) {
    throw new Error(
      `check("${check.id}"): exitCode 0 cannot record verdict "failed" (use non-zero exitCode for failures or "inconclusive"/"contradicts" for valid completed runs)`,
    );
  }
  validateAuthorStamp(check.authoredBy, `check("${check.id}").authoredBy`);
  assertNonEmptyString(check.createdAt, `check("${check.id}").createdAt`);
}

function validatePlannedTests(plannedTests: unknown, label: string): void {
  if (!Array.isArray(plannedTests)) {
    throw new Error(`${label} must be an array`);
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < plannedTests.length; i += 1) {
    const item = plannedTests[i];
    if (!isPlainObject(item)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const id = assertValidId(item.id, `${label}[${i}].id`);
    if (seenIds.has(id)) {
      throw new Error(`${label} contains duplicate planned test ID "${id}"`);
    }
    seenIds.add(id);
    assertNonEmptyString(item.text, `${label}[${i}].text`);
    if (item.role !== undefined && (typeof item.role !== "string" || !VALID_PLANNED_TEST_ROLES.has(item.role))) {
      throw new Error(`Invalid ${label}[${i}].role: "${String(item.role)}"`);
    }
  }
}

function validateQuestionSuggestion(suggestion: unknown, label: string): void {
  if (!isPlainObject(suggestion)) {
    throw new Error(`${label} must be an object`);
  }
  if (suggestion.id !== undefined) {
    assertValidId(suggestion.id, `${label}.id`);
  }
  if (
    suggestion.kind !== undefined &&
    (typeof suggestion.kind !== "string" || !VALID_QUESTION_SUGGESTION_KINDS.has(suggestion.kind))
  ) {
    throw new Error(`Invalid ${label}.kind: "${String(suggestion.kind)}"`);
  }
  assertNonEmptyString(suggestion.text, `${label}.text`);
  assertNonEmptyString(suggestion.rationale, `${label}.rationale`);
  if (suggestion.forQuestionId !== undefined) {
    assertValidId(suggestion.forQuestionId, `${label}.forQuestionId`);
  }
  assertNonEmptyString(suggestion.createdAt, `${label}.createdAt`);
}

function validateProjectQuestions(questions: unknown, label: string): void {
  if (!Array.isArray(questions)) {
    throw new Error(`${label} must be an array`);
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < questions.length; i += 1) {
    const item = questions[i];
    if (!isPlainObject(item)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const id = assertValidId(item.id, `${label}[${i}].id`);
    if (seenIds.has(id)) {
      throw new Error(`Duplicate question ID "${id}" in ${label}`);
    }
    seenIds.add(id);
    assertNonEmptyString(item.text, `${label}[${i}].text`);
    if (item.answerSummary !== undefined && typeof item.answerSummary !== "string") {
      throw new Error(`${label}[${i}].answerSummary must be a string`);
    }
    if (item.answerBasis !== undefined && typeof item.answerBasis !== "string") {
      throw new Error(`${label}[${i}].answerBasis must be a string`);
    }
    if (
      item.answerStaleReason !== undefined &&
      (typeof item.answerStaleReason !== "string" || !VALID_ANSWER_STALE_REASONS.has(item.answerStaleReason))
    ) {
      throw new Error(`Invalid ${label}[${i}].answerStaleReason: "${String(item.answerStaleReason)}"`);
    }
    if (item.previousQuestion !== undefined && typeof item.previousQuestion !== "string") {
      throw new Error(`${label}[${i}].previousQuestion must be a string`);
    }
    assertNonEmptyString(item.createdAt, `${label}[${i}].createdAt`);
    assertNonEmptyString(item.updatedAt, `${label}[${i}].updatedAt`);
  }
}

export function getNormalizedProjectQuestions(project: DraftProject): ProjectQuestion[] {
  if (project.questions !== undefined && project.questions.length > 0) {
    return project.questions.map((q, idx) => {
      if (idx !== 0) return { ...q };
      const mirroredText = project.question.trim().length > 0 ? project.question.trim() : q.text.trim();
      const { answerSummary: _oldAns, previousQuestion: _oldPrev, ...rest } = q;
      return {
        ...rest,
        text: mirroredText,
        ...(project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
        ...(project.previousQuestion !== undefined ? { previousQuestion: project.previousQuestion } : {}),
      };
    });
  }
  const trimmed = project.question.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return [
    {
      id: DEFAULT_QUESTION_ID,
      text: trimmed,
      ...(project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
      ...(project.previousQuestion !== undefined ? { previousQuestion: project.previousQuestion } : {}),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    },
  ];
}

export function getClaimQuestionIds(claim: Claim, primaryQuestionId = DEFAULT_QUESTION_ID): string[] {
  if (claim.questionIds !== undefined && claim.questionIds.length > 0) {
    const cleaned = dedupeNonEmptyStrings(claim.questionIds);
    if (cleaned.length > 0) return cleaned;
  }
  return [primaryQuestionId];
}

export { isQuestionAnswerBasisStale, QUESTION_ANSWER_BASIS_PREFIX };

export function computeQuestionAnswerBasis(evaluated: EvaluatedProject, questionId: string): string {
  return `${QUESTION_ANSWER_BASIS_PREFIX}${sha256Text(buildQuestionAnswerBasisInput(evaluated, questionId)).slice(0, 16)}`;
}

export function syncPrimaryQuestionMirrors(project: DraftProject): DraftProject {
  if (!project.questions || project.questions.length === 0) {
    return project;
  }
  const q1 = project.questions[0]!;
  const { answerSummary: _oldAnswer, previousQuestion: _oldPrev, ...rest } = project;
  return {
    ...rest,
    question: q1.text.trim(),
    ...(q1.answerSummary !== undefined && q1.answerSummary.trim().length > 0
      ? { answerSummary: q1.answerSummary.trim() }
      : {}),
    ...(q1.previousQuestion !== undefined && q1.previousQuestion.trim().length > 0
      ? { previousQuestion: q1.previousQuestion.trim() }
      : {}),
  };
}

export function generateNextQuestionId(project: DraftProject): string {
  const questions = getNormalizedProjectQuestions(project);
  let maxNum = 0;
  for (const q of questions) {
    const match = /^q-(\d+)$/.exec(q.id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > maxNum) maxNum = n;
    }
  }
  return `q-${maxNum + 1}`;
}

export function addProjectQuestionToProject(
  project: DraftProject,
  text: string,
  nowIso?: string,
): { project: DraftProject; question: ProjectQuestion } {
  const trimmed = assertNonEmptyString(text, "question text").trim();
  const now = nowIso ?? new Date().toISOString();
  const existing = getNormalizedProjectQuestions(project);
  const nextId = existing.length === 0 ? DEFAULT_QUESTION_ID : generateNextQuestionId(project);
  const newQuestion: ProjectQuestion = {
    id: nextId,
    text: trimmed,
    createdAt: now,
    updatedAt: now,
  };
  const nextQuestions = [...existing, newQuestion];
  const updated = syncPrimaryQuestionMirrors({
    ...project,
    questions: nextQuestions,
    updatedAt: now,
  });
  validateProject(updated);
  return { project: updated, question: newQuestion };
}

export function editProjectQuestionInProject(
  project: DraftProject,
  questionId: string,
  text: string,
  nowIso?: string,
): { project: DraftProject; question: ProjectQuestion; changed: boolean } {
  const safeQuestionId = assertValidId(questionId, "questionId");
  const trimmed = assertNonEmptyString(text, "question text").trim();
  const now = nowIso ?? new Date().toISOString();
  const existing = getNormalizedProjectQuestions(project);
  const idx = existing.findIndex((q) => q.id === safeQuestionId);
  if (idx === -1) {
    throw new Error(`Question "${safeQuestionId}" not found in project "${project.id}"`);
  }
  const target = existing[idx]!;
  const changed = target.text.trim() !== trimmed;
  const {
    previousQuestion: _clearedPrev,
    answerSummary: oldAnswer,
    answerBasis: oldBasis,
    answerStaleReason: oldStaleReason,
    ...targetBase
  } = target;
  const editedQuestion: ProjectQuestion = {
    ...targetBase,
    text: trimmed,
    ...(!changed && oldAnswer !== undefined ? { answerSummary: oldAnswer } : {}),
    ...(!changed && oldBasis !== undefined ? { answerBasis: oldBasis } : {}),
    ...(!changed && oldStaleReason !== undefined ? { answerStaleReason: oldStaleReason } : {}),
    updatedAt: now,
  };
  const nextQuestions = existing.map((q, i) => (i === idx ? editedQuestion : q));

  const primaryId = nextQuestions[0]?.id ?? DEFAULT_QUESTION_ID;
  const currentSuggestion = project.questionSuggestion;
  const suggestionTargetsEdited =
    currentSuggestion !== undefined &&
    (currentSuggestion.forQuestionId === safeQuestionId ||
      (currentSuggestion.forQuestionId === undefined && safeQuestionId === primaryId));

  const { questionSuggestion: _oldSuggestion, ...projectBase } = project;
  const updated = syncPrimaryQuestionMirrors({
    ...projectBase,
    ...(currentSuggestion !== undefined && !(changed && suggestionTargetsEdited)
      ? { questionSuggestion: currentSuggestion }
      : {}),
    questions: nextQuestions,
    updatedAt: now,
  });
  validateProject(updated);
  return { project: updated, question: editedQuestion, changed };
}

export async function addProjectQuestion(
  projectDir: string,
  text: string,
): Promise<{ project: DraftProject; question: ProjectQuestion }> {
  return withProjectLock(projectDir, async () => {
    const project = await readProject(projectDir);
    const result = addProjectQuestionToProject(project, text);
    await writeProject(projectDir, result.project);
    return result;
  });
}

export async function editProjectQuestion(
  projectDir: string,
  questionId: string,
  text: string,
): Promise<{ project: DraftProject; question: ProjectQuestion; changed: boolean }> {
  return withProjectLock(projectDir, async () => {
    const project = await readProject(projectDir);
    const result = editProjectQuestionInProject(project, questionId, text);
    await writeProject(projectDir, result.project);
    return result;
  });
}

function validateRelatedClaimIds(ids: unknown, selfClaimId: string, label: string): void {
  const list = assertStringArray(ids, label);
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i += 1) {
    const relatedId = assertValidId(list[i], `${label}[${i}]`);
    if (relatedId === selfClaimId) {
      throw new Error(`${label} cannot reference itself ("${selfClaimId}")`);
    }
    if (seen.has(relatedId)) {
      throw new Error(`${label} contains duplicate claim ID "${relatedId}"`);
    }
    seen.add(relatedId);
  }
}

export function validateClaim(claim: Claim): void {
  if (!isPlainObject(claim)) {
    throw new Error("claim must be an object");
  }
  assertValidId(claim.id, "claim.id");
  assertNonEmptyString(claim.text, `claim("${claim.id}").text`);
  validateEvidenceLinks(claim.evidence, `claim("${claim.id}").evidence`);
  if (claim.plannedTests !== undefined) {
    validatePlannedTests(claim.plannedTests, `claim("${claim.id}").plannedTests`);
  }
  if (claim.questionIds !== undefined) {
    const qIds = assertStringArray(claim.questionIds, `claim("${claim.id}").questionIds`);
    for (const qId of qIds) {
      assertValidId(qId, `claim("${claim.id}").questionIds entry`);
    }
  }
  if (claim.competingGroupId !== undefined) {
    assertValidId(claim.competingGroupId, `claim("${claim.id}").competingGroupId`);
  }
  if (claim.refinedFrom !== undefined) {
    const parentId = assertValidId(claim.refinedFrom, `claim("${claim.id}").refinedFrom`);
    if (parentId === claim.id) {
      throw new Error(`claim("${claim.id}").refinedFrom cannot reference itself`);
    }
  }
  if (claim.refinedFromCheckIds !== undefined) {
    const checkIds = assertStringArray(claim.refinedFromCheckIds, `claim("${claim.id}").refinedFromCheckIds`);
    for (const cid of checkIds) {
      assertValidId(cid, `claim("${claim.id}").refinedFromCheckIds entry`);
    }
  }
  if (claim.explainsClaimId !== undefined) {
    const explainedId = assertValidId(claim.explainsClaimId, `claim("${claim.id}").explainsClaimId`);
    if (explainedId === claim.id) {
      throw new Error(`claim("${claim.id}").explainsClaimId cannot reference itself`);
    }
  }
  if (claim.relatedClaimIds !== undefined) {
    validateRelatedClaimIds(claim.relatedClaimIds, claim.id, `claim("${claim.id}").relatedClaimIds`);
  }
  if (claim.mechanismColumn !== undefined) {
    assertNonEmptyString(claim.mechanismColumn, `claim("${claim.id}").mechanismColumn`);
  }
  if (claim.needsData !== undefined) {
    assertNonEmptyString(claim.needsData, `claim("${claim.id}").needsData`);
  }
  if (claim.needsDataClearedCheckIds !== undefined) {
    const clearedIds = assertStringArray(
      claim.needsDataClearedCheckIds,
      `claim("${claim.id}").needsDataClearedCheckIds`,
    );
    for (const cid of clearedIds) {
      assertValidId(cid, `claim("${claim.id}").needsDataClearedCheckIds entry`);
    }
  }
  if (claim.needsDataClearedSnapshots !== undefined) {
    if (!isPlainObject(claim.needsDataClearedSnapshots)) {
      throw new Error(`claim("${claim.id}").needsDataClearedSnapshots must be an object`);
    }
    for (const [cid, token] of Object.entries(claim.needsDataClearedSnapshots)) {
      assertValidId(cid, `claim("${claim.id}").needsDataClearedSnapshots key`);
      if (typeof token !== "string" || token.trim().length === 0) {
        throw new Error(`claim("${claim.id}").needsDataClearedSnapshots["${cid}"] must be a non-empty string`);
      }
    }
  }
  if (claim.mechanismColumn !== undefined && claim.needsData !== undefined) {
    throw new Error(`claim("${claim.id}") cannot specify both mechanismColumn and needsData`);
  }
  if (
    claim.relevanceRole !== undefined &&
    (typeof claim.relevanceRole !== "string" || !VALID_RELEVANCE_ROLES.has(claim.relevanceRole))
  ) {
    throw new Error(`Invalid claim("${claim.id}").relevanceRole: "${String(claim.relevanceRole)}"`);
  }
  if (claim.relevanceNote !== undefined && typeof claim.relevanceNote !== "string") {
    throw new Error(`claim("${claim.id}").relevanceNote must be a string`);
  }
  if (claim.retiredAt !== undefined) {
    assertNonEmptyString(claim.retiredAt, `claim("${claim.id}").retiredAt`);
  }
  if (claim.retiredReason !== undefined) {
    assertNonEmptyString(claim.retiredReason, `claim("${claim.id}").retiredReason`);
  }
  if ((claim.retiredAt !== undefined) !== (claim.retiredReason !== undefined)) {
    throw new Error(`claim("${claim.id}") must specify both retiredAt and retiredReason together`);
  }
  if (
    claim.retiredKind !== undefined &&
    (typeof claim.retiredKind !== "string" || !VALID_CLAIM_RETIRED_KINDS.has(claim.retiredKind))
  ) {
    throw new Error(`Invalid claim("${claim.id}").retiredKind: "${String(claim.retiredKind)}"`);
  }
  if (claim.retiredKind !== undefined && claim.retiredAt === undefined) {
    throw new Error(`claim("${claim.id}").retiredKind requires retiredAt`);
  }
  if (claim.reviewState !== undefined && claim.reviewState !== "unreviewed") {
    throw new Error(`Invalid claim("${claim.id}").reviewState: "${String(claim.reviewState)}"`);
  }
  if (claim.textEditedAfterEvidenceAt !== undefined) {
    assertNonEmptyString(claim.textEditedAfterEvidenceAt, `claim("${claim.id}").textEditedAfterEvidenceAt`);
  }
  if (claim.wordingConfirmedBasis !== undefined) {
    assertNonEmptyString(claim.wordingConfirmedBasis, `claim("${claim.id}").wordingConfirmedBasis`);
  }
  validateAuthorStamp(claim.authoredBy, `claim("${claim.id}").authoredBy`);
  assertNonEmptyString(claim.createdAt, `claim("${claim.id}").createdAt`);
  assertNonEmptyString(claim.updatedAt, `claim("${claim.id}").updatedAt`);
}

function validateTrackedChange(change: TrackedChange, label: string): void {
  if (!isPlainObject(change)) {
    throw new Error(`${label} must be an object`);
  }
  assertValidId(change.id, `${label}.id`);
  if (typeof change.kind !== "string" || !VALID_CHANGE_KINDS.has(change.kind)) {
    throw new Error(`Invalid ${label}.kind: "${String(change.kind)}"`);
  }
  assertValidId(change.claimId, `${label}.claimId`);
  if (change.proposedText !== undefined && typeof change.proposedText !== "string") {
    throw new Error(`${label}.proposedText must be a string`);
  }
  if (change.proposedEvidence !== undefined) {
    validateEvidenceLinks(change.proposedEvidence, `${label}.proposedEvidence`);
  }
  if (change.proposedCompetingGroupId !== undefined) {
    assertValidId(change.proposedCompetingGroupId, `${label}.proposedCompetingGroupId`);
  }
  if (change.proposedRefinedFrom !== undefined) {
    const parentId = assertValidId(change.proposedRefinedFrom, `${label}.proposedRefinedFrom`);
    if (parentId === change.claimId) {
      throw new Error(`${label}.proposedRefinedFrom cannot equal claimId "${change.claimId}"`);
    }
  }
  if (change.proposedExplainsClaimId !== undefined) {
    const explainedId = assertValidId(change.proposedExplainsClaimId, `${label}.proposedExplainsClaimId`);
    if (explainedId === change.claimId) {
      throw new Error(`${label}.proposedExplainsClaimId cannot equal claimId "${change.claimId}"`);
    }
  }
  if (change.proposedRelatedClaimIds !== undefined) {
    validateRelatedClaimIds(
      change.proposedRelatedClaimIds,
      change.claimId,
      `${label}.proposedRelatedClaimIds`,
    );
  }
  if (change.proposedMechanismColumn !== undefined) {
    assertNonEmptyString(change.proposedMechanismColumn, `${label}.proposedMechanismColumn`);
  }
  if (change.proposedNeedsData !== undefined) {
    if (change.kind === "reword-claim" && change.proposedNeedsData === "") {
      // Explicit empty string clears claim.needsData when accepted.
    } else {
      assertNonEmptyString(change.proposedNeedsData, `${label}.proposedNeedsData`);
    }
  }
  if (
    change.proposedMechanismColumn !== undefined &&
    change.proposedNeedsData !== undefined &&
    change.proposedNeedsData !== ""
  ) {
    throw new Error(`${label} cannot specify both proposedMechanismColumn and proposedNeedsData`);
  }
  if (
    change.proposedRelevanceRole !== undefined &&
    (typeof change.proposedRelevanceRole !== "string" || !VALID_RELEVANCE_ROLES.has(change.proposedRelevanceRole))
  ) {
    throw new Error(`Invalid ${label}.proposedRelevanceRole: "${String(change.proposedRelevanceRole)}"`);
  }
  if (change.proposedRelevanceNote !== undefined && typeof change.proposedRelevanceNote !== "string") {
    throw new Error(`${label}.proposedRelevanceNote must be a string`);
  }
  if (change.targetCheckId !== undefined) {
    assertValidId(change.targetCheckId, `${label}.targetCheckId`);
  }
  if (change.proposedRole !== undefined && (typeof change.proposedRole !== "string" || !VALID_CHECK_ROLES.has(change.proposedRole))) {
    throw new Error(`Invalid ${label}.proposedRole: "${String(change.proposedRole)}"`);
  }

  const forbid = (fields: ReadonlyArray<keyof TrackedChange>): void => {
    for (const field of fields) {
      if (change[field] !== undefined) {
        throw new Error(`${label} (${change.kind}) must not specify ${field}`);
      }
    }
  };
  switch (change.kind) {
    case "add-claim":
      forbid(["targetCheckId", "proposedRole"]);
      assertNonEmptyString(change.proposedText, `${label}.proposedText`);
      break;
    case "reword-claim":
      forbid(["proposedEvidence", "proposedRefinedFrom", "targetCheckId", "proposedRole"]);
      assertNonEmptyString(change.proposedText, `${label}.proposedText`);
      break;
    case "retire-claim":
      forbid([
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRefinedFrom",
        "proposedExplainsClaimId",
        "proposedRelatedClaimIds",
        "proposedMechanismColumn",
        "proposedNeedsData",
        "proposedRelevanceRole",
        "proposedRelevanceNote",
        "targetCheckId",
        "proposedRole",
      ]);
      break;
    case "remove-evidence":
      forbid([
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRefinedFrom",
        "proposedExplainsClaimId",
        "proposedRelatedClaimIds",
        "proposedMechanismColumn",
        "proposedNeedsData",
        "proposedRelevanceRole",
        "proposedRelevanceNote",
        "proposedRole",
      ]);
      assertValidId(change.targetCheckId, `${label}.targetCheckId`);
      break;
    case "reclassify-evidence":
      forbid([
        "proposedText",
        "proposedEvidence",
        "proposedCompetingGroupId",
        "proposedRefinedFrom",
        "proposedExplainsClaimId",
        "proposedRelatedClaimIds",
        "proposedMechanismColumn",
        "proposedNeedsData",
        "proposedRelevanceRole",
        "proposedRelevanceNote",
      ]);
      assertValidId(change.targetCheckId, `${label}.targetCheckId`);
      if (change.proposedRole === undefined) {
        throw new Error(`${label}.proposedRole is required for reclassify-evidence`);
      }
      break;
  }

  assertNonEmptyString(change.reason, `${label}.reason`);
  if (typeof change.status !== "string" || !VALID_CHANGE_STATUSES.has(change.status)) {
    throw new Error(`Invalid ${label}.status: "${String(change.status)}"`);
  }
  validateAuthorStamp(change.authoredBy, `${label}.authoredBy`);
  assertNonEmptyString(change.createdAt, `${label}.createdAt`);
  if (change.resolvedAt !== undefined) {
    assertNonEmptyString(change.resolvedAt, `${label}.resolvedAt`);
  }
  if (change.resolutionNote !== undefined) {
    assertNonEmptyString(change.resolutionNote, `${label}.resolutionNote`);
    if (change.status === "pending") {
      throw new Error(`${label}.resolutionNote is not allowed on pending changes`);
    }
  }
  if (change.resolvedBy !== undefined) {
    if (typeof change.resolvedBy !== "string" || !VALID_RESOLVED_BY.has(change.resolvedBy)) {
      throw new Error(`Invalid ${label}.resolvedBy: "${String(change.resolvedBy)}"`);
    }
    if (change.status === "pending") {
      throw new Error(`${label}.resolvedBy is not allowed on pending changes`);
    }
  }
}

function validateGuidanceItems(guidance: unknown, label: string): void {
  if (!Array.isArray(guidance)) {
    throw new Error(`${label} must be an array`);
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < guidance.length; i += 1) {
    const item = guidance[i];
    if (!isPlainObject(item)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const id = assertValidId(item.id, `${label}[${i}].id`);
    if (seenIds.has(id)) {
      throw new Error(`Duplicate guidance ID "${id}" in ${label}`);
    }
    seenIds.add(id);
    assertNonEmptyString(item.text, `${label}[${i}].text`);
    if (item.claimId !== undefined) {
      assertValidId(item.claimId, `${label}[${i}].claimId`);
    }
    assertNonEmptyString(item.createdAt, `${label}[${i}].createdAt`);
  }
}

function validateFetchedSources(fetchedSources: unknown, label: string): void {
  if (!Array.isArray(fetchedSources)) {
    throw new Error(`${label} must be an array`);
  }
  const seenPaths = new Set<string>();
  for (let i = 0; i < fetchedSources.length; i += 1) {
    const item = fetchedSources[i];
    if (!isPlainObject(item)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const relPath = assertSafeRelativePath(item.relPath, `${label}[${i}].relPath`);
    if (seenPaths.has(relPath)) {
      throw new Error(`Duplicate relPath "${relPath}" in ${label}`);
    }
    seenPaths.add(relPath);
    assertNonEmptyString(item.title, `${label}[${i}].title`);
    assertNonEmptyString(item.requestedUrl, `${label}[${i}].requestedUrl`);
    assertNonEmptyString(item.finalUrl, `${label}[${i}].finalUrl`);
    assertNonEmptyString(item.host, `${label}[${i}].host`);
    assertNonEmptyString(item.retrievedAt, `${label}[${i}].retrievedAt`);
    assertNonEmptyString(item.sha256, `${label}[${i}].sha256`);
    if (typeof item.sizeBytes !== "number" || !Number.isInteger(item.sizeBytes) || item.sizeBytes < 0) {
      throw new Error(`${label}[${i}].sizeBytes must be a non-negative integer`);
    }
    if (typeof item.kind !== "string" || !VALID_FETCHED_SOURCE_KINDS.has(item.kind)) {
      throw new Error(`Invalid ${label}[${i}].kind: "${String(item.kind)}"`);
    }
    if (item.doi !== undefined) {
      assertNonEmptyString(item.doi, `${label}[${i}].doi`);
    }
    if (item.forClaimId !== undefined) {
      assertValidId(item.forClaimId, `${label}[${i}].forClaimId`);
    }
    assertNonEmptyString(item.reason, `${label}[${i}].reason`);
    if (item.extractedAccessions !== undefined) {
      assertStringArray(item.extractedAccessions, `${label}[${i}].extractedAccessions`);
    }
    if (item.agentProgram !== undefined && typeof item.agentProgram !== "string") {
      throw new Error(`${label}[${i}].agentProgram must be a string`);
    }
    if (item.model !== undefined && typeof item.model !== "string") {
      throw new Error(`${label}[${i}].model must be a string`);
    }
  }
}

function validateDirectionBrief(brief: unknown, label: string): void {
  if (!isPlainObject(brief)) {
    throw new Error(`${label} must be an object`);
  }
  if (typeof brief.status !== "string" || !VALID_DIRECTION_STATUSES.has(brief.status)) {
    throw new Error(`Invalid ${label}.status: "${String(brief.status)}"`);
  }
  if (!Array.isArray(brief.questions)) {
    throw new Error(`${label}.questions must be an array`);
  }
  const seenQuestionIds = new Set<string>();
  for (let i = 0; i < brief.questions.length; i += 1) {
    const q = brief.questions[i];
    if (!isPlainObject(q)) {
      throw new Error(`${label}.questions[${i}] must be an object`);
    }
    const qId = assertNonEmptyString(q.id, `${label}.questions[${i}].id`).trim();
    if (seenQuestionIds.has(qId)) {
      throw new Error(`Duplicate direction question ID "${qId}" in ${label}.questions`);
    }
    seenQuestionIds.add(qId);
    assertNonEmptyString(q.prompt, `${label}.questions[${i}].prompt`);
    if (typeof q.effect !== "string" || !VALID_DIRECTION_EFFECTS.has(q.effect)) {
      throw new Error(`Invalid ${label}.questions[${i}].effect: "${String(q.effect)}"`);
    }
    const groundedIn = assertStringArray(q.groundedIn, `${label}.questions[${i}].groundedIn`);
    if (groundedIn.length === 0) {
      throw new Error(`${label}.questions[${i}].groundedIn must be non-empty`);
    }
    for (let g = 0; g < groundedIn.length; g += 1) {
      assertNonEmptyString(groundedIn[g], `${label}.questions[${i}].groundedIn[${g}]`);
    }
    if (!Array.isArray(q.options) || q.options.length === 0) {
      throw new Error(`${label}.questions[${i}].options must be a non-empty array`);
    }
    const seenOptionIds = new Set<string>();
    for (let o = 0; o < q.options.length; o += 1) {
      const opt = q.options[o];
      if (!isPlainObject(opt)) {
        throw new Error(`${label}.questions[${i}].options[${o}] must be an object`);
      }
      const optId = assertNonEmptyString(opt.id, `${label}.questions[${i}].options[${o}].id`).trim();
      if (seenOptionIds.has(optId)) {
        throw new Error(`Duplicate option ID "${optId}" in ${label}.questions[${i}].options`);
      }
      seenOptionIds.add(optId);
      assertNonEmptyString(opt.label, `${label}.questions[${i}].options[${o}].label`);
      if (opt.recommended !== undefined && typeof opt.recommended !== "boolean") {
        throw new Error(`${label}.questions[${i}].options[${o}].recommended must be a boolean`);
      }
    }
  }
  if (brief.answers !== undefined) {
    if (!isPlainObject(brief.answers)) {
      throw new Error(`${label}.answers must be an object`);
    }
    for (const [qId, ans] of Object.entries(brief.answers)) {
      if (!isPlainObject(ans)) {
        throw new Error(`${label}.answers["${qId}"] must be an object`);
      }
      if (ans.optionId !== undefined && typeof ans.optionId !== "string") {
        throw new Error(`${label}.answers["${qId}"].optionId must be a string`);
      }
      if (ans.otherText !== undefined && typeof ans.otherText !== "string") {
        throw new Error(`${label}.answers["${qId}"].otherText must be a string`);
      }
    }
  }
  if (
    brief.resolvedBy !== undefined &&
    (typeof brief.resolvedBy !== "string" || !VALID_DIRECTION_RESOLVED_BY.has(brief.resolvedBy))
  ) {
    throw new Error(`Invalid ${label}.resolvedBy: "${String(brief.resolvedBy)}"`);
  }
  assertNonEmptyString(brief.createdAt, `${label}.createdAt`);
  if (brief.resolvedAt !== undefined) {
    assertNonEmptyString(brief.resolvedAt, `${label}.resolvedAt`);
  }
}

export function validateSourceSamplingRecord(record: unknown, label: string): SourceSamplingRecord {
  if (!isPlainObject(record)) {
    throw new Error(`${label} must be an object`);
  }
  const sourceFile = assertSafeRelativePath(record.sourceFile, `${label}.sourceFile`);
  const sourceHash = assertNonEmptyString(record.sourceHash, `${label}.sourceHash`).trim();
  const sampledPopulation = assertNonEmptyString(record.sampledPopulation, `${label}.sampledPopulation`).trim();
  const sampleIdSystem = assertNonEmptyString(record.sampleIdSystem, `${label}.sampleIdSystem`).trim();
  const sampleIdColumn =
    record.sampleIdColumn !== undefined
      ? assertNonEmptyString(record.sampleIdColumn, `${label}.sampleIdColumn`).trim()
      : undefined;
  const cohortId = assertNonEmptyString(record.cohortId, `${label}.cohortId`).trim();
  if (record.confirmedBy !== "scientist") {
    throw new Error(`${label}.confirmedBy must be "scientist" (got "${String(record.confirmedBy)}")`);
  }
  const confirmedAt = assertNonEmptyString(record.confirmedAt, `${label}.confirmedAt`).trim();
  return {
    sourceFile,
    sourceHash,
    sampledPopulation,
    sampleIdSystem,
    ...(sampleIdColumn !== undefined ? { sampleIdColumn } : {}),
    cohortId,
    confirmedBy: "scientist",
    confirmedAt,
  };
}

function validateSourceSamplingRecords(records: unknown, label: string): void {
  if (!isPlainObject(records)) {
    throw new Error(`${label} must be an object`);
  }
  for (const [key, rec] of Object.entries(records)) {
    assertSafeRelativePath(key, `${label} key`);
    const validated = validateSourceSamplingRecord(rec, `${label}["${key}"]`);
    if (validated.sourceFile !== key) {
      throw new Error(`${label}["${key}"].sourceFile ("${validated.sourceFile}") must match map key "${key}"`);
    }
  }
}

export function validateProject(project: DraftProject, options?: ValidateCheckOptions): void {
  if (!isPlainObject(project)) {
    throw new Error("project must be an object");
  }
  if (project.schemaVersion !== V2_SCHEMA_VERSION) {
    throw new Error(`Unsupported schemaVersion: ${String(project.schemaVersion)} (expected ${V2_SCHEMA_VERSION})`);
  }
  assertValidId(project.id, "project.id");
  assertNonEmptyString(project.title, "project.title");
  if (typeof project.question !== "string") {
    throw new Error("project.question must be a string");
  }
  if (project.questions !== undefined) {
    validateProjectQuestions(project.questions, "project.questions");
  }
  if (project.previousQuestion !== undefined && typeof project.previousQuestion !== "string") {
    throw new Error("project.previousQuestion must be a string");
  }
  if (project.questionSuggestion !== undefined) {
    validateQuestionSuggestion(project.questionSuggestion, "project.questionSuggestion");
  }
  if (project.dismissedQuestionSuggestions !== undefined) {
    const dismissed = assertStringArray(
      project.dismissedQuestionSuggestions,
      "project.dismissedQuestionSuggestions",
    );
    for (let i = 0; i < dismissed.length; i += 1) {
      assertNonEmptyString(dismissed[i], `project.dismissedQuestionSuggestions[${i}]`);
    }
  }
  if (typeof project.scopeNotes !== "string") {
    throw new Error("project.scopeNotes must be a string");
  }
  if (typeof project.requireBreakItForReplication !== "boolean") {
    throw new Error("project.requireBreakItForReplication must be a boolean");
  }
  if (project.overviewSummary !== undefined && typeof project.overviewSummary !== "string") {
    throw new Error("project.overviewSummary must be a string");
  }
  if (project.suggestedQuestions !== undefined) {
    const questions = assertStringArray(project.suggestedQuestions, "project.suggestedQuestions");
    for (let i = 0; i < questions.length; i += 1) {
      assertNonEmptyString(questions[i], `project.suggestedQuestions[${i}]`);
    }
  }
  if (project.directionBrief !== undefined) {
    validateDirectionBrief(project.directionBrief, "project.directionBrief");
  }
  if (project.answerSummary !== undefined && typeof project.answerSummary !== "string") {
    throw new Error("project.answerSummary must be a string");
  }
  if (project.fetchedSources !== undefined) {
    validateFetchedSources(project.fetchedSources, "project.fetchedSources");
  }
  if (project.sourceSamplingRecords !== undefined) {
    validateSourceSamplingRecords(project.sourceSamplingRecords, "project.sourceSamplingRecords");
  }
  if (project.ancestryChecks !== undefined) {
    if (!isPlainObject(project.ancestryChecks)) {
      throw new Error("project.ancestryChecks must be an object");
    }
    for (const [key, check] of Object.entries(project.ancestryChecks)) {
      validateCheck(check, options);
      if (key !== check.id) {
        throw new Error(`Ancestry check map key "${key}" does not match check.id "${check.id}"`);
      }
    }
  }
  assertNonEmptyString(project.createdAt, "project.createdAt");
  assertNonEmptyString(project.updatedAt, "project.updatedAt");

  if (!Array.isArray(project.claims)) {
    throw new Error("project.claims must be an array");
  }
  const seenClaimIds = new Set<string>();
  const claimsById = new Map<string, Claim>();
  for (const claim of project.claims) {
    validateClaim(claim);
    if (seenClaimIds.has(claim.id)) {
      throw new Error(`Duplicate claim ID "${claim.id}" in project.claims`);
    }
    seenClaimIds.add(claim.id);
    claimsById.set(claim.id, claim);
  }
  for (const claim of project.claims) {
    if (claim.explainsClaimId !== undefined) {
      if (!claimsById.has(claim.explainsClaimId)) {
        throw new Error(`claim("${claim.id}").explainsClaimId references non-existent claim "${claim.explainsClaimId}"`);
      }
      const visited = new Set<string>([claim.id]);
      let cursor: string | undefined = claim.explainsClaimId;
      while (cursor !== undefined) {
        if (visited.has(cursor)) {
          throw new Error(`claim("${claim.id}").explainsClaimId forms a cycle through "${cursor}"`);
        }
        visited.add(cursor);
        cursor = claimsById.get(cursor)?.explainsClaimId;
      }
    }
  }

  if (!isPlainObject(project.checks)) {
    throw new Error("project.checks must be an object");
  }
  const seenCheckIds = new Set<string>();
  const effectiveCheckOptions: ValidateCheckOptions | undefined =
    options?.projectDir !== undefined
      ? options
      : (() => {
          const inferredRoot = projectRootByChecksMap.get(project.checks);
          return inferredRoot !== undefined ? { ...options, projectDir: inferredRoot } : options;
        })();
  for (const [key, check] of Object.entries(project.checks)) {
    validateCheck(check, effectiveCheckOptions);
    if (key !== check.id) {
      throw new Error(`Check map key "${key}" does not match check.id "${check.id}"`);
    }
    if (seenCheckIds.has(check.id)) {
      throw new Error(`Duplicate check ID "${check.id}" in project.checks`);
    }
    seenCheckIds.add(check.id);
  }

  if (!Array.isArray(project.trackedChanges)) {
    throw new Error("project.trackedChanges must be an array");
  }
  const seenChangeIds = new Set<string>();
  for (const change of project.trackedChanges) {
    validateTrackedChange(change, `trackedChanges("${String(change?.id)}")`);
    if (seenChangeIds.has(change.id)) {
      throw new Error(`Duplicate tracked change ID "${change.id}"`);
    }
    seenChangeIds.add(change.id);
  }

  if (project.guidance !== undefined) {
    validateGuidanceItems(project.guidance, "project.guidance");
    for (let i = 0; i < project.guidance.length; i += 1) {
      const item = project.guidance[i]!;
      if (item.claimId !== undefined && !claimsById.has(item.claimId)) {
        throw new Error(`project.guidance[${i}].claimId references non-existent claim "${item.claimId}"`);
      }
    }
  }
}

async function writeBufferAtomic(filePath: string, content: Buffer): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content);
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await writeBufferAtomic(filePath, Buffer.from(content, "utf8"));
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeTextAtomicIfChanged(filePath: string, content: string): Promise<boolean> {
  try {
    const existing = await readFile(filePath, "utf8");
    if (existing === content) {
      return false;
    }
  } catch (err) {
    if (!isErrnoWithCode(err, "ENOENT")) throw err;
  }
  await writeTextAtomic(filePath, content);
  return true;
}

interface CorruptFingerprintSideFileEntry {
  originalTruncated: boolean;
  originalMissing: boolean;
  mtimeNs?: bigint;
  size?: bigint;
}

const corruptCheckPlaceholders = new WeakSet<Check>();
const corruptFingerprintSideFiles = new Map<string, CorruptFingerprintSideFileEntry>();
const corruptFingerprintSideFileCheckRefs = new WeakSet<Check>();
const missingFingerprintSideFiles = new Set<string>();
const emptyFingerprintSideFiles = new Set<string>();
const legacyExitZeroFailedChecks = new Set<string>();
const projectRootByChecksMap = new WeakMap<Record<string, Check>, string>();

function resolveLegacyCheckKeySync(projectDir: string, checkId: string): string {
  try {
    return `${realpathSync(projectDir)}::${checkId}`;
  } catch {
    return `${path.resolve(projectDir)}::${checkId}`;
  }
}

async function fingerprintSideFileKey(projectDir: string, checkId: string): Promise<string> {
  try {
    return `${await realpath(projectDir)}::${checkId}`;
  } catch {
    return `${path.resolve(projectDir)}::${checkId}`;
  }
}

function checkHasTabularDeclaredInput(check: Check): boolean {
  if (check.kind !== "data") return false;
  const recordedKinds = check.lastRun?.inputFileKinds;
  return check.declaredInputs.some((input) => {
    const kind: InputFileKind =
      recordedKinds !== undefined && Object.hasOwn(recordedKinds, input)
        ? recordedKinds[input]!
        : classifyInputFileKindByExtension(input);
    return kind === "tabular";
  });
}

/** Returns true when `check` is an in-memory placeholder synthesized for a corrupt on-disk `check.json`. */
export function isCorruptCheckPlaceholder(check: Check | undefined): boolean {
  return check !== undefined && corruptCheckPlaceholders.has(check);
}

/** Returns true when `check` loaded cleanly from `check.json` but its `row-fingerprints.json` sidecar was corrupt. */
export function isCorruptFingerprintSideFile(check: Check | undefined, projectDir?: string): boolean {
  if (check === undefined) return false;
  if (corruptFingerprintSideFileCheckRefs.has(check)) return true;
  if (projectDir !== undefined) {
    try {
      const key = `${realpathSync(projectDir)}::${check.id}`;
      return corruptFingerprintSideFiles.has(key);
    } catch {
      return corruptFingerprintSideFiles.has(`${path.resolve(projectDir)}::${check.id}`);
    }
  }
  return false;
}

const FATAL_TABULAR_IO_OR_ZLIB_CODES: ReadonlySet<string> = new Set([
  "Z_DATA_ERROR",
  "Z_BUF_ERROR",
  "Z_MEM_ERROR",
  "Z_STREAM_ERROR",
  "ERR_BUFFER_TOO_LARGE",
  "ENOENT",
  "EACCES",
  "EPERM",
  "EISDIR",
  "EIO",
]);

function isFatalTabularIoOrDecompressionError(err: unknown): boolean {
  if (err instanceof GzipDecompressionLimitError) {
    return true;
  }
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && FATAL_TABULAR_IO_OR_ZLIB_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts a merged `DataUnit` across one or more declared input files (tabular + non-tabular).
 *
 * Invariants:
 * - Always hashes every declared input file so `inputHashes` is complete even when a table cannot be parsed.
 * - If any tabular file fails strict CSV parsing (e.g., blank index header or ragged row), preserves its hash,
 *   sets `rowFingerprintsTruncated: true` (keeping independence `unknown`), and omits `unitIds`.
 * - Only preserves `unitIds` / `unitColumn` / `unitKind` when ALL declared files are tabular and EVERY one
 *   supplies complete identifiers for `unitColumn`; mixed tabular + non-tabular checks omit `unitIds` and set
 *   `rowFingerprintsTruncated: true` while still collecting tabular `rowFingerprintCounts` for overlap detection.
 */
export async function extractMultiFileTabularDataUnit(
  files: ReadonlyArray<{ relPath: string; absPath: string; isTabular: boolean; fileKind?: InputFileKind }>,
  options: {
    unitColumn?: string;
    sampleIdColumnByInput?: Readonly<Record<string, string>>;
    unitKind?: DataUnitKind;
    studyId?: string;
    cohortIds: readonly string[];
    derivedFromHashes: readonly string[];
  },
): Promise<DataUnit> {
  const tabularFiles = files.filter((f) => f.isTabular);
  if (files.length === 1 && tabularFiles.length === 1) {
    const single = tabularFiles[0]!;
    const preferredSampleCol =
      options.sampleIdColumnByInput !== undefined && Object.hasOwn(options.sampleIdColumnByInput, single.relPath)
        ? options.sampleIdColumnByInput[single.relPath]
        : undefined;
    try {
      return await extractCsvDataUnit(single.absPath, {
        ...(options.unitColumn !== undefined ? { unitColumn: options.unitColumn } : {}),
        ...(preferredSampleCol !== undefined ? { sampleIdColumn: preferredSampleCol } : {}),
        sourceFile: single.relPath,
        ...(options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
        ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
        cohortIds: [...options.cohortIds],
        derivedFromHashes: [...options.derivedFromHashes],
      });
    } catch (err) {
      if (
        (options.unitColumn !== undefined || preferredSampleCol !== undefined) &&
        err instanceof Error &&
        (err.message.includes("blank identifier") || err.message.includes("not found"))
      ) {
        return await extractCsvDataUnit(single.absPath, {
          ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
          cohortIds: [...options.cohortIds],
          derivedFromHashes: [...options.derivedFromHashes],
        });
      }
      throw err;
    }
  }

  const hasNonTabularBinaryData = files.some(
    (f) =>
      !f.isTabular &&
      (f.fileKind === "binary-data" ||
        (f.fileKind === undefined && classifyInputFileKindByExtension(f.relPath) === "binary-data")),
  );
  const inputHashes: string[] = [];
  const unitIdSet = new Set<string>();
  const unitIds: string[] = [];
  const unitColumnByInput: Record<string, string> = {};
  const rowFingerprintCounts: Record<string, number> = {};
  let distinctFingerprintCount = 0;
  let rowFingerprintsTruncated = false;
  let hasMissingUnitIds = false;
  const allTabularConfirmedByInput =
    tabularFiles.length > 0 &&
    tabularFiles.every(
      (f) =>
        options.sampleIdColumnByInput !== undefined &&
        Object.hasOwn(options.sampleIdColumnByInput, f.relPath) &&
        options.sampleIdColumnByInput[f.relPath]!.trim().length > 0,
    );
  // Ignore non-data non-tabular files (e.g. protocol PDF, notes) when extracting tabular IDs;
  // only opaque binary-data inputs prevent claiming full unit-ID coverage across measured files.
  let allTablesHaveCompleteUnitIds =
    tabularFiles.length > 0 &&
    ((allTabularConfirmedByInput && !hasNonTabularBinaryData) ||
      (options.unitColumn !== undefined && !hasNonTabularBinaryData));
  let anyTableEmptyUnitIds = false;

  for (const file of files) {
    if (!file.isTabular) {
      inputHashes.push(await sha256File(file.absPath));
      continue;
    }

    if (
      rowFingerprintsTruncated &&
      distinctFingerprintCount >= ROW_FINGERPRINT_CAP &&
      !allTablesHaveCompleteUnitIds
    ) {
      inputHashes.push(await sha256File(file.absPath));
      continue;
    }

    const preferredSampleCol =
      options.sampleIdColumnByInput !== undefined && Object.hasOwn(options.sampleIdColumnByInput, file.relPath)
        ? options.sampleIdColumnByInput[file.relPath]
        : undefined;
    let extracted: DataUnit | undefined;
    try {
      extracted = await extractCsvDataUnit(file.absPath, {
        ...(allTablesHaveCompleteUnitIds && options.unitColumn !== undefined
          ? { unitColumn: options.unitColumn }
          : {}),
        ...(allTablesHaveCompleteUnitIds && preferredSampleCol !== undefined
          ? { sampleIdColumn: preferredSampleCol }
          : {}),
        sourceFile: file.relPath,
        ...(allTablesHaveCompleteUnitIds && options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
        ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
        cohortIds: [...options.cohortIds],
        derivedFromHashes: [...options.derivedFromHashes],
      });
    } catch (err) {
      if (isFatalTabularIoOrDecompressionError(err)) {
        throw err;
      }
      if (
        allTablesHaveCompleteUnitIds &&
        (options.unitColumn !== undefined || preferredSampleCol !== undefined) &&
        err instanceof Error &&
        (err.message.includes("blank identifier") || err.message.includes("not found"))
      ) {
        allTablesHaveCompleteUnitIds = false;
        try {
          extracted = await extractCsvDataUnit(file.absPath, {
            ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
            cohortIds: [...options.cohortIds],
            derivedFromHashes: [...options.derivedFromHashes],
          });
        } catch (retryErr) {
          if (isFatalTabularIoOrDecompressionError(retryErr)) {
            throw retryErr;
          }
          // Malformed CSV/TSV syntax (e.g., unclosed quote or ragged row): preserve hash and mark truncated.
          extracted = undefined;
        }
      } else {
        // Malformed secondary tabular file syntax: preserve hash, mark fingerprints incomplete, drop partial unitIds.
        allTablesHaveCompleteUnitIds = false;
        extracted = undefined;
      }
    }

    if (extracted === undefined) {
      inputHashes.push(await sha256File(file.absPath));
      rowFingerprintsTruncated = true;
      continue;
    }

    inputHashes.push(...extracted.inputHashes);
    if (allTablesHaveCompleteUnitIds) {
      if (extracted.unitColumn === undefined) {
        allTablesHaveCompleteUnitIds = false;
      } else {
        unitColumnByInput[file.relPath] = extracted.unitColumn;
        if (extracted.hasMissingUnitIds === true) {
          hasMissingUnitIds = true;
        }
        if (extracted.unitIds.length === 0) {
          anyTableEmptyUnitIds = true;
          hasMissingUnitIds = true;
        } else {
          for (const unitId of extracted.unitIds) {
            if (!unitIdSet.has(unitId)) {
              unitIdSet.add(unitId);
              unitIds.push(unitId);
            }
          }
        }
      }
    }
    if (extracted.rowFingerprintsTruncated === true) {
      rowFingerprintsTruncated = true;
    }
    for (const [hash, count] of Object.entries(extracted.rowFingerprintCounts)) {
      if (Object.hasOwn(rowFingerprintCounts, hash)) {
        rowFingerprintCounts[hash] = rowFingerprintCounts[hash]! + count;
      } else if (distinctFingerprintCount < ROW_FINGERPRINT_CAP) {
        rowFingerprintCounts[hash] = count;
        distinctFingerprintCount += 1;
      } else {
        rowFingerprintsTruncated = true;
        break;
      }
    }
  }

  const preserveUnitColumns = allTablesHaveCompleteUnitIds && Object.keys(unitColumnByInput).length > 0;
  // Retain all non-empty unitIds even when another row/table had blank IDs so known ID overlaps
  // still classify as "overlapping", while `hasMissingUnitIds: true` prevents claiming "disjoint".
  const preserveUnitIds = preserveUnitColumns && unitIds.length > 0;
  const effectiveMissingUnitIds = hasMissingUnitIds || anyTableEmptyUnitIds;
  const uniqueUnitCols = preserveUnitColumns ? Array.from(new Set(Object.values(unitColumnByInput))) : [];
  const sharedUnitColumn = uniqueUnitCols.length === 1 ? uniqueUnitCols[0] : options.unitColumn;
  return {
    ...(preserveUnitIds && options.unitKind !== undefined ? { unitKind: options.unitKind } : {}),
    ...(preserveUnitColumns && sharedUnitColumn !== undefined ? { unitColumn: sharedUnitColumn } : {}),
    ...(preserveUnitColumns ? { unitColumnByInput } : {}),
    ...(options.studyId !== undefined ? { studyId: options.studyId } : {}),
    unitIds: preserveUnitIds ? unitIds : [],
    inputHashes: Array.from(new Set(inputHashes)).sort(),
    derivedFromHashes: Array.from(new Set(options.derivedFromHashes.map((h) => h.trim()).filter(Boolean))),
    cohortIds: Array.from(new Set(options.cohortIds.map((c) => c.trim()).filter(Boolean))),
    rowFingerprintCounts,
    ...(rowFingerprintsTruncated ? { rowFingerprintsTruncated: true } : {}),
    ...(preserveUnitColumns && effectiveMissingUnitIds ? { hasMissingUnitIds: true } : {}),
  };
}

interface PlannedProjectFileOp {
  filePath: string;
  action: "write" | "remove";
  nextContent?: string;
  isRowFingerprints?: boolean;
  onSuccess?: () => void;
}

async function planCheckDiskOps(projectDir: string, check: Check): Promise<PlannedProjectFileOp[]> {
  // Never overwrite an unreadable on-disk check.json or delete its row-fingerprints.json with an
  // in-memory corrupt placeholder during unrelated saves.
  if (corruptCheckPlaceholders.has(check)) {
    return [];
  }
  const fp = check.dataUnit.rowFingerprintCounts;
  const hasFingerprints = Object.keys(fp).length > 0;
  const fpPath = await resolveSafeProjectPath(
    projectDir,
    `${CHECKS_DIR}/${check.id}/${ROW_FINGERPRINTS_FILE}`,
    `check(${check.id}).rowFingerprints`,
  );
  const checkJsonPath = await resolveSafeProjectPath(
    projectDir,
    `${CHECKS_DIR}/${check.id}/${CHECK_FILE}`,
    `check(${check.id})`,
  );

  const sideFileKey = await fingerprintSideFileKey(projectDir, check.id);
  const corruptState = corruptFingerprintSideFiles.get(sideFileKey);
  const hasCorruptSideFile = corruptState !== undefined;
  const hasTransientMissingFlag = missingFingerprintSideFiles.has(sideFileKey);
  let hasEmptySideFile = emptyFingerprintSideFiles.has(sideFileKey);
  if (!hasFingerprints && !hasCorruptSideFile && !hasEmptySideFile) {
    try {
      const existingFp = await readRowFingerprintsCached(fpPath);
      if (existingFp !== undefined && Object.keys(existingFp).length === 0) {
        hasEmptySideFile = true;
        emptyFingerprintSideFiles.add(sideFileKey);
      }
    } catch {
      // Corrupt or unreadable existing sidecar is preserved separately.
    }
  }

  const ops: PlannedProjectFileOp[] = [];
  if (hasFingerprints) {
    ops.push({
      filePath: fpPath,
      action: "write",
      nextContent: `${JSON.stringify(fp)}\n`,
      isRowFingerprints: true,
      onSuccess: () => {
        corruptFingerprintSideFiles.delete(sideFileKey);
        corruptFingerprintSideFileCheckRefs.delete(check);
        missingFingerprintSideFiles.delete(sideFileKey);
        emptyFingerprintSideFiles.delete(sideFileKey);
      },
    });
  } else if (!hasCorruptSideFile && !hasEmptySideFile) {
    ops.push({
      filePath: fpPath,
      action: "remove",
      isRowFingerprints: true,
    });
  }

  let checkForDisk: Check = check;
  if (hasFingerprints) {
    const { rowFingerprintsMissing: _clearedMissing, ...restDataUnit } = check.dataUnit;
    checkForDisk = {
      ...check,
      dataUnit: {
        ...restDataUnit,
        rowFingerprintCounts: {},
      },
    };
  } else if (hasCorruptSideFile) {
    const nextDataUnit: DataUnit = { ...check.dataUnit };
    if (!corruptState.originalTruncated && nextDataUnit.rowFingerprintsTruncated === true) {
      delete nextDataUnit.rowFingerprintsTruncated;
    }
    if (!corruptState.originalMissing && nextDataUnit.rowFingerprintsMissing === true) {
      delete nextDataUnit.rowFingerprintsMissing;
    }
    checkForDisk = { ...check, dataUnit: nextDataUnit };
  } else if (hasTransientMissingFlag && check.dataUnit.rowFingerprintsMissing === true) {
    const { rowFingerprintsMissing: _tempMissing, ...restDataUnit } = check.dataUnit;
    checkForDisk = { ...check, dataUnit: restDataUnit };
  }

  const isStillLegacyExitZeroFailed =
    check.kind === "data" &&
    check.lastRun?.exitCode === 0 &&
    (check.verdict === "failed" || check.result?.verdict === "failed");
  ops.push({
    filePath: checkJsonPath,
    action: "write",
    nextContent: `${JSON.stringify(checkForDisk, null, 2)}\n`,
    ...(!isStillLegacyExitZeroFailed
      ? {
          onSuccess: () => {
            legacyExitZeroFailedChecks.delete(sideFileKey);
          },
        }
      : {}),
  });
  return ops;
}

async function executeAtomicFileOpBatch(ops: readonly PlannedProjectFileOp[]): Promise<void> {
  interface BackedUpOp {
    op: PlannedProjectFileOp;
    previousContent: Buffer | undefined;
    nextBuffer: Buffer | undefined;
  }

  // Back up every file we are about to overwrite or remove BEFORE mutating anything on disk.
  const pending: BackedUpOp[] = [];
  for (const op of ops) {
    let previousContent: Buffer | undefined;
    try {
      previousContent = await readFile(op.filePath);
    } catch (err) {
      if (!isErrnoWithCode(err, "ENOENT")) throw err;
    }
    if (op.action === "write") {
      const nextBuffer = Buffer.from(op.nextContent!, "utf8");
      if (previousContent !== undefined && previousContent.equals(nextBuffer)) {
        continue;
      }
      pending.push({ op, previousContent, nextBuffer });
    } else {
      if (previousContent === undefined) {
        continue;
      }
      pending.push({ op, previousContent, nextBuffer: undefined });
    }
  }

  const applied: BackedUpOp[] = [];
  try {
    for (const item of pending) {
      if (item.op.action === "write") {
        await writeBufferAtomic(item.op.filePath, item.nextBuffer!);
      } else {
        await rm(item.op.filePath, { force: true });
      }
      if (item.op.isRowFingerprints) {
        rowFingerprintsCache.delete(path.resolve(item.op.filePath));
      }
      applied.push(item);
    }
    for (const op of ops) {
      op.onSuccess?.();
    }
  } catch (err) {
    const rollbackErrors: string[] = [];
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const item = applied[i]!;
      try {
        if (item.previousContent !== undefined) {
          await writeBufferAtomic(item.op.filePath, item.previousContent);
        } else {
          await rm(item.op.filePath, { force: true });
        }
        if (item.op.isRowFingerprints) {
          rowFingerprintsCache.delete(path.resolve(item.op.filePath));
        }
      } catch (rbErr) {
        const detail = rbErr instanceof Error ? rbErr.message : String(rbErr);
        rollbackErrors.push(`${item.op.filePath}: ${detail}`);
      }
    }
    if (rollbackErrors.length > 0) {
      const primaryMsg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Project write failed (${primaryMsg}); rollback failed for ${rollbackErrors.length} file(s): ${rollbackErrors.join("; ")}`,
        { cause: err },
      );
    }
    throw err;
  }
}

async function persistCheckJsonAndFingerprints(projectDir: string, check: Check): Promise<void> {
  const ops = await planCheckDiskOps(projectDir, check);
  await executeAtomicFileOpBatch(ops);
}

/**
 * Returns a lightweight EvaluatedProject copy with per-check rowFingerprintCounts cleared
 * so HTTP/SSE payloads never serialize multi-MB row hash tables.
 */
export function stripRowFingerprintsForApi(evaluated: EvaluatedProject): EvaluatedProject {
  let changed = false;
  const strippedChecks: Record<string, Check> = {};
  for (const [id, check] of Object.entries(evaluated.project.checks)) {
    if (Object.keys(check.dataUnit.rowFingerprintCounts).length > 0) {
      changed = true;
      strippedChecks[id] = {
        ...check,
        dataUnit: {
          ...check.dataUnit,
          rowFingerprintCounts: {},
        },
      };
    } else {
      strippedChecks[id] = check;
    }
  }
  if (!changed) {
    return evaluated;
  }
  return {
    ...evaluated,
    project: {
      ...evaluated.project,
      checks: strippedChecks,
    },
  };
}

async function writeProjectFiles(projectDir: string, project: DraftProject): Promise<void> {
  await mkdir(path.join(projectDir, SOURCES_DIR), { recursive: true });
  await mkdir(path.join(projectDir, CHECKS_DIR), { recursive: true });

  // Whole-set write order with best-effort in-memory rollback: plan changed check files (and sidecar
  // fingerprints) FIRST, then claims.json, then project.json LAST, buffering previous file contents in
  // memory so an I/O error mid-save attempts to restore prior files (not power-loss crash-safe).
  const ops: PlannedProjectFileOp[] = [];
  for (const check of Object.values(project.checks)) {
    const checkOps = await planCheckDiskOps(projectDir, check);
    ops.push(...checkOps);
  }

  const meta: StoredProjectMetadata = {
    schemaVersion: project.schemaVersion,
    id: project.id,
    title: project.title,
    question: project.question.trim(),
    ...(project.questions !== undefined && project.questions.length > 0 ? { questions: project.questions } : {}),
    ...(project.previousQuestion !== undefined ? { previousQuestion: project.previousQuestion } : {}),
    ...(project.questionSuggestion !== undefined ? { questionSuggestion: project.questionSuggestion } : {}),
    ...(project.dismissedQuestionSuggestions !== undefined && project.dismissedQuestionSuggestions.length > 0
      ? { dismissedQuestionSuggestions: project.dismissedQuestionSuggestions }
      : {}),
    scopeNotes: project.scopeNotes,
    requireBreakItForReplication: project.requireBreakItForReplication,
    ...(project.guidance !== undefined ? { guidance: project.guidance } : {}),
    ...(project.overviewSummary !== undefined ? { overviewSummary: project.overviewSummary } : {}),
    ...(project.suggestedQuestions !== undefined ? { suggestedQuestions: project.suggestedQuestions } : {}),
    ...(project.directionBrief !== undefined ? { directionBrief: project.directionBrief } : {}),
    ...(project.answerSummary !== undefined ? { answerSummary: project.answerSummary } : {}),
    ...(project.fetchedSources !== undefined ? { fetchedSources: project.fetchedSources } : {}),
    ...(project.sourceSamplingRecords !== undefined && Object.keys(project.sourceSamplingRecords).length > 0
      ? { sourceSamplingRecords: project.sourceSamplingRecords }
      : {}),
    ...(project.ancestryChecks !== undefined && Object.keys(project.ancestryChecks).length > 0
      ? { ancestryChecks: project.ancestryChecks }
      : {}),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
  const claimsDoc: StoredClaimsDocument = {
    schemaVersion: project.schemaVersion,
    claims: project.claims,
    trackedChanges: project.trackedChanges,
  };

  const claimsPath = await resolveSafeProjectPath(projectDir, CLAIMS_FILE, CLAIMS_FILE);
  const projectPath = await resolveSafeProjectPath(projectDir, PROJECT_FILE, PROJECT_FILE);
  ops.push({
    filePath: claimsPath,
    action: "write",
    nextContent: `${JSON.stringify(claimsDoc, null, 2)}\n`,
  });
  ops.push({
    filePath: projectPath,
    action: "write",
    nextContent: `${JSON.stringify(meta, null, 2)}\n`,
  });

  await executeAtomicFileOpBatch(ops);
}

export async function createProjectFolder(projectDir: string, init: CreateProjectInit): Promise<DraftProject> {
  assertValidId(init.id, "project.id");
  if (init.question !== undefined && typeof init.question !== "string") {
    throw new Error("project.question must be a string");
  }
  const now = init.createdAt ?? new Date().toISOString();
  const project: DraftProject = {
    schemaVersion: V2_SCHEMA_VERSION,
    id: init.id,
    title: init.title,
    question: (init.question ?? "").trim(),
    ...(init.questions !== undefined && init.questions.length > 0
      ? { questions: structuredClone(init.questions) }
      : {}),
    ...(init.previousQuestion !== undefined ? { previousQuestion: init.previousQuestion } : {}),
    ...(init.questionSuggestion !== undefined
      ? { questionSuggestion: structuredClone(init.questionSuggestion) }
      : {}),
    ...(init.dismissedQuestionSuggestions !== undefined && init.dismissedQuestionSuggestions.length > 0
      ? { dismissedQuestionSuggestions: [...init.dismissedQuestionSuggestions] }
      : {}),
    scopeNotes: init.scopeNotes ?? "",
    requireBreakItForReplication: init.requireBreakItForReplication ?? true,
    claims: init.claims ?? [],
    checks: init.checks ?? {},
    trackedChanges: init.trackedChanges ?? [],
    ...(init.guidance !== undefined ? { guidance: init.guidance } : {}),
    ...(init.overviewSummary !== undefined ? { overviewSummary: init.overviewSummary } : {}),
    ...(init.suggestedQuestions !== undefined ? { suggestedQuestions: init.suggestedQuestions } : {}),
    ...(init.directionBrief !== undefined ? { directionBrief: structuredClone(init.directionBrief) } : {}),
    ...(init.answerSummary !== undefined ? { answerSummary: init.answerSummary } : {}),
    ...(init.fetchedSources !== undefined ? { fetchedSources: init.fetchedSources } : {}),
    ...(init.sourceSamplingRecords !== undefined && Object.keys(init.sourceSamplingRecords).length > 0
      ? { sourceSamplingRecords: structuredClone(init.sourceSamplingRecords) }
      : {}),
    ...(init.ancestryChecks !== undefined && Object.keys(init.ancestryChecks).length > 0
      ? { ancestryChecks: structuredClone(init.ancestryChecks) }
      : {}),
    createdAt: now,
    updatedAt: init.updatedAt ?? now,
  };
  validateProject(project);

  await mkdir(projectDir, { recursive: true });
  await writeProjectFiles(projectDir, project);
  return project;
}

export function updateProjectMeta(
  project: DraftProject,
  patch: UpdateProjectMetaPatch,
  nowIso?: string,
): DraftProject {
  const {
    questions: currentQuestions,
    previousQuestion: currentPreviousQuestion,
    questionSuggestion: currentQuestionSuggestion,
    dismissedQuestionSuggestions: currentDismissedSuggestions,
    overviewSummary: currentOverview,
    suggestedQuestions: currentSuggested,
    directionBrief: currentDirectionBrief,
    answerSummary: currentAnswer,
    fetchedSources: currentFetched,
    sourceSamplingRecords: currentSamplingRecords,
    ...base
  } = project;

  let title = project.title;
  if (patch.title !== undefined) {
    title = assertNonEmptyString(patch.title, "project.title").trim();
  }

  let question = project.question;
  if (patch.question !== undefined) {
    if (typeof patch.question !== "string") {
      throw new Error("project.question must be a string");
    }
    question = patch.question.trim();
  }
  const questionChanged = patch.question !== undefined && question !== project.question;

  let previousQuestion = questionChanged ? undefined : currentPreviousQuestion;
  if (patch.previousQuestion !== undefined) {
    if (patch.previousQuestion === null) {
      previousQuestion = undefined;
    } else if (typeof patch.previousQuestion !== "string") {
      throw new Error("project.previousQuestion must be a string or null");
    } else {
      const trimmed = patch.previousQuestion.trim();
      previousQuestion = trimmed.length > 0 ? trimmed : undefined;
    }
  }

  let questionSuggestion = questionChanged ? undefined : currentQuestionSuggestion;
  if (patch.questionSuggestion !== undefined) {
    if (patch.questionSuggestion === null) {
      questionSuggestion = undefined;
    } else {
      validateQuestionSuggestion(patch.questionSuggestion, "project.questionSuggestion");
      questionSuggestion = {
        ...(patch.questionSuggestion.id !== undefined ? { id: patch.questionSuggestion.id.trim() } : {}),
        ...(patch.questionSuggestion.kind !== undefined ? { kind: patch.questionSuggestion.kind } : {}),
        text: patch.questionSuggestion.text.trim(),
        rationale: patch.questionSuggestion.rationale.trim(),
        ...(patch.questionSuggestion.forQuestionId !== undefined
          ? { forQuestionId: patch.questionSuggestion.forQuestionId.trim() }
          : {}),
        createdAt: patch.questionSuggestion.createdAt,
      };
    }
  }

  let dismissedQuestionSuggestions = currentDismissedSuggestions;
  if (patch.dismissedQuestionSuggestions !== undefined) {
    if (patch.dismissedQuestionSuggestions === null) {
      dismissedQuestionSuggestions = undefined;
    } else {
      const items = dedupeNonEmptyStrings(
        assertStringArray(patch.dismissedQuestionSuggestions, "project.dismissedQuestionSuggestions").map(
          normalizeQuestionSuggestionKey,
        ),
      );
      dismissedQuestionSuggestions = items.length > 0 ? items : undefined;
    }
  }

  let scopeNotes = project.scopeNotes;
  if (patch.scopeNotes !== undefined) {
    if (typeof patch.scopeNotes !== "string") {
      throw new Error("project.scopeNotes must be a string");
    }
    scopeNotes = patch.scopeNotes;
  }

  let requireBreakItForReplication = project.requireBreakItForReplication;
  if (patch.requireBreakItForReplication !== undefined) {
    if (typeof patch.requireBreakItForReplication !== "boolean") {
      throw new Error("project.requireBreakItForReplication must be a boolean");
    }
    requireBreakItForReplication = patch.requireBreakItForReplication;
  }

  let overviewSummary = currentOverview;
  if (patch.overviewSummary !== undefined) {
    if (patch.overviewSummary === null) {
      overviewSummary = undefined;
    } else if (typeof patch.overviewSummary !== "string") {
      throw new Error("project.overviewSummary must be a string or null");
    } else {
      const trimmed = patch.overviewSummary.trim();
      overviewSummary = trimmed.length > 0 ? trimmed : undefined;
    }
  }

  let suggestedQuestions = currentSuggested;
  if (patch.suggestedQuestions !== undefined) {
    if (patch.suggestedQuestions === null) {
      suggestedQuestions = undefined;
    } else {
      const items = dedupeNonEmptyStrings(assertStringArray(patch.suggestedQuestions, "project.suggestedQuestions"));
      suggestedQuestions = items.length > 0 ? items : undefined;
    }
  }

  let directionBrief = currentDirectionBrief;
  if (patch.directionBrief !== undefined) {
    if (patch.directionBrief === null) {
      directionBrief = undefined;
    } else {
      validateDirectionBrief(patch.directionBrief, "project.directionBrief");
      directionBrief = structuredClone(patch.directionBrief);
    }
  }

  let answerSummary = currentAnswer;
  if (patch.answerSummary !== undefined) {
    if (patch.answerSummary === null) {
      answerSummary = undefined;
    } else if (typeof patch.answerSummary !== "string") {
      throw new Error("project.answerSummary must be a string or null");
    } else {
      const trimmed = patch.answerSummary.trim();
      answerSummary = trimmed.length > 0 ? trimmed : undefined;
    }
  }

  let fetchedSources = currentFetched;
  if (patch.fetchedSources !== undefined) {
    validateFetchedSources(patch.fetchedSources, "project.fetchedSources");
    fetchedSources = structuredClone(patch.fetchedSources);
  }

  let sourceSamplingRecords = currentSamplingRecords;
  if (patch.sourceSamplingRecords !== undefined) {
    if (patch.sourceSamplingRecords === null) {
      sourceSamplingRecords = undefined;
    } else {
      validateSourceSamplingRecords(patch.sourceSamplingRecords, "project.sourceSamplingRecords");
      sourceSamplingRecords =
        Object.keys(patch.sourceSamplingRecords).length > 0
          ? structuredClone(patch.sourceSamplingRecords)
          : undefined;
    }
  }

  let questions = currentQuestions;
  if (patch.questions !== undefined) {
    if (patch.questions === null) {
      questions = undefined;
    } else {
      validateProjectQuestions(patch.questions, "project.questions");
      questions = patch.questions.length > 0 ? structuredClone(patch.questions) : undefined;
    }
  } else if (questions !== undefined && questions.length > 0) {
    const q1 = questions[0]!;
    const {
      answerSummary: _oldAns,
      previousQuestion: _oldPrev,
      answerBasis: oldBasis,
      answerStaleReason: oldStaleReason,
      ...q1Base
    } = q1;
    const answerChanged = patch.answerSummary !== undefined;
    const updatedQ1: ProjectQuestion = {
      ...q1Base,
      text: question.length > 0 ? question : q1.text,
      ...(answerSummary !== undefined ? { answerSummary } : {}),
      ...(!answerChanged && !questionChanged && oldBasis !== undefined ? { answerBasis: oldBasis } : {}),
      ...(!answerChanged && !questionChanged && oldStaleReason !== undefined
        ? { answerStaleReason: oldStaleReason }
        : {}),
      ...(previousQuestion !== undefined ? { previousQuestion } : {}),
      ...(questionChanged || answerChanged || patch.previousQuestion !== undefined
        ? { updatedAt: nowIso ?? new Date().toISOString() }
        : {}),
    };
    questions = [updatedQ1, ...questions.slice(1)];
  }

  let next: DraftProject = {
    ...base,
    title,
    question,
    ...(questions !== undefined && questions.length > 0 ? { questions } : {}),
    ...(previousQuestion !== undefined ? { previousQuestion } : {}),
    ...(questionSuggestion !== undefined ? { questionSuggestion } : {}),
    ...(dismissedQuestionSuggestions !== undefined && dismissedQuestionSuggestions.length > 0
      ? { dismissedQuestionSuggestions }
      : {}),
    scopeNotes,
    requireBreakItForReplication,
    ...(overviewSummary !== undefined ? { overviewSummary } : {}),
    ...(suggestedQuestions !== undefined ? { suggestedQuestions } : {}),
    ...(directionBrief !== undefined ? { directionBrief } : {}),
    ...(answerSummary !== undefined ? { answerSummary } : {}),
    ...(fetchedSources !== undefined ? { fetchedSources } : {}),
    ...(sourceSamplingRecords !== undefined && Object.keys(sourceSamplingRecords).length > 0
      ? { sourceSamplingRecords }
      : {}),
    updatedAt: nowIso ?? new Date().toISOString(),
  };
  if (patch.questions !== undefined && next.questions !== undefined && next.questions.length > 0) {
    next = syncPrimaryQuestionMirrors(next);
  }
  validateProject(next);
  return next;
}

export async function writeProject(projectDir: string, project: DraftProject): Promise<void> {
  validateProject(project, { projectDir });

  // Refuse to resurrect a deleted project: projectDir and project.json must already exist on disk.
  const dirStat = await lstat(projectDir).catch((err) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ProjectNotFoundError(`Project directory not found at "${projectDir}"`);
  }
  const projectJsonPath = path.join(projectDir, PROJECT_FILE);
  const projectFileStat = await lstat(projectJsonPath).catch((err) => {
    if (isErrnoWithCode(err, "ENOENT")) return undefined;
    throw err;
  });
  if (projectFileStat === undefined || projectFileStat.isSymbolicLink() || !projectFileStat.isFile()) {
    throw new ProjectNotFoundError(`Project metadata file "${PROJECT_FILE}" not found at "${projectDir}"`);
  }

  await writeProjectFiles(projectDir, project);
}

function makeCorruptCheckPlaceholder(checkId: string, projectCreatedAt: unknown): Check {
  const createdAt =
    typeof projectCreatedAt === "string" && projectCreatedAt.trim().length > 0
      ? projectCreatedAt
      : new Date().toISOString();
  const placeholder: Check = {
    id: checkId,
    kind: "data",
    role: "context",
    title: `Corrupt check (${checkId})`,
    summary: "Check file could not be read (corrupt check.json)",
    declaredInputs: [],
    dataUnit: {
      unitIds: [],
      inputHashes: [],
      derivedFromHashes: [],
      cohortIds: [],
      rowFingerprintCounts: {},
    },
    verdict: "failed",
    authoredBy: { actor: "scientist" },
    createdAt,
  };
  corruptCheckPlaceholders.add(placeholder);
  return placeholder;
}

export async function readProject(projectDir: string): Promise<DraftProject> {
  const rootReal = await realpath(projectDir);
  const [projectPath, claimsPath, checksDirPath] = await Promise.all([
    resolveSafeProjectPathWithRoot(rootReal, PROJECT_FILE, PROJECT_FILE),
    resolveSafeProjectPathWithRoot(rootReal, CLAIMS_FILE, CLAIMS_FILE),
    resolveSafeProjectPathWithRoot(rootReal, CHECKS_DIR, CHECKS_DIR),
  ]);

  const [metaRaw, claimsRaw, entries] = await Promise.all([
    readFile(projectPath, "utf8"),
    readFile(claimsPath, "utf8"),
    readdir(checksDirPath).catch((err) => {
      if (isErrnoWithCode(err, "ENOENT")) return [] as string[];
      throw err;
    }),
  ]);
  const meta = JSON.parse(metaRaw) as StoredProjectMetadata;
  const claimsParsed = JSON.parse(claimsRaw) as StoredClaimsDocument;

  const sortedEntries = [...entries].sort();
  const loadedChecks = await mapWithConcurrency(
    sortedEntries,
    READ_PROJECT_CONCURRENCY,
    async (entry): Promise<{ id: string; check: Check } | undefined> => {
      const entryFullPath = path.join(checksDirPath, entry);
      const entryStat = await lstat(entryFullPath);
      if (!entryStat.isDirectory()) return undefined;
      assertValidId(entry, `checks directory "${entry}"`);
      const [checkJsonPath, fpPath] = await Promise.all([
        resolveSafeProjectPathWithRoot(
          rootReal,
          `${CHECKS_DIR}/${entry}/${CHECK_FILE}`,
          `checks/${entry}/${CHECK_FILE}`,
        ),
        resolveSafeProjectPathWithRoot(
          rootReal,
          `${CHECKS_DIR}/${entry}/${ROW_FINGERPRINTS_FILE}`,
          `checks/${entry}/${ROW_FINGERPRINTS_FILE}`,
        ),
      ]);
      let checkRaw: string;
      try {
        checkRaw = await readFile(checkJsonPath, "utf8");
      } catch (err) {
        if (isErrnoWithCode(err, "ENOENT")) return undefined;
        // Rethrow real OS/transient I/O errors (EACCES, EMFILE, EIO) instead of substituting a placeholder.
        throw err;
      }
      const sideFileKey = `${rootReal}::${entry}`;
      let check: Check;
      try {
        check = JSON.parse(checkRaw) as Check;
        if (check.id !== entry) {
          throw new Error(`Check folder "${entry}" does not match check.id "${String(check.id)}"`);
        }
        validateCheck(check, { allowLegacyExitZeroFailed: true });
        if (
          check.kind === "data" &&
          check.lastRun?.exitCode === 0 &&
          (check.verdict === "failed" || check.result?.verdict === "failed")
        ) {
          legacyExitZeroFailedChecks.add(sideFileKey);
        } else {
          legacyExitZeroFailedChecks.delete(sideFileKey);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(`Warning: corrupt check "${entry}" at ${checkJsonPath}; substituting failed placeholder: ${detail}`);
        return { id: entry, check: makeCorruptCheckPlaceholder(entry, meta.createdAt) };
      }
      // Load sidecar row-fingerprints.json separately so a missing or corrupt fingerprint file never
      // discards an otherwise healthy check.json — instead keep the check and mark rowFingerprintsMissing.
      try {
        const parsedFp = await readRowFingerprintsCached(fpPath);
        if (parsedFp !== undefined && isPlainObject(check.dataUnit)) {
          check.dataUnit.rowFingerprintCounts = parsedFp;
          corruptFingerprintSideFiles.delete(sideFileKey);
          if (Object.keys(parsedFp).length > 0) {
            missingFingerprintSideFiles.delete(sideFileKey);
            emptyFingerprintSideFiles.delete(sideFileKey);
            if (check.dataUnit.rowFingerprintsMissing === true) {
              delete check.dataUnit.rowFingerprintsMissing;
            }
          } else {
            emptyFingerprintSideFiles.add(sideFileKey);
            if (checkHasTabularDeclaredInput(check)) {
              const wasOriginallyMissing = check.dataUnit.rowFingerprintsMissing === true;
              check = {
                ...check,
                dataUnit: {
                  ...check.dataUnit,
                  rowFingerprintsMissing: true,
                },
              };
              if (!wasOriginallyMissing) {
                missingFingerprintSideFiles.add(sideFileKey);
              }
            }
          }
          validateCheck(check, { allowLegacyExitZeroFailed: true });
        } else if (
          parsedFp === undefined &&
          isPlainObject(check.dataUnit) &&
          Object.keys(check.dataUnit.rowFingerprintCounts).length === 0 &&
          checkHasTabularDeclaredInput(check)
        ) {
          corruptFingerprintSideFiles.delete(sideFileKey);
          emptyFingerprintSideFiles.delete(sideFileKey);
          const wasOriginallyMissing = check.dataUnit.rowFingerprintsMissing === true;
          check = {
            ...check,
            dataUnit: {
              ...check.dataUnit,
              rowFingerprintsMissing: true,
            },
          };
          if (!wasOriginallyMissing) {
            missingFingerprintSideFiles.add(sideFileKey);
          }
        } else {
          corruptFingerprintSideFiles.delete(sideFileKey);
          missingFingerprintSideFiles.delete(sideFileKey);
          emptyFingerprintSideFiles.delete(sideFileKey);
        }
      } catch (fpErr) {
        if (
          typeof fpErr === "object" &&
          fpErr !== null &&
          typeof (fpErr as { code?: unknown }).code === "string" &&
          !isErrnoWithCode(fpErr, "ENOENT")
        ) {
          throw fpErr;
        }
        const detail = fpErr instanceof Error ? fpErr.message : String(fpErr);
        console.warn(`Warning: corrupt row-fingerprints.json for check "${entry}" at ${fpPath}; treating independence as unknown: ${detail}`);
        const fpStat = await stat(fpPath, { bigint: true }).catch(() => undefined);
        const wasOriginallyTruncated = check.dataUnit.rowFingerprintsTruncated === true;
        const wasOriginallyMissing = check.dataUnit.rowFingerprintsMissing === true;
        check = {
          ...check,
          dataUnit: {
            ...check.dataUnit,
            rowFingerprintCounts: {},
            rowFingerprintsTruncated: true,
            rowFingerprintsMissing: true,
          },
        };
        corruptFingerprintSideFiles.set(sideFileKey, {
          originalTruncated: wasOriginallyTruncated,
          originalMissing: wasOriginallyMissing,
          ...(fpStat !== undefined ? { mtimeNs: fpStat.mtimeNs, size: fpStat.size } : {}),
        });
        corruptFingerprintSideFileCheckRefs.add(check);
      }
      return { id: check.id, check };
    },
  );

  const checks: Record<string, Check> = {};
  for (const loaded of loadedChecks) {
    if (loaded === undefined) continue;
    if (Object.hasOwn(checks, loaded.id)) {
      throw new Error(`Duplicate check ID "${loaded.id}"`);
    }
    checks[loaded.id] = loaded.check;
  }

  const sanitizedClaims = Array.isArray(claimsParsed.claims)
    ? claimsParsed.claims.map((claim) => {
        if (!isPlainObject(claim) || claim.plannedTests === undefined) {
          return claim;
        }
        const cleaned = sanitizePlannedTests(claim.plannedTests, `claim("${String(claim.id)}").plannedTests`);
        if (cleaned.length === 0) {
          const { plannedTests: _dropped, ...rest } = claim as Claim;
          return rest;
        }
        return { ...(claim as Claim), plannedTests: cleaned };
      })
    : claimsParsed.claims;

  const project: DraftProject = {
    schemaVersion: meta.schemaVersion,
    id: meta.id,
    title: meta.title,
    question: typeof meta.question === "string" ? meta.question.trim() : meta.question,
    ...(meta.questions !== undefined && meta.questions.length > 0 ? { questions: meta.questions } : {}),
    ...(meta.previousQuestion !== undefined ? { previousQuestion: meta.previousQuestion } : {}),
    ...(meta.questionSuggestion !== undefined ? { questionSuggestion: meta.questionSuggestion } : {}),
    ...(meta.dismissedQuestionSuggestions !== undefined && meta.dismissedQuestionSuggestions.length > 0
      ? { dismissedQuestionSuggestions: meta.dismissedQuestionSuggestions }
      : {}),
    scopeNotes: meta.scopeNotes,
    requireBreakItForReplication: meta.requireBreakItForReplication,
    claims: sanitizedClaims,
    checks,
    trackedChanges: claimsParsed.trackedChanges,
    ...(meta.guidance !== undefined ? { guidance: meta.guidance } : {}),
    ...(meta.overviewSummary !== undefined ? { overviewSummary: meta.overviewSummary } : {}),
    ...(meta.suggestedQuestions !== undefined ? { suggestedQuestions: meta.suggestedQuestions } : {}),
    ...(meta.directionBrief !== undefined ? { directionBrief: meta.directionBrief } : {}),
    ...(meta.answerSummary !== undefined ? { answerSummary: meta.answerSummary } : {}),
    ...(meta.fetchedSources !== undefined ? { fetchedSources: meta.fetchedSources } : {}),
    ...(meta.sourceSamplingRecords !== undefined && Object.keys(meta.sourceSamplingRecords).length > 0
      ? { sourceSamplingRecords: meta.sourceSamplingRecords }
      : {}),
    ...(meta.ancestryChecks !== undefined && Object.keys(meta.ancestryChecks).length > 0
      ? { ancestryChecks: meta.ancestryChecks }
      : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };

  projectRootByChecksMap.set(checks, rootReal);
  validateProject(project, { allowLegacyExitZeroFailed: true });
  return project;
}

export async function writeCheckFiles(
  projectDir: string,
  check: Check,
  files?: CheckSupplementalFiles,
): Promise<void> {
  validateCheck(check, { projectDir });
  if (files?.params !== undefined && !isPlainObject(files.params)) {
    throw new Error(`params for check "${check.id}" must be a plain object`);
  }
  const checkRelDir = `${CHECKS_DIR}/${check.id}`;
  const checkDir = await resolveSafeProjectPath(projectDir, checkRelDir, `checkDir(${check.id})`);
  const outDir =
    check.kind === "data"
      ? await resolveSafeProjectPath(
          projectDir,
          check.outDir ?? `${checkRelDir}/${DEFAULT_OUT_DIR}`,
          `outDir(${check.id})`,
        )
      : undefined;
  const scriptFull =
    files?.script !== undefined
      ? await resolveSafeProjectPath(
          projectDir,
          check.scriptPath ?? `${checkRelDir}/${DEFAULT_SCRIPT_FILE}`,
          `scriptPath(${check.id})`,
        )
      : undefined;
  const paramsFull =
    files?.params !== undefined
      ? await resolveSafeProjectPath(
          projectDir,
          check.paramsPath ?? `${checkRelDir}/${DEFAULT_PARAMS_FILE}`,
          `paramsPath(${check.id})`,
        )
      : undefined;

  const checkDirExisted = await lstat(checkDir)
    .then(() => true)
    .catch((err) => {
      if (isErrnoWithCode(err, "ENOENT")) return false;
      throw err;
    });

  await mkdir(checkDir, { recursive: true });
  if (outDir !== undefined) {
    await mkdir(outDir, { recursive: true });
  }

  try {
    const ops = await planCheckDiskOps(projectDir, check);
    if (scriptFull !== undefined) {
      ops.push({
        filePath: scriptFull,
        action: "write",
        nextContent: files!.script!,
      });
    }
    if (paramsFull !== undefined) {
      ops.push({
        filePath: paramsFull,
        action: "write",
        nextContent: `${JSON.stringify(files!.params!, null, 2)}\n`,
      });
    }
    await executeAtomicFileOpBatch(ops);
  } catch (err) {
    if (!checkDirExisted) {
      await rm(checkDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }
}

export async function readCheckParams(projectDir: string, checkId: string): Promise<Record<string, unknown>> {
  const safeId = assertValidId(checkId, "checkId");
  const paramsPath = await resolveSafeProjectPath(
    projectDir,
    `${CHECKS_DIR}/${safeId}/${DEFAULT_PARAMS_FILE}`,
    `paramsPath(${safeId})`,
  );
  const raw = await readFile(paramsPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Check "${safeId}" params.json must contain a JSON object`);
  }
  return parsed;
}

export async function writeCheckParams(
  projectDir: string,
  checkId: string,
  params: Record<string, unknown>,
): Promise<void> {
  const safeId = assertValidId(checkId, "checkId");
  if (!isPlainObject(params)) {
    throw new Error(`Check "${safeId}" params must be a plain object`);
  }
  const paramsPath = await resolveSafeProjectPath(
    projectDir,
    `${CHECKS_DIR}/${safeId}/${DEFAULT_PARAMS_FILE}`,
    `paramsPath(${safeId})`,
  );
  await writeJsonAtomic(paramsPath, params);
}

async function trySha256SafeProjectFileWithRoot(
  rootReal: string,
  relPath: string,
  label: string,
): Promise<string | undefined> {
  const fullPath = await resolveSafeProjectPathWithRoot(rootReal, relPath, label);
  try {
    return await sha256File(fullPath);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return undefined;
    }
    throw err;
  }
}

function deepCanonicalJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepCanonicalJsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key)) return false;
    if (!deepCanonicalJsonEqual(objA[key], objB[key])) return false;
  }
  return true;
}

async function tryReadAndHashResultJsonSafeProjectFile(
  rootReal: string,
  relPath: string,
  label: string,
): Promise<{ hash: string; normalizedPayload?: unknown; parseError: boolean } | undefined> {
  const fullPath = await resolveSafeProjectPathWithRoot(rootReal, relPath, label);
  const resolved = path.resolve(fullPath);
  const st = await stat(resolved, { bigint: true }).catch((err) => {
    if (isErrnoWithCode(err, "ENOENT")) {
      resultJsonCache.delete(resolved);
      return undefined;
    }
    throw err;
  });
  if (st === undefined) {
    return undefined;
  }
  const cached = resultJsonCache.get(resolved);
  if (
    cached !== undefined &&
    cached.size === st.size &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs &&
    cached.ino === st.ino &&
    cached.dev === st.dev
  ) {
    resultJsonCache.delete(resolved);
    resultJsonCache.set(resolved, cached);
    return {
      hash: cached.hash,
      ...(cached.parseError
        ? { parseError: true }
        : { normalizedPayload: cached.normalizedPayload, parseError: false }),
    };
  }
  let buffer: Buffer;
  try {
    buffer = await readFile(resolved);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      resultJsonCache.delete(resolved);
      return undefined;
    }
    throw err;
  }
  const hash = createHash("sha256").update(buffer).digest("hex");
  let normalizedPayload: unknown;
  let parseError = false;
  try {
    const parsed: unknown = JSON.parse(buffer.toString("utf8"));
    normalizedPayload = normalizeCheckResultPayload(parsed).payload;
  } catch {
    parseError = true;
  }
  if (resultJsonCache.size >= MAX_RESULT_JSON_CACHE_ENTRIES) {
    const oldestKey = resultJsonCache.keys().next().value;
    if (oldestKey !== undefined) {
      resultJsonCache.delete(oldestKey);
    }
  }
  resultJsonCache.set(resolved, {
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    ino: st.ino,
    dev: st.dev,
    hash,
    ...(parseError ? { parseError: true } : { normalizedPayload, parseError: false }),
  });
  return {
    hash,
    ...(parseError ? { parseError: true } : { normalizedPayload, parseError: false }),
  };
}

export async function readOnDiskCheckHashes(
  projectDir: string,
  project: DraftProject,
): Promise<Record<string, OnDiskCheckHashes>> {
  const rootReal = await realpath(projectDir);
  const sourceHashMemo = new Map<string, Promise<string | undefined>>();
  const checksList = Object.values(project.checks);

  const hashedChecks = await mapWithConcurrency(
    checksList,
    READ_HASHES_CONCURRENCY,
    async (check): Promise<{ id: string; hashes: OnDiskCheckHashes }> => {
      assertValidId(check.id, "check.id");
      const checkRelDir = `${CHECKS_DIR}/${check.id}`;
      const sourceNames = new Set<string>(check.declaredInputs);
      if (check.passage?.sourceFile) {
        sourceNames.add(check.passage.sourceFile);
      }
      if (check.lastRun) {
        for (const src of Object.keys(check.lastRun.inputHashes)) {
          sourceNames.add(src);
        }
      }

      const safeSourceNames: string[] = [];
      for (const src of sourceNames) {
        safeSourceNames.push(assertSafeRelativePath(src, `check("${check.id}") sourceFile`));
      }

      const sourceEntriesPromise = Promise.all(
        safeSourceNames.map(async (safeSrc): Promise<[string, string | undefined]> => {
          let pending = sourceHashMemo.get(safeSrc);
          if (pending === undefined) {
            pending = trySha256SafeProjectFileWithRoot(
              rootReal,
              `${SOURCES_DIR}/${safeSrc}`,
              `check("${check.id}").source("${safeSrc}")`,
            );
            sourceHashMemo.set(safeSrc, pending);
          }
          return [safeSrc, await pending];
        }),
      );

      let scriptHash: string | undefined;
      let paramsHash: string | undefined;
      let resultHash: string | undefined;
      let resultMatchesCached: boolean | undefined;
      let sourceEntries: Array<[string, string | undefined]>;

      if (check.kind === "data") {
        const scriptRel = check.scriptPath ?? `${checkRelDir}/${DEFAULT_SCRIPT_FILE}`;
        const paramsRel = check.paramsPath ?? `${checkRelDir}/${DEFAULT_PARAMS_FILE}`;
        const outRel = check.outDir ?? `${checkRelDir}/${DEFAULT_OUT_DIR}`;
        const resultRel = `${outRel}/${RESULT_FILE}`;

        const [resolvedSources, nextScriptHash, nextParamsHash, resultFile] = await Promise.all([
          sourceEntriesPromise,
          trySha256SafeProjectFileWithRoot(rootReal, scriptRel, `check("${check.id}").scriptPath`),
          trySha256SafeProjectFileWithRoot(rootReal, paramsRel, `check("${check.id}").paramsPath`),
          tryReadAndHashResultJsonSafeProjectFile(rootReal, resultRel, `check("${check.id}").resultPath`),
        ]);
        sourceEntries = resolvedSources;
        scriptHash = nextScriptHash;
        paramsHash = nextParamsHash;
        if (resultFile !== undefined) {
          resultHash = resultFile.hash;
          if (check.result !== undefined) {
            if (resultFile.parseError) {
              resultMatchesCached = false;
            } else {
              const normalizedCached = normalizeCheckResultPayload(check.result).payload;
              resultMatchesCached = deepCanonicalJsonEqual(resultFile.normalizedPayload, normalizedCached);
            }
          }
        }
      } else {
        sourceEntries = await sourceEntriesPromise;
      }

      const sourceHashes: Record<string, string | undefined> = {};
      for (const [safeSrc, hash] of sourceEntries) {
        sourceHashes[safeSrc] = hash;
      }

      return {
        id: check.id,
        hashes: {
          ...(scriptHash !== undefined ? { scriptHash } : {}),
          ...(paramsHash !== undefined ? { paramsHash } : {}),
          ...(resultHash !== undefined ? { resultHash } : {}),
          ...(resultMatchesCached !== undefined ? { resultMatchesCached } : {}),
          sourceHashes,
        },
      };
    },
  );

  const result: Record<string, OnDiskCheckHashes> = {};
  for (const item of hashedChecks) {
    result[item.id] = item.hashes;
  }
  return result;
}
