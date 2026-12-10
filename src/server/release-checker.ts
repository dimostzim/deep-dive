// Checks GitHub Releases for a newer version of Deep Dive, with a 15-minute cache,
// single-flight coalescing, and an authenticated `gh api` fallback for private repositories.

import { runShortCommand } from "../agent-programs/agent-process.ts";
import type { AppUpdateReport } from "../shared/api.ts";

export const DEFAULT_RELEASE_REPO = "dimostzim/deep-dive";
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;
const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/;

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  normalized: string;
}

export interface GitHubReleasePayload {
  tag_name?: unknown;
  html_url?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

export interface ReleaseFetchResult {
  status: number;
  payload?: GitHubReleasePayload;
}

export interface ReleaseCheckerOptions {
  currentVersion: string;
  repo?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** Injectable HTTP fetch for tests; defaults to public GitHub Releases API. */
  fetchPublicRelease?: (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<ReleaseFetchResult>;
  /** Injectable authenticated CLI fallback for private repos; defaults to `gh api`. */
  fetchGhRelease?: (endpoint: string, timeoutMs: number) => Promise<GitHubReleasePayload | undefined>;
}

/** Parses a strict three-part SemVer string (`1.2.3` or `v1.2.3`), rejecting prereleases and invalid strings. */
export function parseSemVer(raw: string): SemVer | undefined {
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (match === null) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  return { major, minor, patch, normalized: `${major}.${minor}.${patch}` };
}

/** Returns > 0 when `a > b`, < 0 when `a < b`, and 0 when equal. */
export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** Accepts only HTTPS GitHub release URLs belonging to the configured repository. */
export function isTrustedReleaseUrl(rawUrl: string, repo = DEFAULT_RELEASE_REPO): boolean {
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  const expectedPrefix = `/${repo}/releases/`;
  if (!parsed.pathname.startsWith(expectedPrefix) || parsed.pathname.includes("..")) return false;
  return true;
}

export function parseReleaseUpdate(currentVersion: string, payload: GitHubReleasePayload | undefined, checkedAt: string, repo = DEFAULT_RELEASE_REPO): AppUpdateReport {
  const noUpdate: AppUpdateReport = {
    currentVersion,
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: null,
    checkedAt,
  };
  if (payload === undefined || typeof payload !== "object" || payload === null) return noUpdate;
  if (payload.draft === true || payload.prerelease === true) return noUpdate;
  if (typeof payload.tag_name !== "string" || typeof payload.html_url !== "string") return noUpdate;
  const current = parseSemVer(currentVersion);
  const latest = parseSemVer(payload.tag_name);
  if (current === undefined || latest === undefined) return noUpdate;
  if (!isTrustedReleaseUrl(payload.html_url, repo)) return noUpdate;
  const updateAvailable = compareSemVer(latest, current) > 0;
  return {
    currentVersion: current.normalized,
    latestVersion: latest.normalized,
    updateAvailable,
    releaseUrl: updateAvailable ? payload.html_url : null,
    checkedAt,
  };
}

async function defaultFetchPublicRelease(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<ReleaseFetchResult> {
  const response = await fetch(url, { headers, signal, redirect: "follow" });
  if (!response.ok) return { status: response.status };
  const payload = (await response.json()) as GitHubReleasePayload;
  return { status: response.status, payload };
}

async function defaultFetchGhRelease(endpoint: string, timeoutMs: number): Promise<GitHubReleasePayload | undefined> {
  try {
    const result = await runShortCommand("GitHub CLI", "gh", ["api", endpoint], timeoutMs);
    if (result.exitCode !== 0) return undefined;
    const parsed = JSON.parse(result.stdout) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as GitHubReleasePayload) : undefined;
  } catch {
    return undefined;
  }
}

export interface ReleaseCheckerLike {
  check(): Promise<AppUpdateReport>;
  readCachedReleaseUrl(): string | null;
  close(): void;
}

export class ReleaseChecker implements ReleaseCheckerLike {
  private readonly currentVersion: string;
  private readonly repo: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly fetchPublicRelease: (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<ReleaseFetchResult>;
  private readonly fetchGhRelease: (endpoint: string, timeoutMs: number) => Promise<GitHubReleasePayload | undefined>;
  private cached: { report: AppUpdateReport; expiresAt: number } | undefined;
  private inFlight: Promise<AppUpdateReport> | undefined;
  private activeController: AbortController | undefined;
  private isClosed = false;

  constructor(options: ReleaseCheckerOptions) {
    this.currentVersion = options.currentVersion;
    this.repo = options.repo ?? DEFAULT_RELEASE_REPO;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.fetchPublicRelease = options.fetchPublicRelease ?? defaultFetchPublicRelease;
    this.fetchGhRelease = options.fetchGhRelease ?? defaultFetchGhRelease;
  }

  check(): Promise<AppUpdateReport> {
    if (this.cached !== undefined && this.now() < this.cached.expiresAt) {
      return Promise.resolve(this.cached.report);
    }
    if (this.inFlight !== undefined) return this.inFlight;
    const run = this.fetchLatest().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  readCachedReleaseUrl(): string | null {
    const url = this.cached?.report.releaseUrl ?? null;
    if (url === null || !isTrustedReleaseUrl(url, this.repo)) return null;
    return url;
  }

  close(): void {
    this.isClosed = true;
    this.activeController?.abort();
    this.activeController = undefined;
  }

  private async fetchLatest(): Promise<AppUpdateReport> {
    const checkedAt = new Date(this.now()).toISOString();
    const fallback: AppUpdateReport = {
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      checkedAt,
    };
    if (this.isClosed) return fallback;

    const endpoint = `repos/${this.repo}/releases/latest`;
    const apiUrl = `https://api.github.com/${endpoint}`;
    const controller = new AbortController();
    this.activeController = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let payload: GitHubReleasePayload | undefined;
    let shouldTryGh = false;
    try {
      const publicResult = await this.fetchPublicRelease(
        apiUrl,
        {
          Accept: "application/vnd.github+json",
          "User-Agent": `deep-dive/${this.currentVersion}`,
        },
        controller.signal,
      );
      if (publicResult.status >= 200 && publicResult.status < 300) {
        payload = publicResult.payload;
      } else if (publicResult.status === 401 || publicResult.status === 403 || publicResult.status === 404) {
        shouldTryGh = true;
      }
    } catch {
      // Offline, DNS failure, or timeout: stay quiet and return no-update.
    } finally {
      clearTimeout(timer);
      if (this.activeController === controller) this.activeController = undefined;
    }

    if (shouldTryGh && !this.isClosed) {
      payload = await this.fetchGhRelease(endpoint, this.timeoutMs);
    }

    const report = parseReleaseUpdate(this.currentVersion, payload, checkedAt, this.repo);
    if (!this.isClosed) {
      this.cached = { report, expiresAt: this.now() + this.cacheTtlMs };
    }
    return report;
  }
}

/** No-op release checker used in tests unless a test injects a real or fake ReleaseChecker. */
export class DisabledReleaseChecker implements ReleaseCheckerLike {
  private readonly currentVersion: string;

  constructor(currentVersion: string) {
    this.currentVersion = currentVersion;
  }

  check(): Promise<AppUpdateReport> {
    return Promise.resolve({
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      checkedAt: new Date().toISOString(),
    });
  }

  readCachedReleaseUrl(): string | null {
    return null;
  }

  close(): void {}
}
