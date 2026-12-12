// Cached provider availability and model catalog modeled on T3 Code's providerStatusCache.ts:
// returns immediately from memory/disk when warm (keyed by program name, command, and binary fingerprint),
// triggers a coalesced non-blocking background refresh that notifies listeners on change, shares one in-flight
// live probe per (provider, generation) across cold, forced (?refresh=1), and background refreshes, serializes
// atomic disk writes, applies invalidation across disk hydration, orders HTTP and SSE snapshots with a shared
// monotonic revision number, and never persists credentials, tokens, emails, or URL queries.

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { AgentProgramUnavailable, type AgentModel, type AgentProgram } from "../agent-programs/agent-program.ts";
import { removeLinkQueries } from "../agent-programs/antigravity.ts";
import type { AgentProgramReport, AgentProgramSetupAction } from "../shared/api.ts";

export const AGENT_PROGRAMS_CHANGED = "agent-programs-changed";
export const AGENT_PROGRAMS_REVISION_HEADER = "x-agent-programs-revision";

export interface AgentProgramSnapshot {
  revision: number;
  agentPrograms: AgentProgramReport[];
}

// Discard availability from before Antigravity had a separate sign-in.
const CACHE_VERSION = 2;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

interface CachedProviderEntry {
  name: string;
  command: string;
  fingerprint: string;
  models: AgentModel[];
  unavailableReason: string | null;
  setupAction: AgentProgramSetupAction | null;
  checkedAt: string;
}

interface PersistedCacheFile {
  version: number;
  entries: Record<string, CachedProviderEntry>;
}

/**
 * Probes one agent program live and builds its picker report. Any failure makes that agent program
 * unavailable without preventing other agent programs from being listed.
 */
export async function probeAgentProgram(agentProgram: AgentProgram): Promise<AgentProgramReport> {
  const { name, defaultChoice } = agentProgram;
  const limitNote = agentProgram.limitNote ?? null;
  try {
    return { name, defaultChoice, limitNote, models: await agentProgram.listModels(), unavailableReason: null, setupAction: null };
  } catch (error) {
    if (error instanceof AgentProgramUnavailable) {
      if (error.kind === "not-installed") {
        if (agentProgram.setup?.startInstall !== undefined) {
          return { name, defaultChoice, limitNote, models: [], unavailableReason: error.reason, setupAction: "install" };
        }
        if (agentProgram.setup !== undefined) {
          return {
            name,
            defaultChoice,
            limitNote,
            models: [],
            unavailableReason: `${error.reason}. Check agentProgramCommands["${name}"] in settings.json.`,
            setupAction: null,
          };
        }
        return { name, defaultChoice, limitNote, models: [], unavailableReason: error.reason, setupAction: null };
      }
      const setupAction: AgentProgramSetupAction | null =
        agentProgram.setup !== undefined && error.kind === "not-signed-in" ? "sign-in" : null;
      return { name, defaultChoice, limitNote, models: [], unavailableReason: error.reason, setupAction };
    }
    console.error(`Listing the models of ${name} failed:`, error);
    const reason = `its models could not be listed: ${error instanceof Error ? error.message : String(error)}`;
    return { name, defaultChoice, limitNote, models: [], unavailableReason: reason, setupAction: null };
  }
}

export class ProviderStatusCache {
  readonly events = new EventEmitter();
  private readonly agentPrograms: AgentProgram[];
  private readonly cacheFile: string;
  private readonly entries = new Map<string, CachedProviderEntry>();
  private readonly inflightProbes = new Map<string, { generation: number; promise: Promise<AgentProgramReport> }>();
  private readonly invalidatedBeforeLoad = new Set<string>();
  private invalidatedAllBeforeLoad = false;
  private hasLoadedFromDisk = false;
  private loadPromise: Promise<void> | undefined;
  private backgroundRefresh: Promise<void> | undefined;
  private persistQueue: Promise<void> = Promise.resolve();
  private invalidationGeneration = 0;
  private revision = 1;
  private isClosed = false;

  constructor(agentPrograms: AgentProgram[], cacheFile: string) {
    this.agentPrograms = agentPrograms;
    this.cacheFile = cacheFile;
  }

