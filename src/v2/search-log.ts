// Persistent web-search settings, blocked-source list, and search-attempt log for Deep Dive v2.
// Stored under <projectDir>/work/v2-search-state.json outside project.json so toggling web search
// does not invalidate Undo and Undo never removes user-blocked URLs or resurrects dead-end searches.

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveSafeProjectPath } from "./store.ts";
import type { RecommendedSourceRecord, SearchAttemptRecord } from "./types.ts";

export const SEARCH_STATE_REL_PATH = "work/v2-search-state.json";
export const MAX_SEARCH_ATTEMPTS = 50;
export const MAX_RECOMMENDED_SOURCES = 25;
const MAX_RECOMMENDATION_FOR_LABEL_LENGTH = 180;

export interface ProjectSearchState {
  schemaVersion: 1;
  allowWebSearch: boolean;
  lastAutoRecommendFingerprint?: string;
  blockedUrls: string[];
  blockedDois: string[];
  attempts: SearchAttemptRecord[];
  recommendedSources: RecommendedSourceRecord[];
}

export type RecommendedSourceInput = Omit<RecommendedSourceRecord, "id" | "discoveredAt"> & {
  id?: string;
  discoveredAt?: string;
};

export type SearchAttemptInput = Omit<SearchAttemptRecord, "id" | "attemptedAt"> & {
  id?: string;
  attemptedAt?: string;
};

export interface SourceBlockKey {
  url?: string;
  finalUrl?: string;
  doi?: string;
}

export interface SearchGapKey {
  targetClaimId?: string;
  query?: string;
  kind?: "papers" | "data" | "any";
}

const VALID_ATTEMPT_KINDS = new Set<SearchAttemptRecord["kind"]>(["papers", "data", "any"]);
const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/;
const DOI_HOST_PATTERN = /^(?:www\.)?(?:dx\.)?doi\.org$/i;
const searchStateLockQueues = new Map<string, Promise<void>>();

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLockKey(projectDir: string): string {
  const resolved = path.resolve(projectDir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export async function withSearchStateLock<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizeLockKey(projectDir);
  const previous = searchStateLockQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  searchStateLockQueues.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (searchStateLockQueues.get(key) === chained) {
      searchStateLockQueues.delete(key);
    }
  }
}

function defaultSearchState(): ProjectSearchState {
  return {
    schemaVersion: 1,
    allowWebSearch: false,
    blockedUrls: [],
    blockedDois: [],
    attempts: [],
    recommendedSources: [],
  };
}

/** Normalizes an http(s) URL by lowercasing scheme/host, stripping hash, and trimming trailing slashes. */
export function normalizeSourceUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
    return `${origin}${pathname}${parsed.search}`;
  } catch {
    return undefined;
  }
}

/** Normalizes a DOI case-insensitively, stripping `https://doi.org/`, `http://dx.doi.org/`, or `doi:` prefixes. */
export function normalizeDoi(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  let value = raw.trim().replace(/\u00AD/g, "");
  if (value === "") return undefined;
  value = value
    .replace(/^https?:\/\/(?:www\.)?(?:dx\.)?doi\.org\//i, "")
    .replace(/^(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "");
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep raw value when percent-encoding is malformed.
  }
  value = value.replace(/[.,;:!?)\]]+$/, "").trim().toLowerCase();
  return DOI_PATTERN.test(value) ? value : undefined;
}

function extractDoiFromUrl(rawUrl: string | undefined): string | undefined {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (!DOI_HOST_PATTERN.test(parsed.hostname)) return undefined;
    return normalizeDoi(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    return undefined;
  }
}

function normalizeQueryText(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

function cleanForLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact === "") return undefined;
  return compact.length > MAX_RECOMMENDATION_FOR_LABEL_LENGTH
    ? `${compact.slice(0, MAX_RECOMMENDATION_FOR_LABEL_LENGTH - 1).trimEnd()}…`
    : compact;
}

