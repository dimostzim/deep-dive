// Scoped Autopilot Controller with hard wall-clock deadlines, run budgets,
// quota checks, cross-provider Break-It, and before/after briefing diffs (Ticket 08).

import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { V2AgentRunner, V2LaunchedRun } from "./agent-runner.ts";
import type {
  V2AutopilotConfig,
  V2AutopilotScope,
  V2AutopilotStatus,
  V2AutopilotStopWhen,
} from "./api-types.ts";
import { evaluateProject } from "./evaluator.ts";
import { assertValidId, readOnDiskCheckHashes, readProject } from "./store.ts";
import { computeBriefingDiff } from "./tracked-changes.ts";
import type { EvaluatedClaim, EvaluatedProject } from "./types.ts";

export const MIN_AUTOPILOT_DURATION_MS = 1_000;
export const MAX_AUTOPILOT_DURATION_MS = 12 * 3_600_000;
export const MIN_AUTOPILOT_RUNS = 1;
export const MAX_AUTOPILOT_RUNS = 50;
export const STOP_TEARDOWN_TIMEOUT_MS = 5_000;
const MAX_CONSECUTIVE_ERRORS = 2;

const VALID_STOP_WHEN: ReadonlySet<string> = new Set<V2AutopilotStopWhen>([
  "separated",
  "data-insufficient",
  "budget",
]);

const NARROW_MODEL_MARKERS = [
  "opus",
  "sonnet",
  "haiku",
  "spark",
  "mini",
  "nano",
  "flash",
  "pro",
  "lite",
  "ultra",
  "o1",
  "o3",
  "o4",
] as const;

const BROAD_FAMILY_MARKERS = ["claude", "gpt", "codex", "gemini"] as const;

export interface AutopilotLimitsWindow {
  id?: string;
  label?: string;
  group?: string;
  model?: string;
  disabled?: boolean;
  remainingPercent?: number | null;
}

export interface AutopilotLimitsProvider {
  agentProgram?: string;
  name?: string;
  status: string;
  windows?: AutopilotLimitsWindow[];
  buckets?: AutopilotLimitsWindow[];
}

export interface AutopilotLimitsSnapshot {
  providers: AutopilotLimitsProvider[];
}

export interface AutopilotLimitsCache {
  readSnapshot?(): Promise<AutopilotLimitsSnapshot>;
  getSnapshot?(options?: { forceRefresh?: boolean }): Promise<AutopilotLimitsSnapshot>;
}

export interface V2AutopilotControllerOptions {
  agentRunner: V2AgentRunner;
  limitsCache?: AutopilotLimitsCache;
  now?: () => number;
  stopTeardownTimeoutMs?: number;
}

type PlannedAction =
  | { kind: "intake"; key: "intake"; label: string }
  | { kind: "break-it"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "discriminate"; claim: EvaluatedClaim; key: string; label: string }
  | { kind: "literature"; claim: EvaluatedClaim; key: string; label: string };

export type CompetingOutcome =
  | "no-competing-groups"
  | "unresolved"
  | "none-survived"
  | "one-supported-survivor"
  | "not-separable";

interface ActiveAutopilotSession {
  projectId: string;
  projectDir: string;
  config: V2AutopilotConfig;
  status: V2AutopilotStatus;
  abortController: AbortController;
  stopReason: string | undefined;
  activeRun: V2LaunchedRun | undefined;
  teardownRun: V2LaunchedRun | undefined;
  teardownPromise: Promise<void> | undefined;
  teardownFailed: boolean;
  cleared: boolean;
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  abortPromise: Promise<void>;
  completion: Promise<V2AutopilotStatus>;
  resolveCompletion: (status: V2AutopilotStatus) => void;
}