  /**
   * Returns a revision-stamped snapshot of availability and model reports for all configured agent programs.
   * When warm (and `forceRefresh` is not set), returns cached entries immediately and triggers a coalesced
   * non-blocking background refresh that emits `AGENT_PROGRAMS_CHANGED` if anything changed.
   * Cold, forced (`?refresh=1`), and background probes share one in-flight probe per `(provider, generation)`.
   */
  async getSnapshot(options: { forceRefresh?: boolean } = {}): Promise<AgentProgramSnapshot> {
    await this.ensureLoaded();
    const forceRefresh = options.forceRefresh === true;
    const generation = this.invalidationGeneration;

    if (forceRefresh) {
      return this.runLiveFetch(generation, true);
    }

    const fingerprints = await Promise.all(
      this.agentPrograms.map((agentProgram) =>
        agentProgram.command === undefined ? Promise.resolve(undefined) : computeCommandFingerprint(agentProgram.command),
      ),
    );

    const allCacheableWarm = this.agentPrograms.every((agentProgram, index) => {
      const command = agentProgram.command;
      const fingerprint = fingerprints[index];
      if (command === undefined || fingerprint === undefined) return false;
      const cached = this.entries.get(cacheKey(agentProgram.name, command));
      return cached !== undefined && cached.fingerprint === fingerprint;
    });

    if (allCacheableWarm && this.agentPrograms.length > 0) {
      const snapshot: AgentProgramSnapshot = {
        revision: this.revision,
        agentPrograms: this.agentPrograms.map((agentProgram) =>
          hydrateReport(agentProgram, this.entries.get(cacheKey(agentProgram.name, agentProgram.command!))!),
        ),
      };
      if (!this.isClosed) this.triggerBackgroundRefresh(snapshot.agentPrograms);
      return snapshot;
    }

    return this.runLiveFetch(generation, false, fingerprints);
  }

  /** Convenience wrapper returning only the report list from `getSnapshot()`. */
  async getReports(options: { forceRefresh?: boolean } = {}): Promise<AgentProgramReport[]> {
    return (await this.getSnapshot(options)).agentPrograms;
  }

  /**
   * Returns the current warm cached snapshot (with its revision) only when every configured agent program
   * is cached AND its on-disk binary fingerprint still matches; returns undefined otherwise.
   */
  async readWarmSnapshot(): Promise<AgentProgramSnapshot | undefined> {
    await this.ensureLoaded();
    if (this.agentPrograms.length === 0) return undefined;
    const fingerprints = await Promise.all(
      this.agentPrograms.map((agentProgram) =>
        agentProgram.command === undefined ? Promise.resolve(undefined) : computeCommandFingerprint(agentProgram.command),
      ),
    );
    const reports: AgentProgramReport[] = [];
    for (let index = 0; index < this.agentPrograms.length; index++) {
      const agentProgram = this.agentPrograms[index]!;
      const command = agentProgram.command;
      const fingerprint = fingerprints[index];
      if (command === undefined || fingerprint === undefined) return undefined;
      const cached = this.entries.get(cacheKey(agentProgram.name, command));
      if (cached === undefined || cached.fingerprint !== fingerprint) return undefined;
      reports.push(hydrateReport(agentProgram, cached));
    }
    return { revision: this.revision, agentPrograms: reports };
  }

  /** Invalidates cached status for one agent program (by name), or for all agent programs when omitted. */
  invalidate(agentProgramName?: string): void {
    this.invalidationGeneration += 1;
    this.revision += 1;
    if (agentProgramName === undefined) {
      this.entries.clear();
      this.inflightProbes.clear();
      if (!this.hasLoadedFromDisk) this.invalidatedAllBeforeLoad = true;
    } else {
      for (const key of [...this.inflightProbes.keys()]) {
        if (key.startsWith(`${agentProgramName}\0`)) this.inflightProbes.delete(key);
      }
      for (const [key, entry] of [...this.entries.entries()]) {
        if (entry.name === agentProgramName) this.entries.delete(key);
      }
      if (!this.hasLoadedFromDisk) this.invalidatedBeforeLoad.add(agentProgramName);
    }
    if (!this.isClosed && this.hasLoadedFromDisk) {
      void this.enqueuePersist().catch(() => {});
    }
  }

  /** Stops future background refreshes and disk writes during server shutdown. */
  close(): void {
    this.isClosed = true;
    this.invalidationGeneration += 1;
    this.inflightProbes.clear();
    this.events.removeAllListeners();
  }

  /** Shares one in-flight live probe per `(provider, command, generation)` across cold, forced, and background callers. */
  private probeProviderCoalesced(
    agentProgram: AgentProgram,
    index: number,
    generation: number,
    fingerprint: string | undefined,
  ): Promise<AgentProgramReport> {
    const key = agentProgram.command !== undefined ? cacheKey(agentProgram.name, agentProgram.command) : `${agentProgram.name}\0#${index}`;
    const existing = this.inflightProbes.get(key);
    if (existing !== undefined && existing.generation === generation) {
      return existing.promise;
    }
    let promise!: Promise<AgentProgramReport>;
    promise = probeAgentProgram(agentProgram)
      .then((fresh) => {
        if (
          !this.isClosed &&
          generation === this.invalidationGeneration &&
          agentProgram.command !== undefined &&
          fingerprint !== undefined
        ) {
          this.entries.set(cacheKey(agentProgram.name, agentProgram.command), toCacheEntry(agentProgram.name, agentProgram.command, fingerprint, fresh));
        }
        return fresh;
      })
      .finally(() => {
        if (this.inflightProbes.get(key)?.promise === promise) {
          this.inflightProbes.delete(key);
        }
      });
    this.inflightProbes.set(key, { generation, promise });
    return promise;
  }