function sanitizeSearchAttempt(raw: unknown): SearchAttemptRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== "string" || raw.id.trim() === "") return undefined;
  if (typeof raw.query !== "string") return undefined;
  if (typeof raw.kind !== "string" || !VALID_ATTEMPT_KINDS.has(raw.kind as SearchAttemptRecord["kind"])) return undefined;
  if (typeof raw.attemptedAt !== "string" || raw.attemptedAt.trim() === "") return undefined;
  if (typeof raw.foundCount !== "number" || !Number.isFinite(raw.foundCount) || raw.foundCount < 0) return undefined;
  if (typeof raw.keptCount !== "number" || !Number.isFinite(raw.keptCount) || raw.keptCount < 0) return undefined;
  const sanitizedVersion =
    typeof raw.sanitizedVersion === "number" && Number.isFinite(raw.sanitizedVersion) && raw.sanitizedVersion >= 1
      ? Math.floor(raw.sanitizedVersion)
      : undefined;
  return {
    id: raw.id,
    query: raw.query,
    ...(typeof raw.targetClaimId === "string" && raw.targetClaimId.trim() !== "" ? { targetClaimId: raw.targetClaimId.trim() } : {}),
    kind: raw.kind as SearchAttemptRecord["kind"],
    attemptedAt: raw.attemptedAt,
    foundCount: Math.floor(raw.foundCount),
    keptCount: Math.floor(raw.keptCount),
    ...(typeof raw.note === "string" && raw.note.trim() !== "" ? { note: raw.note.trim() } : {}),
    ...(sanitizedVersion !== undefined ? { sanitizedVersion } : {}),
  };
}

function sanitizeRecommendedSource(raw: unknown): RecommendedSourceRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.id !== "string" || raw.id.trim() === "") return undefined;
  const normalizedUrl = normalizeSourceUrl(typeof raw.url === "string" ? raw.url : undefined);
  if (normalizedUrl === undefined) return undefined;
  const kind = raw.kind === "table" ? "table" : raw.kind === "paper" ? "paper" : undefined;
  if (kind === undefined) return undefined;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  if (title === "" || reason === "") return undefined;
  const discoveredAt =
    typeof raw.discoveredAt === "string" && raw.discoveredAt.trim() !== ""
      ? raw.discoveredAt.trim()
      : new Date().toISOString();
  let host = typeof raw.host === "string" && raw.host.trim() !== "" ? raw.host.trim() : undefined;
  if (host === undefined) {
    try {
      host = new URL(normalizedUrl).host.toLowerCase();
    } catch {
      // Ignore invalid host extraction.
    }
  }
  const doi = normalizeDoi(typeof raw.doi === "string" ? raw.doi : undefined);
  const accession =
    typeof raw.accession === "string" && raw.accession.trim() !== "" ? raw.accession.trim() : undefined;
  const targetClaimId =
    typeof raw.targetClaimId === "string" && raw.targetClaimId.trim() !== ""
      ? raw.targetClaimId.trim()
      : undefined;
  const forLabel = cleanForLabel(raw.forLabel);
  const fetchNote =
    typeof raw.fetchNote === "string" && raw.fetchNote.trim() !== "" ? raw.fetchNote.trim() : undefined;
  return {
    id: raw.id.trim(),
    url: normalizedUrl,
    kind,
    title,
    reason,
    ...(host !== undefined ? { host } : {}),
    ...(doi !== undefined ? { doi } : {}),
    ...(accession !== undefined ? { accession } : {}),
    ...(targetClaimId !== undefined ? { targetClaimId } : {}),
    ...(forLabel !== undefined ? { forLabel } : {}),
    ...(typeof raw.directFetchable === "boolean" ? { directFetchable: raw.directFetchable } : {}),
    ...(fetchNote !== undefined ? { fetchNote } : {}),
    discoveredAt,
  };
}

