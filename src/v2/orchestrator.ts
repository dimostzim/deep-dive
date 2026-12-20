import { isValidId } from "./store.ts";

export const MAX_PARALLEL_WORKSTREAMS = 4;
export const MIN_PARALLEL_WORKSTREAMS = 2;
export const MAX_CONCURRENT_WORKERS = 3;

export type V2WorkstreamKind = "data" | "papers" | "mixed";
export type V2WorkstreamSpeed = "fast" | "medium";

export interface V2WorkstreamSpec {
  id: string;
  title: string;
  goal: string;
  kind: V2WorkstreamKind;
  estimatedSpeed: V2WorkstreamSpeed;
}

export type OrchestratorPlanParseResult =
  | { kind: "plan"; workstreams: V2WorkstreamSpec[] }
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

    valid.push({ id, title, goal, kind, estimatedSpeed });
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

/**
 * Runs an async worker function across `items` with bounded concurrency, preserving
 * output order and skipping queued items once `signal` is aborted.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options?: { signal?: AbortSignal; onSkipped?: (item: T, index: number) => R },
): Promise<Array<PromiseSettledResult<R>>> {
  const limit = Math.max(1, Math.min(maxConcurrency, items.length || 1));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;

  async function loop(): Promise<void> {
    while (true) {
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
      try {
        const value = await worker(item, idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const runners = Array.from({ length: limit }, () => loop());
  await Promise.all(runners);
  return results;
}
