// Fetches and caches live provider usage limits across all configured agent programs in parallel,
// using single-flight coalescing and abortable per-provider timeouts.

import { AgentProgramUnavailable, type AgentProgram } from "../agent-programs/agent-program.ts";
import { oneLine } from "../agent-programs/agent-process.ts";
import type { LimitsSnapshotReport, ProviderLimitsReport } from "../shared/api.ts";

const DEFAULT_LIMITS_TTL_MS = 2 * 60 * 1000;
const DEFAULT_PROVIDER_TIMEOUT_MS = 12_000;

export interface ProviderLimitsCacheOptions {
  ttlMs?: number;
  providerTimeoutMs?: number;
  now?: () => number;
}

export class ProviderLimitsCache {
  private readonly agentPrograms: readonly AgentProgram[];
  private readonly ttlMs: number;
  private readonly providerTimeoutMs: number;
  private readonly now: () => number;
  private cached: { snapshot: LimitsSnapshotReport; expiresAt: number } | undefined;
  private inFlight: { promise: Promise<LimitsSnapshotReport>; forced: boolean } | undefined;
  private readonly activeControllers = new Set<AbortController>();
  private isClosed = false;

  constructor(agentPrograms: readonly AgentProgram[], options: ProviderLimitsCacheOptions = {}) {
    this.agentPrograms = agentPrograms;
    this.ttlMs = options.ttlMs ?? DEFAULT_LIMITS_TTL_MS;
    this.providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getSnapshot(options: { forceRefresh?: boolean } = {}): Promise<LimitsSnapshotReport> {
    const forceRefresh = options.forceRefresh ?? false;
    if (!forceRefresh && this.cached !== undefined && this.now() < this.cached.expiresAt) {
      return Promise.resolve(this.cached.snapshot);
    }
    if (this.inFlight !== undefined && (!forceRefresh || this.inFlight.forced)) {
      return this.inFlight.promise;
    }
    const promise = this.fetchAll().finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = undefined;
    });
    this.inFlight = { promise, forced: forceRefresh };
    return promise;
  }

  close(): void {
    this.isClosed = true;
    for (const controller of this.activeControllers) controller.abort();
    this.activeControllers.clear();
  }

  private async fetchAll(): Promise<LimitsSnapshotReport> {
    const providers = await Promise.all(this.agentPrograms.map((program) => this.readOne(program)));
    const snapshot: LimitsSnapshotReport = {
      providers,
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (!this.isClosed) {
      this.cached = { snapshot, expiresAt: this.now() + this.ttlMs };
    }
    return snapshot;
  }

  private async readOne(program: AgentProgram): Promise<ProviderLimitsReport> {
    const updatedAt = new Date(this.now()).toISOString();
    if (typeof program.readLimits !== "function") {
      return {
        name: program.name,
        status: "unavailable",
        unavailableReason: "Limits not supported",
        buckets: [],
        updatedAt,
      };
    }
    if (this.isClosed) {
      return {
        name: program.name,
        status: "error",
        unavailableReason: "Server is closing",
        buckets: [],
        updatedAt,
      };
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.providerTimeoutMs);
    try {
      const report = await program.readLimits(controller.signal);
      return {
        ...report,
        name: program.name,
        updatedAt: report.updatedAt || updatedAt,
      };
    } catch (error) {
      if (error instanceof AgentProgramUnavailable) {
        return {
          name: program.name,
          status: "unavailable",
          unavailableReason: formatUnavailableReason(error),
          buckets: [],
          updatedAt,
        };
      }
      const message = controller.signal.aborted
        ? "Timed out reading limits"
        : oneLine(error instanceof Error ? error.message : String(error), 160) || "Could not read limits";
      return {
        name: program.name,
        status: "error",
        unavailableReason: message,
        buckets: [],
        updatedAt,
      };
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }
  }
}

function formatUnavailableReason(error: AgentProgramUnavailable): string {
  if (error.kind === "not-installed") return "Not installed";
  if (error.kind === "not-signed-in") return "Not signed in";
  return oneLine(error.reason, 120) || "Unavailable";
}