function normalizeSearchState(raw: unknown): ProjectSearchState {
  if (!isPlainObject(raw)) return defaultSearchState();
  const allowWebSearch = raw.allowWebSearch === true;
  const blockedUrls: string[] = [];
  const seenUrls = new Set<string>();
  if (Array.isArray(raw.blockedUrls)) {
    for (const item of raw.blockedUrls) {
      const normalized = normalizeSourceUrl(typeof item === "string" ? item : undefined);
      if (normalized !== undefined && !seenUrls.has(normalized)) {
        seenUrls.add(normalized);
        blockedUrls.push(normalized);
      }
    }
  }
  const blockedDois: string[] = [];
  const seenDois = new Set<string>();
  if (Array.isArray(raw.blockedDois)) {
    for (const item of raw.blockedDois) {
      const normalized = normalizeDoi(typeof item === "string" ? item : undefined);
      if (normalized !== undefined && !seenDois.has(normalized)) {
        seenDois.add(normalized);
        blockedDois.push(normalized);
      }
    }
  }
  const attempts: SearchAttemptRecord[] = [];
  if (Array.isArray(raw.attempts)) {
    for (const item of raw.attempts) {
      const sanitized = sanitizeSearchAttempt(item);
      if (sanitized !== undefined) attempts.push(sanitized);
    }
  }
  const recommendedSources: RecommendedSourceRecord[] = [];
  const seenRecUrls = new Set<string>();
  if (Array.isArray(raw.recommendedSources)) {
    for (const item of raw.recommendedSources) {
      const sanitized = sanitizeRecommendedSource(item);
      if (sanitized === undefined) continue;
      if (seenUrls.has(sanitized.url)) continue;
      if (sanitized.doi !== undefined && seenDois.has(sanitized.doi)) continue;
      if (seenRecUrls.has(sanitized.url)) continue;
      seenRecUrls.add(sanitized.url);
      recommendedSources.push(sanitized);
    }
  }
  const lastAutoRecommendFingerprint =
    typeof raw.lastAutoRecommendFingerprint === "string" && raw.lastAutoRecommendFingerprint.trim() !== ""
      ? raw.lastAutoRecommendFingerprint.trim()
      : undefined;
  return {
    schemaVersion: 1,
    allowWebSearch,
    ...(lastAutoRecommendFingerprint !== undefined ? { lastAutoRecommendFingerprint } : {}),
    blockedUrls,
    blockedDois,
    attempts: attempts.slice(-MAX_SEARCH_ATTEMPTS),
    recommendedSources: recommendedSources.slice(-MAX_RECOMMENDED_SOURCES),
  };
}

async function readSearchStateUnlocked(projectDir: string): Promise<ProjectSearchState> {
  let statePath: string;
  try {
    statePath = await resolveSafeProjectPath(projectDir, SEARCH_STATE_REL_PATH, SEARCH_STATE_REL_PATH);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) return defaultSearchState();
    throw err;
  }
  let rawText: string;
  try {
    rawText = await readFile(statePath, "utf8");
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) return defaultSearchState();
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return defaultSearchState();
  }
  return normalizeSearchState(parsed);
}

async function writeSearchStateAtomicUnlocked(projectDir: string, state: ProjectSearchState): Promise<void> {
  const statePath = await resolveSafeProjectPath(projectDir, SEARCH_STATE_REL_PATH, SEARCH_STATE_REL_PATH);
  await mkdir(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = JSON.stringify(state, null, 2) + "\n";
  try {
    await writeFile(tmpPath, payload, "utf8");
    await rename(tmpPath, statePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function readSearchState(projectDir: string): Promise<ProjectSearchState> {
  return readSearchStateUnlocked(projectDir);
}

export async function setAllowWebSearch(projectDir: string, allow: boolean): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    const updated: ProjectSearchState = {
      ...current,
      schemaVersion: 1,
      allowWebSearch: Boolean(allow),
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return updated;
  });
}

export async function setLastAutoRecommendFingerprint(
  projectDir: string,
  fingerprint: string | undefined,
): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    const trimmed = typeof fingerprint === "string" && fingerprint.trim() !== "" ? fingerprint.trim() : undefined;
    const { lastAutoRecommendFingerprint: _prev, ...rest } = current;
    const updated: ProjectSearchState = {
      ...rest,
      schemaVersion: 1,
      ...(trimmed !== undefined ? { lastAutoRecommendFingerprint: trimmed } : {}),
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return updated;
  });
}