  private async runLiveFetch(
    generation: number,
    forceRefresh: boolean,
    precomputedFingerprints?: (string | undefined)[],
  ): Promise<AgentProgramSnapshot> {
    const fingerprints =
      precomputedFingerprints ??
      (await Promise.all(
        this.agentPrograms.map((agentProgram) =>
          agentProgram.command === undefined ? Promise.resolve(undefined) : computeCommandFingerprint(agentProgram.command),
        ),
      ));
    let usedAnyCached = false;
    let probedAny = false;
    let updatedAnyCache = false;
    const reports = await Promise.all(
      this.agentPrograms.map(async (agentProgram, index): Promise<AgentProgramReport> => {
        const command = agentProgram.command;
        const fingerprint = fingerprints[index];
        if (!forceRefresh && command !== undefined && fingerprint !== undefined) {
          const cached = this.entries.get(cacheKey(agentProgram.name, command));
          if (cached !== undefined && cached.fingerprint === fingerprint) {
            usedAnyCached = true;
            return hydrateReport(agentProgram, cached);
          }
        }
        probedAny = true;
        const fresh = await this.probeProviderCoalesced(agentProgram, index, generation, fingerprint);
        if (command !== undefined && fingerprint !== undefined && !this.isClosed && generation === this.invalidationGeneration) {
          updatedAnyCache = true;
        }
        return fresh;
      }),
    );

    if (probedAny && !this.isClosed && generation === this.invalidationGeneration) {
      this.revision += 1;
    }
    const snapshot: AgentProgramSnapshot = { revision: this.revision, agentPrograms: reports };
    if (updatedAnyCache && !this.isClosed) {
      await this.enqueuePersist();
    }
    if (usedAnyCached && !forceRefresh && !this.isClosed) {
      this.triggerBackgroundRefresh(reports);
    }
    return snapshot;
  }

  private triggerBackgroundRefresh(previouslyServed: AgentProgramReport[]): void {
    if (this.backgroundRefresh !== undefined || this.isClosed) return;
    const generation = this.invalidationGeneration;
    let run!: Promise<void>;
    run = (async () => {
      try {
        const fingerprints = await Promise.all(
          this.agentPrograms.map((agentProgram) =>
            agentProgram.command === undefined ? Promise.resolve(undefined) : computeCommandFingerprint(agentProgram.command),
          ),
        );
        const freshReports = await Promise.all(
          this.agentPrograms.map((agentProgram, index) => this.probeProviderCoalesced(agentProgram, index, generation, fingerprints[index])),
        );
        if (this.isClosed || generation !== this.invalidationGeneration) return;
        let changed = false;
        for (let index = 0; index < this.agentPrograms.length; index++) {
          if (!areReportsEqual(previouslyServed[index]!, freshReports[index]!)) changed = true;
        }
        await this.enqueuePersist();
        if (changed && !this.isClosed && generation === this.invalidationGeneration) {
          this.revision += 1;
          this.events.emit(AGENT_PROGRAMS_CHANGED, { revision: this.revision, agentPrograms: freshReports } satisfies AgentProgramSnapshot);
        }
      } catch (error) {
        if (!this.isClosed) console.warn("Background provider status refresh failed:", error);
      } finally {
        if (this.backgroundRefresh === run) this.backgroundRefresh = undefined;
      }
    })();
    this.backgroundRefresh = run;
  }

