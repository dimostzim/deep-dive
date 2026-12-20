import { isValidId } from "./store.ts";
import type { PlannedTestRole } from "./types.ts";

export const MAX_PARALLEL_WORKSTREAMS = 10;
export const MIN_PARALLEL_WORKSTREAMS = 2;
export const MAX_CONCURRENT_WORKERS = 8;

const VALID_WORKSTREAM_ROLES: ReadonlySet<string> = new Set<PlannedTestRole>(["primary", "control", "break-it"]);

export type V2WorkstreamKind = "data" | "papers" | "mixed";
export type V2WorkstreamSpeed = "fast" | "medium";

export interface V2WorkstreamSpec {
  id: string;
  title: string;
  goal: string;
  kind: V2WorkstreamKind;
  estimatedSpeed: V2WorkstreamSpeed;
  role?: PlannedTestRole;
}

export type OrchestratorPlanParseResult =
  | { kind: "plan"; workstreams: V2WorkstreamSpec[] }
  | { kind: "single-worker" }
  | { kind: "direct-proposal" }
  | { kind: "fallback"; reason: string };

const MAX_TITLE_CHARS = 80;
const MAX_GOAL_CHARS = 320;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeWorkstreamId(raw: unknown, fallbackIndex: number, used: Set<string>): string {
  const base =
    typeof raw === "string"
      ? raw
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 40)
      : "";
  const candidate = base !== "" && isValidId(base) ? base : `worker-${fallbackIndex + 1}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const next = `${candidate.slice(0, 36)}-${suffix}`;
    if (!used.has(next) && isValidId(next)) {
      used.add(next);
      return next;
    }
  }
  const unique = `worker-${fallbackIndex + 1}-${used.size + 1}`;
  used.add(unique);
  return unique;
}

function normalizeWorkstreamKind(raw: unknown, hasTabularSources: boolean): V2WorkstreamKind {
  if (!hasTabularSources) {
    return "papers";
  }
  if (raw === "data" || raw === "papers" || raw === "mixed") {
    return raw;
  }
  return "mixed";
}

function normalizeWorkstreamSpeed(raw: unknown): V2WorkstreamSpeed {
  return raw === "fast" ? "fast" : "medium";
}

/**
 * Parses and validates an orchestrator planning `proposal.json` payload.
 *
 * - Returns `{ kind: "plan", workstreams }` when 2–4 valid non-overlapping workstreams are present.
 * - Returns `{ kind: "direct-proposal" }` when the agent returned normal `checks`/`changes`
 *   directly without `workstreams` (keeping single-turn fallback and existing fakes fast).
 * - Returns `{ kind: "fallback" }` otherwise so the runner falls back to standard single-agent intake.
 */
export function parseOrchestratorPlan(
  raw: unknown,
  options: { hasTabularSources: boolean },
): OrchestratorPlanParseResult {
  if (!isPlainObject(raw)) {
    return { kind: "fallback", reason: "Orchestrator output was not a JSON object." };
  }

  if (raw.singleWorker === true) {
    return { kind: "single-worker" };
  }

  const rawWorkstreams = raw.workstreams;
  if (!Array.isArray(rawWorkstreams)) {
    const hasChecks = Array.isArray(raw.checks) && raw.checks.length > 0;
    const hasChanges = Array.isArray(raw.changes) && raw.changes.length > 0;
    if (hasChecks || hasChanges) {
      return { kind: "direct-proposal" };
    }
    return { kind: "fallback", reason: "Orchestrator returned no workstreams array." };
  }

  const usedIds = new Set<string>();
  const seenTitles = new Set<string>();
  const valid: V2WorkstreamSpec[] = [];

  for (let i = 0; i < rawWorkstreams.length && valid.length < MAX_PARALLEL_WORKSTREAMS; i += 1) {
    const entry = rawWorkstreams[i];
    if (!isPlainObject(entry)) continue;
    const rawTitle = typeof entry.title === "string" ? entry.title.trim().replace(/\s+/g, " ") : "";
    const rawGoal = typeof entry.goal === "string" ? entry.goal.trim().replace(/\s+/g, " ") : "";
    if (rawTitle === "" || rawGoal === "") continue;
    if (rawTitle.includes("{{") || rawGoal.includes("{{")) continue;

    const title = rawTitle.slice(0, MAX_TITLE_CHARS);
    const titleKey = title.toLowerCase();
    if (seenTitles.has(titleKey)) continue;
    seenTitles.add(titleKey);

    const goal = rawGoal.slice(0, MAX_GOAL_CHARS);
    const id = sanitizeWorkstreamId(entry.id, i, usedIds);
    const kind = normalizeWorkstreamKind(entry.kind, options.hasTabularSources);
    const estimatedSpeed = normalizeWorkstreamSpeed(entry.estimatedSpeed);
    const role =
      typeof entry.role === "string" && VALID_WORKSTREAM_ROLES.has(entry.role)
        ? (entry.role as PlannedTestRole)
        : undefined;

    valid.push({ id, title, goal, kind, estimatedSpeed, ...(role !== undefined ? { role } : {}) });
  }

  if (valid.length < MIN_PARALLEL_WORKSTREAMS) {
    const hasChecks = Array.isArray(raw.checks) && raw.checks.length > 0;
    const hasChanges = Array.isArray(raw.changes) && raw.changes.length > 0;
    if (hasChecks || hasChanges) {
      return { kind: "direct-proposal" };
    }
    return {
      kind: "fallback",
      reason: `Orchestrator returned ${valid.length} valid workstream(s); need at least ${MIN_PARALLEL_WORKSTREAMS}.`,
    };
  }

  // Order fast workstreams first so quick findings land on screen earliest.
  valid.sort((a, b) => {
    if (a.estimatedSpeed === b.estimatedSpeed) return 0;
    return a.estimatedSpeed === "fast" ? -1 : 1;
  });

  return { kind: "plan", workstreams: valid };
}

const RATE_LIMIT_PATTERN =
  /\b(?:429|rate[\s_-]*limit(?:ed|ing)?|too\s+many\s+requests|quota(?:\s+exceeded|\s+burst)?|overloaded|throttl(?:ed|ing)|capacity\s+exceeded)\b/i;

export function isRateLimitError(error: unknown): boolean {
  if (typeof error === "string") {
    return RATE_LIMIT_PATTERN.test(error);
  }
  if (error instanceof Error) {
    return RATE_LIMIT_PATTERN.test(error.message);
  }
  if (isPlainObject(error)) {
    if (error.status === 429 || error.statusCode === 429) return true;
    if (typeof error.message === "string" && RATE_LIMIT_PATTERN.test(error.message)) return true;
    if (typeof error.error === "string" && RATE_LIMIT_PATTERN.test(error.error)) return true;
  }
  return false;
}

/**
 * Runs an async worker function across `items` with bounded concurrency, preserving
 * output order, skipping queued items once `signal` is aborted, and dynamically
 * throttling effective concurrency (halving down to floor 2) on rate-limit errors.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options?: {
    signal?: AbortSignal;
    onSkipped?: (item: T, index: number) => R;
    minConcurrency?: number;
    isRateLimitResult?: (value: R) => boolean;
  },
): Promise<Array<PromiseSettledResult<R>>> {
  const limit = Math.max(1, Math.min(maxConcurrency, items.length || 1));
  const floor = Math.max(1, Math.min(limit, options?.minConcurrency ?? 2));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let effectiveLimit = limit;
  let activeCount = 0;
  let cursor = 0;
  const waiters: Array<() => void> = [];

  const notifyWaiters = (): void => {
    while (waiters.length > 0) {
      waiters.shift()!();
    }
  };

  const throttleOnRateLimit = (): void => {
    if (effectiveLimit > floor) {
      effectiveLimit = Math.max(floor, Math.floor(effectiveLimit / 2));
    }
  };

  const onAbort = () => {
    notifyWaiters();
  };
  if (options?.signal && !options.signal.aborted) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  async function loop(): Promise<void> {
    while (true) {
      while (activeCount >= effectiveLimit && !options?.signal?.aborted && cursor < items.length) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      const item = items[idx]!;
      if (options?.signal?.aborted) {
        if (options.onSkipped !== undefined) {
          results[idx] = { status: "fulfilled", value: options.onSkipped(item, idx) };
        } else {
          results[idx] = { status: "rejected", reason: new Error("Aborted before start") };
        }
        continue;
      }
      activeCount += 1;
      try {
        const value = await worker(item, idx);
        if (options?.isRateLimitResult?.(value)) {
          throttleOnRateLimit();
        }
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        if (isRateLimitError(reason)) {
          throttleOnRateLimit();
        }
        results[idx] = { status: "rejected", reason };
      } finally {
        activeCount -= 1;
        notifyWaiters();
      }
    }
  }

  try {
    const runners = Array.from({ length: limit }, () => loop());
    await Promise.all(runners);
    return results;
  } finally {
    if (options?.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}