export async function recordSearchAttempt(
  projectDir: string,
  attempt: SearchAttemptInput,
): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    const sanitizedVersion =
      typeof attempt.sanitizedVersion === "number" &&
      Number.isFinite(attempt.sanitizedVersion) &&
      attempt.sanitizedVersion >= 1
        ? Math.floor(attempt.sanitizedVersion)
        : undefined;
    const record: SearchAttemptRecord = {
      id: attempt.id !== undefined && attempt.id.trim() !== "" ? attempt.id.trim() : `srch-${randomBytes(4).toString("hex")}`,
      query: attempt.query,
      ...(attempt.targetClaimId !== undefined && attempt.targetClaimId.trim() !== ""
        ? { targetClaimId: attempt.targetClaimId.trim() }
        : {}),
      kind: attempt.kind,
      attemptedAt: attempt.attemptedAt ?? new Date().toISOString(),
      foundCount: Math.max(0, Math.floor(attempt.foundCount)),
      keptCount: Math.max(0, Math.floor(attempt.keptCount)),
      ...(attempt.note !== undefined && attempt.note.trim() !== "" ? { note: attempt.note.trim() } : {}),
      ...(sanitizedVersion !== undefined ? { sanitizedVersion } : {}),
    };
    const updated: ProjectSearchState = {
      ...current,
      schemaVersion: 1,
      attempts: [...current.attempts, record].slice(-MAX_SEARCH_ATTEMPTS),
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return updated;
  });
}

function collectNormalizedBlockKeys(entry: SourceBlockKey): { urls: string[]; dois: string[] } {
  const urls: string[] = [];
  const dois: string[] = [];
  for (const rawUrl of [entry.url, entry.finalUrl]) {
    const normalizedUrl = normalizeSourceUrl(rawUrl);
    if (normalizedUrl !== undefined) urls.push(normalizedUrl);
    const urlDoi = extractDoiFromUrl(rawUrl);
    if (urlDoi !== undefined) dois.push(urlDoi);
  }
  const normalizedDoi = normalizeDoi(entry.doi);
  if (normalizedDoi !== undefined) dois.push(normalizedDoi);
  return { urls, dois };
}

export async function addBlockedSourceUnlocked(
  projectDir: string,
  entry: SourceBlockKey,
): Promise<ProjectSearchState> {
  const current = await readSearchStateUnlocked(projectDir);
  const urlSet = new Set(current.blockedUrls);
  const doiSet = new Set(current.blockedDois);
  const { urls, dois } = collectNormalizedBlockKeys(entry);
  for (const url of urls) urlSet.add(url);
  for (const doi of dois) doiSet.add(doi);

  const updated: ProjectSearchState = {
    ...current,
    schemaVersion: 1,
    blockedUrls: [...urlSet],
    blockedDois: [...doiSet],
  };
  await writeSearchStateAtomicUnlocked(projectDir, updated);
  return updated;
}

export async function addBlockedSource(
  projectDir: string,
  entry: SourceBlockKey,
): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, () => addBlockedSourceUnlocked(projectDir, entry));
}

export async function removeBlockedSourceUnlocked(
  projectDir: string,
  entry: SourceBlockKey,
): Promise<ProjectSearchState> {
  const current = await readSearchStateUnlocked(projectDir);
  const { urls, dois } = collectNormalizedBlockKeys(entry);
  const removeUrls = new Set(urls);
  const removeDois = new Set(dois);
  const nextUrls = current.blockedUrls.filter((u) => !removeUrls.has(u));
  const nextDois = current.blockedDois.filter((d) => !removeDois.has(d));
  if (nextUrls.length === current.blockedUrls.length && nextDois.length === current.blockedDois.length) {
    return current;
  }
  const updated: ProjectSearchState = {
    ...current,
    schemaVersion: 1,
    blockedUrls: nextUrls,
    blockedDois: nextDois,
  };
  await writeSearchStateAtomicUnlocked(projectDir, updated);
  return updated;
}