class SessionAbortedError extends Error {
  constructor(message = "Autopilot session aborted") {
    super(message);
    this.name = "SessionAbortedError";
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new SessionAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SessionAbortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function extractMarkerTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((t) => t.length > 0);
  return new Set(tokens);
}

function bucketAppliesToModel(
  bucket: AutopilotLimitsWindow,
  providerName: string,
  modelName: string,
): boolean {
  if (bucket.disabled === true) return false;
  if (typeof bucket.remainingPercent !== "number") return false;

  const modelLower = modelName.trim().toLowerCase();
  const modelTokens = extractMarkerTokens(`${providerName} ${modelName}`);

  if (typeof bucket.model === "string" && bucket.model.trim().length > 0) {
    const bucketModel = bucket.model.trim().toLowerCase();
    return bucketModel === modelLower || modelLower.includes(bucketModel) || bucketModel.includes(modelLower);
  }

  const descriptor = [bucket.group, bucket.label, bucket.id]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
  if (descriptor.length === 0) {
    // Provider-wide bucket with no model/family metadata always applies.
    return true;
  }

  const descriptorTokens = extractMarkerTokens(descriptor);
  const narrowInBucket = NARROW_MODEL_MARKERS.filter((m) => descriptorTokens.has(m));
  if (narrowInBucket.length > 0) {
    return narrowInBucket.some((m) => modelTokens.has(m));
  }

  const broadInBucket = BROAD_FAMILY_MARKERS.filter((m) => descriptorTokens.has(m));
  if (broadInBucket.length > 0) {
    return broadInBucket.some((m) => modelTokens.has(m));
  }

  // Provider-wide window (e.g. "5h", "7d", "Weekly") with no model-specific qualifier applies to all models.
  return true;
}

function validateAutopilotConfig(config: V2AutopilotConfig): void {
  if (
    typeof config.maxDurationMs !== "number" ||
    !Number.isFinite(config.maxDurationMs) ||
    config.maxDurationMs < MIN_AUTOPILOT_DURATION_MS ||
    config.maxDurationMs > MAX_AUTOPILOT_DURATION_MS
  ) {
    throw new Error(
      `Invalid autopilot maxDurationMs (${String(config.maxDurationMs)}): must be between ${MIN_AUTOPILOT_DURATION_MS} and ${MAX_AUTOPILOT_DURATION_MS}`,
    );
  }
  if (
    typeof config.maxRuns !== "number" ||
    !Number.isInteger(config.maxRuns) ||
    config.maxRuns < MIN_AUTOPILOT_RUNS ||
    config.maxRuns > MAX_AUTOPILOT_RUNS
  ) {
    throw new Error(
      `Invalid autopilot maxRuns (${String(config.maxRuns)}): must be an integer between ${MIN_AUTOPILOT_RUNS} and ${MAX_AUTOPILOT_RUNS}`,
    );
  }
  if (typeof config.scope !== "string") {
    throw new Error(`Invalid autopilot scope: "${String(config.scope)}"`);
  }
  if (config.scope !== "all" && config.scope !== "break-it" && config.scope !== "literature") {
    if (!config.scope.startsWith("claim:")) {
      throw new Error(`Invalid autopilot scope: "${config.scope}"`);
    }
    const targetClaimId = config.scope.slice("claim:".length);
    assertValidId(targetClaimId, "autopilot scope claimId");
  }
  if (typeof config.stopWhen !== "string" || !VALID_STOP_WHEN.has(config.stopWhen)) {
    throw new Error(`Invalid autopilot stopWhen: "${String(config.stopWhen)}"`);
  }
}

function hasCompletedBreakItCheck(evaluatedClaim: EvaluatedClaim, evaluatedProject: EvaluatedProject): boolean {
  for (const link of evaluatedClaim.claim.evidence) {
    if (link.role !== "break-it") continue;
    const check = Object.hasOwn(evaluatedProject.project.checks, link.checkId)
      ? evaluatedProject.project.checks[link.checkId]
      : undefined;
    if (!check) continue;
    if (check.verdict === "failed" || check.verdict === "stale") continue;
    const freshness = Object.hasOwn(evaluatedProject.checkFreshness, check.id)
      ? evaluatedProject.checkFreshness[check.id]
      : undefined;
    if (freshness?.isStale) continue;
    return true;
  }
  return false;
}

function areObservedClaimsChecked(evaluated: EvaluatedProject, scope: V2AutopilotScope): boolean {
  const scopedClaimId = scope.startsWith("claim:") ? scope.slice("claim:".length) : undefined;
  const scopedGroupId =
    scopedClaimId !== undefined
      ? evaluated.claims.find((c) => c.claim.id === scopedClaimId)?.claim.competingGroupId
      : undefined;
  return evaluated.claims
    .filter((c) => {
      if (c.primaryStatus !== "observed") return false;
      if (scopedClaimId === undefined) return true;
      return c.claim.id === scopedClaimId || (scopedGroupId !== undefined && c.claim.competingGroupId === scopedGroupId);
    })
    .every((c) => hasCompletedBreakItCheck(c, evaluated));
}

function hasCompetingGroups(evaluated: EvaluatedProject): boolean {
  const counts = new Map<string, number>();
  for (const item of evaluated.claims) {
    const groupId = item.claim.competingGroupId;
    if (!groupId) continue;
    counts.set(groupId, (counts.get(groupId) ?? 0) + 1);
  }
  for (const count of counts.values()) {
    if (count >= 2) return true;
  }
  return false;
}

export function classifyCompetingOutcome(evaluated: EvaluatedProject): CompetingOutcome {
  const groups = new Map<string, EvaluatedClaim[]>();
  for (const item of evaluated.claims) {
    const groupId = item.claim.competingGroupId;
    if (!groupId) continue;
    const list = groups.get(groupId);
    if (list) {
      list.push(item);
    } else {
      groups.set(groupId, [item]);
    }
  }

  let competingGroupCount = 0;
  let anyUnresolved = false;
  let anyNoneSurvived = false;
  let allOneSupported = true;

  for (const members of groups.values()) {
    if (members.length < 2) continue;
    competingGroupCount += 1;
    const alive = members.filter((c) => !c.predicates.D);
    const supportedAlive = alive.filter((c) => c.predicates.S);
    if (alive.length >= 2) {
      anyUnresolved = true;
    } else if (alive.length === 0) {
      anyNoneSurvived = true;
    }
    if (!(alive.length === 1 && supportedAlive.length === 1)) {
      allOneSupported = false;
    }
  }

  if (competingGroupCount === 0) return "no-competing-groups";
  if (anyUnresolved) return "unresolved";
  if (anyNoneSurvived) return "none-survived";
  if (allOneSupported) return "one-supported-survivor";
  return "not-separable";
}

function pickNextAction(
  evaluated: EvaluatedProject,
  scope: V2AutopilotScope,
  attemptedKeys: ReadonlySet<string>,
): PlannedAction | null {
  const pickBreakIt = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (hasCompletedBreakItCheck(claim, evaluated)) continue;
      const key = `break-it:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "break-it", claim, key, label: `Break-It on ${claim.claim.id}` };
    }
    return null;
  };

  const pickDiscriminating = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (!claim.isCompeting) continue;
      const groupKey = claim.claim.competingGroupId ?? claim.claim.id;
      const key = `discriminate:${groupKey}`;
      if (attemptedKeys.has(key)) continue;
      return {
        kind: "discriminate",
        claim,
        key,
        label: `Discriminating check for competing group ${groupKey}`,
      };
    }
    return null;
  };

  const pickLiterature = (candidates: readonly EvaluatedClaim[]): PlannedAction | null => {
    for (const claim of candidates) {
      if (claim.primaryStatus === "contradicted") continue;
      if (!claim.hasUnknownIndependence && claim.predicates.K >= 2) continue;
      const key = `literature:${claim.claim.id}`;
      if (attemptedKeys.has(key)) continue;
      return { kind: "literature", claim, key, label: `Literature check on ${claim.claim.id}` };
    }
    return null;
  };

  if (scope.startsWith("claim:")) {
    const targetClaimId = scope.slice("claim:".length);
    const target = evaluated.claims.find((c) => c.claim.id === targetClaimId);
    if (!target) return null;
    if (target.primaryStatus === "observed" || target.primaryStatus === "untested") {
      const breakIt = pickBreakIt([target]);
      if (breakIt) return breakIt;
    }
    const disc = pickDiscriminating([target]);
    if (disc) return disc;
    const lit = pickLiterature([target]);
    if (lit) return lit;
    return null;
  }

  if (scope === "break-it") {
    const observed = evaluated.claims.filter((c) => c.primaryStatus === "observed");
    const untested = evaluated.claims.filter((c) => c.primaryStatus === "untested");
    return pickBreakIt(observed) ?? pickBreakIt(untested);
  }

  if (scope === "literature") {
    return pickLiterature(evaluated.claims);
  }

  // scope === "all": Break-It on unchallenged observed claims -> discriminating check on competing claims -> literature on single-source claims -> Break-It on untested claims.
  const observed = evaluated.claims.filter((c) => c.primaryStatus === "observed");
  const untested = evaluated.claims.filter((c) => c.primaryStatus === "untested");
  return (
    pickBreakIt(observed) ??
    pickDiscriminating(evaluated.claims) ??
    pickLiterature(evaluated.claims) ??
    pickBreakIt(untested)
  );
}

function idleStatus(): V2AutopilotStatus {
  return {
    isRunning: false,
    runsCompleted: 0,
    maxRuns: 0,
  };
}

export class V2AutopilotController extends EventEmitter {
  private readonly agentRunner: V2AgentRunner;
  private readonly limitsCache: AutopilotLimitsCache | undefined;
  private readonly now: () => number;
  private readonly stopTeardownTimeoutMs: number;
  private readonly activeSessions = new Map<string, ActiveAutopilotSession>();
  private readonly lastStatusByProject = new Map<string, V2AutopilotStatus>();

  constructor(options: V2AutopilotControllerOptions) {
    super();
    this.agentRunner = options.agentRunner;
    this.limitsCache = options.limitsCache;
    this.now = options.now ?? (() => Date.now());
    this.stopTeardownTimeoutMs = options.stopTeardownTimeoutMs ?? STOP_TEARDOWN_TIMEOUT_MS;
  }

  readStatus(projectId: string): V2AutopilotStatus {
    const active = this.activeSessions.get(projectId);
    if (active) {
      return { ...active.status };
    }
    const stored = this.lastStatusByProject.get(projectId);
    return stored ? { ...stored } : idleStatus();
  }

  async waitForCompletion(projectId: string): Promise<V2AutopilotStatus> {
    const active = this.activeSessions.get(projectId);
    if (active) {
      return active.completion;
    }
    return this.readStatus(projectId);
  }

  clearProject(projectId: string): void {
    const active = this.activeSessions.get(projectId);
    if (active) {
      active.cleared = true;
    }
    this.lastStatusByProject.delete(projectId);
  }

  private teardownActiveRun(session: ActiveAutopilotSession): Promise<void> {
    const running = session.activeRun;
    if (!running) {
      return session.teardownPromise ?? Promise.resolve();
    }
    if (session.teardownPromise !== undefined && session.teardownRun === running) {
      return session.teardownPromise;
    }

    session.teardownRun = running;
    const teardown = (async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          running.stop().then(
            () => ({ kind: "ok" as const }),
            () => ({ kind: "rejected" as const }),
          ),
          new Promise<{ kind: "timeout" }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: "timeout" }), this.stopTeardownTimeoutMs);
            timer.unref?.();
          }),
        ]);
        if (result.kind === "rejected" || result.kind === "timeout") {
          session.teardownFailed = true;
          session.stopReason = "teardown-failed";
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();

    session.teardownPromise = teardown;
    return teardown;
  }

  private signalSessionAbort(session: ActiveAutopilotSession, reason: string, stepLabel: string): void {
    if (!session.abortController.signal.aborted) {
      session.stopReason = session.stopReason ?? reason;
      session.status.currentStep = stepLabel;
      // Signal abort synchronously BEFORE starting teardown so every in-flight check/lookup aborts immediately.
      session.abortController.abort(reason);
      this.emit("changed", session.projectId);
    }
  }

  async start(projectId: string, projectDir: string, config: V2AutopilotConfig): Promise<V2AutopilotStatus> {
    if (this.activeSessions.has(projectId)) {
      throw new Error(`Autopilot is already running for project "${projectId}"`);
    }
    validateAutopilotConfig(config);

    const runId = `ap-${randomBytes(4).toString("hex")}`;
    const startedAtMs = this.now();
    const deadlineMs = startedAtMs + config.maxDurationMs;

    const abortController = new AbortController();
    const abortPromise = new Promise<void>((resolve) => {
      if (abortController.signal.aborted) {
        resolve();
      } else {
        abortController.signal.addEventListener("abort", () => resolve(), { once: true });
      }
    });

    let resolveCompletion!: (status: V2AutopilotStatus) => void;
    const completion = new Promise<V2AutopilotStatus>((resolve) => {
      resolveCompletion = resolve;
    });

    const status: V2AutopilotStatus = {
      isRunning: true,
      runId,
      scope: config.scope,
      startedAt: new Date(startedAtMs).toISOString(),
      deadlineAt: new Date(deadlineMs).toISOString(),
      runsCompleted: 0,
      maxRuns: config.maxRuns,
      currentStep: "Initializing autopilot",
    };

    const session: ActiveAutopilotSession = {
      projectId,
      projectDir,
      config: { ...config },
      status,
      abortController,
      stopReason: undefined,
      activeRun: undefined,
      teardownRun: undefined,
      teardownPromise: undefined,
      teardownFailed: false,
      cleared: false,
      deadlineTimer: undefined,
      abortPromise,
      completion,
      resolveCompletion,
    };

    // Reserve session slot synchronously BEFORE the first await to prevent duplicate concurrent starts.
    this.activeSessions.set(projectId, session);

    let before: EvaluatedProject;
    try {
      const projectBefore = await readProject(projectDir);
      const beforeHashes = await readOnDiskCheckHashes(projectDir, projectBefore);
      before = evaluateProject(projectBefore, beforeHashes);
    } catch (err) {
      if (this.activeSessions.get(projectId) === session) {
        this.activeSessions.delete(projectId);
      }
      session.resolveCompletion(this.readStatus(projectId));
      throw err;
    }

    // If stop() was called while initialization awaited disk reads, finalize cleanly without starting.
    if (session.abortController.signal.aborted) {
      const finalReason = session.stopReason ?? "stopped-by-user";
      const finalStatus: V2AutopilotStatus = {
        isRunning: false,
        runId,
        scope: config.scope,
        startedAt: status.startedAt,
        deadlineAt: status.deadlineAt,
        runsCompleted: 0,
        maxRuns: config.maxRuns,
        stopReason: finalReason,
        lastBriefing: computeBriefingDiff(before, before, {
          elapsedMs: Math.max(0, this.now() - startedAtMs),
          stopReason: finalReason,
        }),
      };
      session.status = finalStatus;
      if (this.activeSessions.get(projectId) === session) {
        this.activeSessions.delete(projectId);
      }
      if (!session.cleared) {
        this.lastStatusByProject.set(projectId, { ...finalStatus });
        this.emit("changed", projectId);
      }
      session.resolveCompletion(finalStatus);
      return { ...finalStatus };
    }

    const remainingMs = Math.max(1, deadlineMs - this.now());
    session.deadlineTimer = setTimeout(() => {
      this.signalSessionAbort(session, "time-budget-reached", "Time budget reached; stopping active run");
      void this.teardownActiveRun(session);
    }, remainingMs);
    session.deadlineTimer.unref?.();

    this.lastStatusByProject.set(projectId, { ...status });
    this.emit("changed", projectId);

    void this.runLoop(session, before, startedAtMs, deadlineMs).then((finalStatus) => {
      session.resolveCompletion(finalStatus);
    });
    return { ...status };
  }

  async stop(projectId: string): Promise<V2AutopilotStatus> {
    const session = this.activeSessions.get(projectId);
    if (!session) {
      return this.readStatus(projectId);
    }
    this.signalSessionAbort(session, "stopped-by-user", "Stopping autopilot");
    await this.teardownActiveRun(session);
    return session.completion;
  }

  async close(): Promise<void> {
    const projectIds = Array.from(this.activeSessions.keys());
    await Promise.allSettled(projectIds.map((id) => this.stop(id)));
  }

  private resolveSelectedChoice(
    action: PlannedAction,
    config: V2AutopilotConfig,
  ): { agentProgram: string; model: string } {
    if (action.kind === "break-it") {
      const resolved = this.agentRunner.resolveBreakItChoice(action.claim.claim.authoredBy, config.choice, {
        crossProvider: config.crossProviderBreakIt ?? true,
      });
      return { agentProgram: resolved.choice.agentProgram, model: resolved.choice.model };
    }
    const resolved = this.agentRunner.resolveProgramChoice(config.choice);
    return { agentProgram: resolved.choice.agentProgram, model: resolved.choice.model };
  }

  private async isProviderQuotaExhausted(
    providerName: string,
    modelName: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.limitsCache) return false;
    const snapshotPromise =
      typeof this.limitsCache.readSnapshot === "function"
        ? this.limitsCache.readSnapshot()
        : typeof this.limitsCache.getSnapshot === "function"
          ? this.limitsCache.getSnapshot()
          : undefined;
    if (!snapshotPromise) return false;
    const snapshot = await raceWithAbort(snapshotPromise, signal);
    if (!snapshot) return false;

    const targetLower = providerName.trim().toLowerCase();
    const provider = snapshot.providers.find((p) => {
      const name = (p.agentProgram ?? p.name ?? "").trim().toLowerCase();
      return name === targetLower;
    });
    if (!provider || provider.status !== "ok") return false;

    const windows = provider.windows ?? provider.buckets ?? [];
    const relevantWindows = windows.filter((w) => bucketAppliesToModel(w, providerName, modelName));
    return relevantWindows.some((w) => typeof w.remainingPercent === "number" && w.remainingPercent <= 0);
  }

  private async runLoop(
    session: ActiveAutopilotSession,
    before: EvaluatedProject,
    startedAtMs: number,
    deadlineMs: number,
  ): Promise<V2AutopilotStatus> {
    const { projectId, projectDir, config } = session;
    const signal = session.abortController.signal;
    const attemptedKeys = new Set<string>();
    const hadInitialCompeting = hasCompetingGroups(before);
    const authorizedClaimIds = config.scope.startsWith("claim:")
      ? new Set<string>([config.scope.slice("claim:".length)])
      : undefined;

    let consecutiveErrors = 0;
    let lastRunError: string | undefined;

    try {
      while (!signal.aborted && session.status.runsCompleted < config.maxRuns) {
        if (this.now() >= deadlineMs) {
          this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          break;
        }

        const currentProject = await raceWithAbort(readProject(projectDir), signal);
        const currentHashes = await raceWithAbort(readOnDiskCheckHashes(projectDir, currentProject), signal);
        const currentEval = evaluateProject(currentProject, currentHashes);
        if (signal.aborted) break;

        let action: PlannedAction | null = null;
        if (currentEval.claims.length === 0) {
          if (currentEval.pendingChanges.length > 0) {
            session.stopReason = "awaiting-user-review";
            break;
          }
          if (config.scope === "all" && !attemptedKeys.has("intake")) {
            const sources = await raceWithAbort(this.agentRunner.inspectSourcesQuick(projectDir), signal);
            if (signal.aborted) break;
            if (sources.length > 0) {
              action = { kind: "intake", key: "intake", label: "Initial source intake" };
            }
          }
        } else {
          action = pickNextAction(currentEval, config.scope, attemptedKeys);
        }

        if (!action) {
          if (session.status.runsCompleted === 0 && lastRunError !== undefined) {
            session.stopReason = `error: ${lastRunError}`;
          } else if (config.stopWhen === "data-insufficient" && attemptedKeys.size > 0) {
            session.stopReason = "data-insufficient";
          } else {
            const hadAnyCompeting = hadInitialCompeting || hasCompetingGroups(currentEval);
            const competingOutcome = hadAnyCompeting ? classifyCompetingOutcome(currentEval) : "no-competing-groups";
            const allObservedHaveBreakIt = areObservedClaimsChecked(currentEval, config.scope);
            if (
              hadAnyCompeting &&
              (competingOutcome === "unresolved" || competingOutcome === "not-separable")
            ) {
              session.stopReason = "not-separable";
            } else if (hadAnyCompeting && competingOutcome === "none-survived" && config.stopWhen === "separated") {
              session.stopReason = "none-survived";
            } else if (
              hadAnyCompeting &&
              competingOutcome === "one-supported-survivor" &&
              config.stopWhen === "separated" &&
              allObservedHaveBreakIt
            ) {
              session.stopReason = "one-supported-survivor";
            } else {
              session.stopReason = "no-further-actions";
            }
          }
          break;
        }

        const selected = this.resolveSelectedChoice(action, config);
        if (await this.isProviderQuotaExhausted(selected.agentProgram, selected.model, signal)) {
          session.stopReason = "provider-quota-exhausted";
          break;
        }

        // Strict pre-launch deadline and abort check right before launching an agent run.
        if (signal.aborted || this.now() >= deadlineMs) {
          if (!signal.aborted) {
            this.signalSessionAbort(session, "time-budget-reached", "Time budget reached");
          }
          break;
        }

        const remainingCheckBudget = Math.max(0, config.maxRuns - session.status.runsCompleted);
        if (remainingCheckBudget <= 0) {
          session.stopReason = "run-budget-reached";
          break;
        }

        attemptedKeys.add(action.key);
        session.status.currentStep = action.label;
        this.emit("changed", projectId);

        let actionAuthorizedClaimIds = authorizedClaimIds;
        if (
          action.kind === "discriminate" &&
          authorizedClaimIds !== undefined &&
          action.claim.claim.competingGroupId !== undefined
        ) {
          const groupId = action.claim.claim.competingGroupId;
          actionAuthorizedClaimIds = new Set<string>(authorizedClaimIds);
          for (const candidate of currentEval.claims) {
            if (candidate.claim.competingGroupId === groupId) {
              actionAuthorizedClaimIds.add(candidate.claim.id);
            }
          }
        }

        const controlOpts = {
          signal,
          deadlineMs,
          maxCheckExecutions: remainingCheckBudget,
          ...(actionAuthorizedClaimIds !== undefined ? { authorizedClaimIds: actionAuthorizedClaimIds } : {}),
        };

        let launchPromise: Promise<V2LaunchedRun>;
        if (action.kind === "intake") {
          launchPromise = this.agentRunner.startIntakeRun(projectId, projectDir, config.choice, controlOpts);
        } else if (action.kind === "break-it") {
          launchPromise = this.agentRunner.startBreakItRun(
            projectId,
            projectDir,
            action.claim.claim.id,
            config.choice,
            {
              crossProvider: config.crossProviderBreakIt ?? true,
              ...controlOpts,
            },
          );
        } else if (action.kind === "discriminate") {
          const groupId = action.claim.claim.competingGroupId ?? action.claim.claim.id;
          const rivalIds =
            action.claim.claim.competingGroupId !== undefined
              ? currentEval.claims
                  .filter((c) => c.claim.competingGroupId === action.claim.claim.competingGroupId)
                  .map((c) => c.claim.id)
              : [action.claim.claim.id];
          launchPromise = this.agentRunner.startAskRun(
            projectId,
            projectDir,
            `Design and run a discriminating check that separates competing hypotheses in group "${groupId}" (claims: ${rivalIds.join(", ")}; targeting "${action.claim.claim.id}").`,
            {
              claimId: action.claim.claim.id,
              kind: "ask",
              ...(config.choice !== undefined ? { choice: config.choice } : {}),
              ...controlOpts,
            },
          );
        } else {
          launchPromise = this.agentRunner.startLiteratureRun(projectId, projectDir, {
            claimId: action.claim.claim.id,
            ...(config.choice !== undefined ? { choice: config.choice } : {}),
            ...controlOpts,
          });
        }

        // Attach a late-stop safeguard in case abort wins the race before launchPromise resolves.
        launchPromise.then(
          (lateLaunched) => {
            if (signal.aborted && session.activeRun !== lateLaunched) {
              void lateLaunched.stop().catch(() => {});
            }
          },
          () => {},
        );

        const launched = await raceWithAbort(launchPromise, signal);
        session.activeRun = launched;
        session.teardownRun = undefined;
        session.teardownPromise = undefined;

        if (signal.aborted) {
          await this.teardownActiveRun(session);
          session.activeRun = undefined;
          break;
        }

        const raceOutcome = await Promise.race([
          launched.done.then((outcome) => ({ kind: "finished" as const, outcome })),
          session.abortPromise.then(() => ({ kind: "aborted" as const })),
        ]);

        if (raceOutcome.kind === "aborted" || signal.aborted) {
          await this.teardownActiveRun(session);
          session.activeRun = undefined;
          break;
        }

        session.activeRun = undefined;
        const outcome = raceOutcome.outcome;

        if (outcome.stopped) {
          break;
        }

        if (outcome.error !== undefined && outcome.ingestion === undefined) {
          consecutiveErrors += 1;
          lastRunError = outcome.error;
          session.status.currentStep = `Run error: ${outcome.error}`;
          this.emit("changed", projectId);
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            session.stopReason = `error: ${outcome.error}`;
            break;
          }
          continue;
        }

        consecutiveErrors = 0;
        const executedChecks = outcome.executedCheckCount ?? outcome.ingestion?.executedCheckCount ?? 0;
        const budgetConsumed = Math.max(1, executedChecks);
        session.status.runsCompleted = Math.min(config.maxRuns, session.status.runsCompleted + budgetConsumed);
        this.emit("changed", projectId);

        const postProject = await raceWithAbort(readProject(projectDir), signal);
        const postHashes = await raceWithAbort(readOnDiskCheckHashes(projectDir, postProject), signal);
        const postEval = evaluateProject(postProject, postHashes);

        if (postEval.claims.length === 0 && postEval.pendingChanges.length > 0) {
          session.stopReason = "awaiting-user-review";
          break;
        }

        if (config.stopWhen === "separated") {
          const hadAnyCompeting = hadInitialCompeting || hasCompetingGroups(postEval);
          if (hadAnyCompeting) {
            const competingOutcome = classifyCompetingOutcome(postEval);
            const allObservedHaveBreakIt = areObservedClaimsChecked(postEval, config.scope);
            if (competingOutcome === "none-survived") {
              session.stopReason = "none-survived";
              break;
            }
            if (competingOutcome === "one-supported-survivor" && allObservedHaveBreakIt) {
              session.stopReason = "one-supported-survivor";
              break;
            }
          }
        }

        if (session.status.runsCompleted >= config.maxRuns) {
          session.stopReason = "run-budget-reached";
          break;
        }
      }
    } catch (err) {
      if (!(err instanceof SessionAbortedError) && !signal.aborted) {
        session.stopReason = session.stopReason ?? `error: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      if (session.deadlineTimer !== undefined) {
        clearTimeout(session.deadlineTimer);
        session.deadlineTimer = undefined;
      }
      if (session.activeRun) {
        await this.teardownActiveRun(session);
        session.activeRun = undefined;
      } else if (session.teardownPromise !== undefined) {
        await session.teardownPromise;
      }

      const finalReason = session.teardownFailed
        ? "teardown-failed"
        : (session.stopReason ?? (signal.aborted ? "stopped-by-user" : "completed"));
      const elapsedMs = Math.max(0, this.now() - startedAtMs);

      let after: EvaluatedProject;
      try {
        const finalProject = await readProject(projectDir);
        const finalHashes = await readOnDiskCheckHashes(projectDir, finalProject);
        after = evaluateProject(finalProject, finalHashes);
      } catch {
        after = before;
      }

      const lastBriefing = computeBriefingDiff(before, after, {
        elapsedMs,
        stopReason: finalReason,
      });

      const finalStatus: V2AutopilotStatus = {
        isRunning: false,
        runId: session.status.runId,
        scope: session.status.scope,
        startedAt: session.status.startedAt,
        deadlineAt: session.status.deadlineAt,
        runsCompleted: session.status.runsCompleted,
        maxRuns: session.status.maxRuns,
        stopReason: finalReason,
        lastBriefing,
      };

      session.status = finalStatus;
      if (this.activeSessions.get(projectId) === session) {
        this.activeSessions.delete(projectId);
      }
      if (!session.cleared) {
        this.lastStatusByProject.set(projectId, { ...finalStatus });
        this.emit("changed", projectId);
      }
    }

    return { ...session.status };
  }
}