  private ensureLoaded(): Promise<void> {
    this.loadPromise ??= this.loadFromDisk();
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string | undefined;
    try {
      raw = await readFile(this.cacheFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`The provider status cache "${this.cacheFile}" could not be read:`, error);
      }
    }
    let needsPersistAfterLoad = false;
    if (raw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        console.warn(`The provider status cache "${this.cacheFile}" is not valid JSON; ignoring it.`);
      }
      if (isPersistedCacheFile(parsed) && parsed.version === CACHE_VERSION) {
        if (this.invalidatedAllBeforeLoad) {
          needsPersistAfterLoad = Object.keys(parsed.entries).length > 0;
        } else {
          for (const [key, entry] of Object.entries(parsed.entries)) {
            if (!isValidCachedEntry(entry) || key !== cacheKey(entry.name, entry.command)) continue;
            if (this.invalidatedBeforeLoad.has(entry.name)) {
              needsPersistAfterLoad = true;
              continue;
            }
            if (!this.entries.has(key)) this.entries.set(key, entry);
          }
        }
      }
    }
    this.hasLoadedFromDisk = true;
    this.invalidatedAllBeforeLoad = false;
    this.invalidatedBeforeLoad.clear();
    if (needsPersistAfterLoad && !this.isClosed) {
      void this.enqueuePersist().catch(() => {});
    }
  }

  /** Serializes atomic disk writes so overlapping updates/invalidations can never rename out of order. */
  private enqueuePersist(): Promise<void> {
    const next = this.persistQueue
      .catch(() => {})
      .then(() => this.persistLatestSnapshot());
    this.persistQueue = next;
    return next;
  }

  private async persistLatestSnapshot(): Promise<void> {
    if (this.isClosed) return;
    const payload: PersistedCacheFile = {
      version: CACHE_VERSION,
      entries: Object.fromEntries(this.entries.entries()),
    };
    const dir = path.dirname(this.cacheFile);
    const tempFile = path.join(dir, `.provider-status-cache.${randomUUID()}.tmp`);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tempFile, JSON.stringify(payload, null, 2) + "\n", "utf8");
      if (this.isClosed) {
        await unlink(tempFile).catch(() => {});
        return;
      }
      await rename(tempFile, this.cacheFile);
    } catch (error) {
      await unlink(tempFile).catch(() => {});
      if (!this.isClosed) console.warn(`The provider status cache "${this.cacheFile}" could not be written:`, error);
    }
  }
}

function cacheKey(name: string, command: string): string {
  return `${name}\0${command}`;
}

function hydrateReport(agentProgram: AgentProgram, cached: CachedProviderEntry): AgentProgramReport {
  return {
    name: agentProgram.name,
    defaultChoice: agentProgram.defaultChoice,
    limitNote: agentProgram.limitNote ?? null,
    models: cached.models.map((model) => ({ ...model, efforts: [...model.efforts] })),
    unavailableReason: cached.unavailableReason,
    setupAction: cached.setupAction,
  };
}

/** Strips URL query/fragment tokens and email addresses before persisting any reason text to disk. */
function sanitizeReasonForCache(reason: string): string {
  return removeLinkQueries(reason).replace(EMAIL_PATTERN, "[redacted-email]");
}

function toCacheEntry(name: string, command: string, fingerprint: string, report: AgentProgramReport): CachedProviderEntry {
  return {
    name,
    command,
    fingerprint,
    models: report.models.map((model) => ({ name: model.name, displayName: model.displayName, efforts: [...model.efforts] })),
    unavailableReason: report.unavailableReason === null ? null : sanitizeReasonForCache(report.unavailableReason),
    setupAction: report.setupAction,
    checkedAt: new Date().toISOString(),
  };
}

function areReportsEqual(a: AgentProgramReport, b: AgentProgramReport): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Computes a fast filesystem fingerprint for `command` (resolving bare names via PATH). */
export async function computeCommandFingerprint(command: string): Promise<string> {
  const candidate = path.isAbsolute(command) ? command : await findExecutableOnPath(command);
  if (candidate === undefined) return `missing:${command}`;
  try {
    const [resolved, info] = await Promise.all([realpath(candidate), stat(candidate)]);
    return `file:${resolved}:${Math.trunc(info.mtimeMs)}:${info.size}`;
  } catch {
    return `missing:${command}`;
  }
}

async function findExecutableOnPath(command: string): Promise<string | undefined> {
  const pathEnv = process.env.PATH ?? "";
  for (const folder of pathEnv.split(path.delimiter)) {
    if (folder === "") continue;
    const candidate = path.join(folder, command);
    try {
      await access(candidate, fsConstants.X_OK);
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function isPersistedCacheFile(value: unknown): value is PersistedCacheFile {
  const obj = value as Partial<PersistedCacheFile> | null;
  return obj !== null && typeof obj === "object" && typeof obj.version === "number" && obj.entries !== null && typeof obj.entries === "object" && !Array.isArray(obj.entries);
}

function isValidCachedEntry(value: unknown): value is CachedProviderEntry {
  const entry = value as Partial<CachedProviderEntry> | null;
  if (entry === null || typeof entry !== "object") return false;
  if (typeof entry.name !== "string" || typeof entry.command !== "string" || typeof entry.fingerprint !== "string" || typeof entry.checkedAt !== "string") {
    return false;
  }
  if (entry.unavailableReason !== null && typeof entry.unavailableReason !== "string") return false;
  if (entry.setupAction !== null && entry.setupAction !== "install" && entry.setupAction !== "sign-in") return false;
  if (!Array.isArray(entry.models)) return false;
  return entry.models.every(
    (model) =>
      model !== null &&
      typeof model === "object" &&
      typeof model.name === "string" &&
      typeof model.displayName === "string" &&
      Array.isArray(model.efforts) &&
      model.efforts.every((effort) => typeof effort === "string"),
  );
}