export async function removeBlockedSource(
  projectDir: string,
  entry: SourceBlockKey,
): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, () => removeBlockedSourceUnlocked(projectDir, entry));
}

export function isSourceBlocked(state: ProjectSearchState, candidate: SourceBlockKey): boolean {
  const blockedUrlSet = new Set(
    state.blockedUrls.map((u) => normalizeSourceUrl(u)).filter((u): u is string => u !== undefined),
  );
  const blockedDoiSet = new Set(
    state.blockedDois.map((d) => normalizeDoi(d)).filter((d): d is string => d !== undefined),
  );

  for (const rawUrl of [candidate.url, candidate.finalUrl]) {
    const normalizedUrl = normalizeSourceUrl(rawUrl);
    if (normalizedUrl !== undefined && blockedUrlSet.has(normalizedUrl)) return true;
    const urlDoi = extractDoiFromUrl(rawUrl);
    if (urlDoi !== undefined && blockedDoiSet.has(urlDoi)) return true;
  }

  const normalizedDoi = normalizeDoi(candidate.doi);
  if (normalizedDoi !== undefined && blockedDoiSet.has(normalizedDoi)) return true;
  return false;
}

function isAttemptKindCovering(attemptKind: SearchAttemptRecord["kind"], requestedKind?: "papers" | "data" | "any"): boolean {
  if (requestedKind === undefined) return true;
  if (attemptKind === "any") return true;
  return attemptKind === requestedKind;
}

export function hasAttemptedSearchGap(state: ProjectSearchState, key: SearchGapKey): boolean {
  const targetClaimId = key.targetClaimId?.trim() || undefined;
  const normalizedQuery = key.query !== undefined && key.query.trim() !== "" ? normalizeQueryText(key.query) : undefined;
  if (targetClaimId === undefined && normalizedQuery === undefined) return false;

  return state.attempts.some((attempt) => {
    if (!isAttemptKindCovering(attempt.kind, key.kind)) return false;
    if (targetClaimId !== undefined && normalizedQuery !== undefined) {
      return attempt.targetClaimId === targetClaimId && normalizeQueryText(attempt.query) === normalizedQuery;
    }
    if (targetClaimId !== undefined) {
      return attempt.targetClaimId === targetClaimId;
    }
    return normalizeQueryText(attempt.query) === normalizedQuery;
  });
}

export async function upsertRecommendedSources(
  projectDir: string,
  entries: readonly RecommendedSourceInput[],
): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    if (entries.length === 0) return current;
    const now = new Date().toISOString();
    const byUrl = new Map<string, RecommendedSourceRecord>();
    for (const existing of current.recommendedSources) {
      byUrl.set(existing.url, existing);
    }
    let changed = false;
    for (const entry of entries) {
      const normalizedUrl = normalizeSourceUrl(entry.url);
      if (normalizedUrl === undefined) continue;
      const doi = normalizeDoi(entry.doi) ?? extractDoiFromUrl(normalizedUrl);
      if (isSourceBlocked(current, { url: normalizedUrl, doi })) continue;
      const title = entry.title.trim();
      const reason = entry.reason.trim();
      if (title === "" || reason === "") continue;
      let host = entry.host?.trim();
      if (!host) {
        try {
          host = new URL(normalizedUrl).host.toLowerCase();
        } catch {
          host = undefined;
        }
      }
      const existing = byUrl.get(normalizedUrl);
      const nextRecord: RecommendedSourceRecord = {
        id: existing?.id ?? (entry.id?.trim() || `rec-${randomBytes(4).toString("hex")}`),
        url: normalizedUrl,
        kind: entry.kind,
        title,
        reason,
        ...(host !== undefined ? { host } : {}),
        ...(doi !== undefined ? { doi } : {}),
        ...(entry.accession !== undefined && entry.accession.trim() !== ""
          ? { accession: entry.accession.trim() }
          : {}),
        ...(entry.targetClaimId !== undefined && entry.targetClaimId.trim() !== ""
          ? { targetClaimId: entry.targetClaimId.trim() }
          : existing?.targetClaimId !== undefined
            ? { targetClaimId: existing.targetClaimId }
            : {}),
        ...(() => {
          const nextForLabel = cleanForLabel(entry.forLabel) ?? existing?.forLabel;
          return nextForLabel !== undefined ? { forLabel: nextForLabel } : {};
        })(),
        ...(entry.directFetchable !== undefined
          ? { directFetchable: entry.directFetchable }
          : existing?.directFetchable !== undefined
            ? { directFetchable: existing.directFetchable }
            : {}),
        ...(entry.fetchNote !== undefined && entry.fetchNote.trim() !== ""
          ? { fetchNote: entry.fetchNote.trim() }
          : existing?.fetchNote !== undefined
            ? { fetchNote: existing.fetchNote }
            : {}),
        discoveredAt: existing?.discoveredAt ?? entry.discoveredAt ?? now,
      };
      byUrl.set(normalizedUrl, nextRecord);
      changed = true;
    }
    if (!changed) return current;
    const updated: ProjectSearchState = {
      ...current,
      schemaVersion: 1,
      recommendedSources: Array.from(byUrl.values()).slice(-MAX_RECOMMENDED_SOURCES),
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return updated;
  });
}

export async function removeRecommendedSource(
  projectDir: string,
  recommendationId: string,
): Promise<{ state: ProjectSearchState; removed?: RecommendedSourceRecord }> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    const target = current.recommendedSources.find((r) => r.id === recommendationId);
    if (target === undefined) return { state: current };
    const updated: ProjectSearchState = {
      ...current,
      schemaVersion: 1,
      recommendedSources: current.recommendedSources.filter((r) => r.id !== recommendationId),
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return { state: updated, removed: target };
  });
}

export async function dismissRecommendedSource(
  projectDir: string,
  recommendationId: string,
): Promise<{ state: ProjectSearchState; dismissed?: RecommendedSourceRecord }> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    const target = current.recommendedSources.find((r) => r.id === recommendationId);
    if (target === undefined) return { state: current };
    const { urls, dois } = collectNormalizedBlockKeys({ url: target.url, doi: target.doi });
    const blockedUrlSet = new Set(current.blockedUrls);
    const blockedDoiSet = new Set(current.blockedDois);
    for (const u of urls) blockedUrlSet.add(u);
    for (const d of dois) blockedDoiSet.add(d);
    const updated: ProjectSearchState = {
      ...current,
      schemaVersion: 1,
      blockedUrls: Array.from(blockedUrlSet),
      blockedDois: Array.from(blockedDoiSet),
      recommendedSources: current.recommendedSources.filter((r) => r.id !== recommendationId),
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return { state: updated, dismissed: target };
  });
}

export async function markRecommendedSourceUnfetchable(
  projectDir: string,
  recommendationId: string,
  fetchNote: string,
): Promise<ProjectSearchState> {
  return withSearchStateLock(projectDir, async () => {
    const current = await readSearchStateUnlocked(projectDir);
    let changed = false;
    const nextRecs = current.recommendedSources.map((rec) => {
      if (rec.id !== recommendationId) return rec;
      changed = true;
      return { ...rec, directFetchable: false, fetchNote: fetchNote.trim() };
    });
    if (!changed) return current;
    const updated: ProjectSearchState = {
      ...current,
      schemaVersion: 1,
      recommendedSources: nextRecs,
    };
    await writeSearchStateAtomicUnlocked(projectDir, updated);
    return updated;
  });
}
