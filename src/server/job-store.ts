// The specs of a board's Jobs queue: one plain-language `<spec-id>.md` file per spec in the board's jobs
// folder, written by runs (and by the migration of analysis suggestion cards), the state of each spec in
// the app-private `jobs-state.json`, and what the runs of the specs saved: one run folder per run under
// `work/analyses/<spec-id>/runs/`, each with the app's manifest, and the analyses index that lists them all.

import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import {
  ANALYSES_WORK_FOLDER,
  BoardNotFound,
  ensureConfinedFolder,
  InvalidBoardRequest,
  JOBS_WORK_FOLDER,
  listConfinedFiles,
  readAppStateText,
  readConfinedTextFile,
  readFileStamp,
  verifyConfinedPath,
  writeAppStatePrivateOnly,
  writeConfinedFile,
  type AnalysisSuggestion,
  type BoardJobs,
  type BoardStore,
} from "./board-store.ts";
import {
  JOB_STATES,
  type EstimateRange,
  type JobState,
  type QueuedJobReport,
  type SpecRunOutcome,
  type SpecRunReport,
} from "../shared/api.ts";

export const JOBS_STATE_FILE = "jobs-state.json";
/** Largest spec file the app reads or writes. */
export const MAX_SPEC_BYTES = 256 * 1024;
const MAX_JOBS_STATE_BYTES = 2 * 1024 * 1024;
export const SPEC_FILE_EXTENSION = ".md";
// The shape of a card id, since a spec migrated from an analysis suggestion card keeps the card's id.
const SPEC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_SPEC_ID_BYTES = 200;
/** Estimate written into a spec migrated from an analysis suggestion card, which was made only for analyses of 10 minutes or longer. */
const MIGRATED_SPEC_ESTIMATE = "10 min or longer";

/** Board-relative path of the analyses index: every ended run of a spec, newest first, rebuilt by the app from the run manifests. */
export const ANALYSES_INDEX_FILE = `${ANALYSES_WORK_FOLDER}/index.json`;
/** In a run folder: the spec as it stood when the run started, written by the app. */
export const SPEC_RUN_SPEC_FILE = "spec.md";
/** In a run folder: the agent's summary and list of outputs, `{"summary", "outputs": [{"file", "description", "scripts"}]}`. */
export const SPEC_RUN_OUTPUTS_FILE = "outputs.json";
/** In a run folder: the app's record of the run, written when the run ends; the analyses index is rebuilt from these. */
export const SPEC_RUN_MANIFEST_FILE = "manifest.json";
/** In a run folder: every script that ran. */
export const SPEC_RUN_SCRIPTS_FOLDER = "scripts";
/** In a run folder: the files the scripts saved. */
export const SPEC_RUN_RESULTS_FOLDER = "outputs";
/** In a run folder: what the scripts started in the background printed. */
export const SPEC_RUN_LOGS_FOLDER = "logs";
/** The app asks whether to keep going once a run of a spec has taken this many times the upper end of its estimate. */
export const SPEC_OVERTIME_FACTOR = 3;
/** Upper end of the estimate, in minutes, for a spec whose estimate gives none or is out of date. */
export const FALLBACK_ESTIMATE_UPPER_MINUTES = 90;
const MAX_SPEC_RUN_OUTPUTS_BYTES = 256 * 1024;
const MAX_SPEC_RUN_MANIFEST_BYTES = 1024 * 1024;
const MAX_ANALYSES_INDEX_BYTES = 8 * 1024 * 1024;
const SPEC_RUNS_FOLDER_NAME = "runs";

export class SpecIsRunning extends Error {}

/** What a run of a spec is given when it starts. */
export interface StartedSpecRun {
  title: string;
  /** Board-relative path of the run's own folder. */
  runFolder: string;
  /** The text of the spec's Estimate section when the run started; null when it has none. */
  estimate: string | null;
  estimateOutOfDate: boolean;
  /** How long the run may go before the app asks the user whether to keep going. */
  overtimeAfterMs: number;
}

/** How a run of a spec ended, reported by the run controller. */
export interface SpecRunEnding {
  runId: string;
  startedAt: string;
  outcome: SpecRunOutcome;
  agentProgram: string | null;
  model: string | null;
  /** The cards the run made. */
  cardIds: string[];
}

/** The app's record of one ended run of a spec, written in its run folder; all paths are board-relative. */
interface SpecRunManifest {
  specId: string;
  title: string;
  runId: string;
  startedAt: string;
  endedAt: string;
  outcome: SpecRunOutcome;
  agentProgram: string | null;
  model: string | null;
  summary: string | null;
  scripts: string[];
  outputs: { file: string; description: string | null; scripts: string[] }[];
  cardIds: string[];
}

interface JobStateEntry {
  state: JobState;
  /** When the app first saw the spec file, as an ISO date; the queue lists the newest first. */
  addedAt: string;
  estimateOutOfDate?: true;
  /** The analysis suggestion card this spec was migrated from. */
  migratedFromCardId?: string;
}

type JobsState = Record<string, JobStateEntry>;

/** What the queue shows of a spec file, kept with the file's stamp so that an unchanged file is not read again. */
interface SpecSummary {
  id: string;
  stamp: string;
  title: string;
  estimate: string | null;
}

/** Returns the spec id prefix of one run, so that specs written by runs going at the same time never share a file name. */
export function specIdPrefix(runKey: string): string {
  return `j-${createHash("sha256").update(runKey).digest("hex").slice(0, 6)}-`;
}

export function isValidSpecId(specId: string): boolean {
  return SPEC_ID_PATTERN.test(specId) && Buffer.byteLength(specId) <= MAX_SPEC_ID_BYTES;
}

/** Returns the one-line title of a spec (its first "# " heading), or its id when it has none. */
export function readSpecTitle(specId: string, text: string): string {
  const heading = text.split("\n").find((line) => /^#\s+\S/.test(line));
  return heading === undefined ? specId : heading.replace(/^#\s+/, "").trim();
}

/** Returns the text of the spec's "## Estimate" section on one line, or null when it has none. */
export function readSpecEstimate(text: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^##\s+Estimate\s*$/i.test(line.trim()));
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  const estimate = lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return estimate === "" ? null : estimate;
}

/**
 * Returns the time range of an estimate such as "about 10-30 min" or "1-2 h", in minutes, from the lowest to the
 * highest time it names, with no upper end for one such as "10 min or longer"; undefined when it names no time.
 */
export function readEstimateRange(estimate: string): EstimateRange | undefined {
  const times = /(\d+(?:\.\d+)?)(?:\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?))?\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|h|days?|d)\b/gi;
  const ranges = [...estimate.matchAll(times)].map(([, low, high, unit]) => {
    const first = unit!.toLowerCase()[0];
    const unitMinutes = first === "s" ? 1 / 60 : first === "m" ? 1 : first === "h" ? 60 : 24 * 60;
    return { from: Number(low) * unitMinutes, to: Number(high ?? low) * unitMinutes };
  });
  if (ranges.length === 0) return undefined;
  const isOpenEnded = /\bor (?:longer|more)\b|\bat least\b|\+/i.test(estimate);
  const fromMinutes = Math.min(...ranges.map((range) => range.from));
  const toMinutes = isOpenEnded ? null : Math.max(...ranges.map((range) => range.to));
  if (toMinutes !== null ? toMinutes <= 0 : fromMinutes <= 0) return undefined;
  return { fromMinutes, toMinutes };
}

/** Returns the board-relative folder of one run of a spec. */
export function specRunFolder(specId: string, runId: string): string {
  return `${ANALYSES_WORK_FOLDER}/${specId}/${SPEC_RUNS_FOLDER_NAME}/${runId}`;
}

/** Writes the spec that an analysis suggestion card becomes, keeping its reason and its script. */
export function writeMigratedSpecText(suggestion: AnalysisSuggestion, hasEarlierOutputs: boolean): string {
  const title = suggestion.title ?? suggestion.cardId;
  const longestBacktickRun = Math.max(0, ...(suggestion.code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  const packagesLine =
    suggestion.packages === undefined || suggestion.packages.length === 0
      ? ""
      : `\nPython packages the script imports: ${suggestion.packages.join(", ")}.\n`;
  const earlierOutputsLine = hasEarlierOutputs ? ` Outputs of an earlier run of its script are in ${ANALYSES_WORK_FOLDER}/${suggestion.cardId}/.` : "";
  return `# ${title}

Moved here from the analysis suggestion card "${suggestion.cardId}".${earlierOutputsLine}

## Question
${title}

## Why
${suggestion.reason ?? "The suggestion card gave no reason."}

## Data
The files that the script below reads.

## Steps
1. Run the script below with the board's Python and keep the outputs it saves.

${fence}python
${suggestion.code.replace(/\n$/, "")}
${fence}
${packagesLine}
## Expected results
The outputs that the script saves and the summary it prints.

## Estimate
${MIGRATED_SPEC_ESTIMATE}
`;
}

export class JobStore {
  private readonly boards: BoardStore;
  private readonly appDataFolder: string;
  /** The summary of each spec file read, by its path. */
  private readonly specSummaries = new Map<string, SpecSummary>();
  /** Changes of jobs-state.json and of the analyses index are made one after another, so that two quick changes cannot overwrite each other. */
  private recording: Promise<void> = Promise.resolve();
  /** The specs whose run this app started and has not seen end, as `<board folder>\0<spec id>`; any other "running" spec was cut off when the app last quit. */
  private readonly runningSpecs = new Set<string>();

  constructor(boards: BoardStore, appDataFolder: string) {
    this.boards = boards;
    this.appDataFolder = appDataFolder;
  }

  /**
   * Returns the board's specs that are not dismissed, newest first, each with its run going (from `activeRuns`, by
   * spec id) and its ended runs, and the cards migrated into specs; records specs seen for the first time.
   */
  async readJobs(boardId: string, activeRuns: ReadonlyMap<string, QueuedJobReport["run"]> = new Map()): Promise<BoardJobs> {
    return this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const specs = await this.readSpecSummaries(boardFolder);
      const state = await this.readState(boardFolder);
      const unseen = specs.filter((spec) => state[spec.id] === undefined);
      const isStateChanged = this.markCutOffRuns(boardFolder, state);
      if (unseen.length > 0) {
        const addedAt = new Date().toISOString();
        for (const spec of unseen) state[spec.id] = { state: "proposed", addedAt };
      }
      if (unseen.length > 0 || isStateChanged) await this.writeState(boardFolder, state);
      const lastRuns = await readLastRunsBySpec(boardFolder);
      const queuedJobs = specs
        .filter((spec) => state[spec.id]!.state !== "dismissed")
        .sort((a, b) => state[b.id]!.addedAt.localeCompare(state[a.id]!.addedAt) || a.id.localeCompare(b.id))
        .map((spec): QueuedJobReport => {
          const entry = state[spec.id]!;
          return {
            id: spec.id,
            title: spec.title,
            estimate: spec.estimate === null ? null : (readEstimateRange(spec.estimate) ?? null),
            estimateOutOfDate: entry.estimateOutOfDate === true,
            state: entry.state,
            run: activeRuns.get(spec.id) ?? null,
            lastRun: lastRuns.get(spec.id) ?? null,
          };
        });
      const migratedCardIds = new Set(
        Object.values(state)
          .map((entry) => entry.migratedFromCardId)
          .filter((cardId) => cardId !== undefined),
      );
      return { queuedJobs, migratedCardIds };
    });
  }

  /** Returns the text of a spec that is in the queue. */
  async readSpecText(boardId: string, specId: string): Promise<string> {
    const boardFolder = await this.boards.boardFolder(boardId);
    return (await this.readQueuedSpec(boardFolder, specId)).text;
  }

  /** Replaces the text of a spec that is in the queue, marking it edited and its estimate out of date, and logs the edit. */
  async writeSpecText(boardId: string, specId: string, text: string): Promise<void> {
    if (Buffer.byteLength(text) > MAX_SPEC_BYTES) throw new InvalidBoardRequest(`A spec can hold at most ${MAX_SPEC_BYTES / 1024} KiB.`);
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const { entry } = await this.readQueuedSpec(boardFolder, specId);
      if (entry.state === "running") throw new SpecIsRunning(`The spec "${specId}" is running, so it cannot be edited.`);
      await writeConfinedFile(boardFolder, JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION, text);
      const state = await this.readState(boardFolder);
      state[specId] = { ...entry, state: "edited", estimateOutOfDate: true };
      await this.writeState(boardFolder, state);
      await this.boards.recordSpecAction(boardId, specId, "edit-spec");
    });
  }

  /** Takes a spec out of the queue and logs it; its file stays in the jobs folder. */
  async dismissSpec(boardId: string, specId: string): Promise<void> {
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const { entry } = await this.readQueuedSpec(boardFolder, specId);
      if (entry.state === "running") throw new SpecIsRunning(`The spec "${specId}" is running, so it cannot be dismissed.`);
      const state = await this.readState(boardFolder);
      state[specId] = { ...entry, state: "dismissed" };
      await this.writeState(boardFolder, state);
      await this.boards.recordSpecAction(boardId, specId, "dismiss-spec");
    });
  }

  /**
   * Starts a run of a spec that is in the queue and not running: marks it running, makes the run's own folder with
   * the spec as it stands and empty scripts, outputs and logs folders, and logs that the user ran it. The spec's ended runs and their outputs stay.
   */
  async startSpecRun(boardId: string, specId: string, runId: string): Promise<StartedSpecRun> {
    return this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const { text, entry } = await this.readQueuedSpec(boardFolder, specId);
      if (entry.state === "running") throw new SpecIsRunning(`The spec "${specId}" is already running.`);
      const runFolder = specRunFolder(specId, runId);
      await writeConfinedFile(boardFolder, runFolder.split("/"), SPEC_RUN_SPEC_FILE, text);
      for (const folder of [SPEC_RUN_SCRIPTS_FOLDER, SPEC_RUN_RESULTS_FOLDER, SPEC_RUN_LOGS_FOLDER]) {
        await ensureConfinedFolder(boardFolder, [...runFolder.split("/"), folder]);
      }
      const state = await this.readState(boardFolder);
      state[specId] = { ...entry, state: "running" };
      await this.writeState(boardFolder, state);
      this.runningSpecs.add(runningSpecKey(boardFolder, specId));
      await this.boards.recordSpecAction(boardId, specId, "run-spec");
      const estimate = readSpecEstimate(text);
      const estimateOutOfDate = entry.estimateOutOfDate === true;
      const upperMinutes = (estimate === null || estimateOutOfDate ? undefined : readEstimateRange(estimate)?.toMinutes) ?? FALLBACK_ESTIMATE_UPPER_MINUTES;
      return {
        title: readSpecTitle(specId, text),
        runFolder,
        estimate,
        estimateOutOfDate,
        overtimeAfterMs: SPEC_OVERTIME_FACTOR * upperMinutes * 60_000,
      };
    });
  }

  /**
   * Records the end of a run of a spec, once: writes the run's manifest from what its folder holds and what the agent
   * said of it, sets the spec's state to the outcome, clears the "estimate out of date" mark when the run rewrote the
   * estimate, and rebuilds the analyses index. Does nothing for a spec whose run already ended.
   */
  async finishSpecRun(boardId: string, specId: string, started: StartedSpecRun, ending: SpecRunEnding): Promise<void> {
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      if (!this.runningSpecs.delete(runningSpecKey(boardFolder, specId))) return;
      const manifest = await buildSpecRunManifest(boardFolder, specId, started, ending);
      await writeConfinedFile(boardFolder, started.runFolder.split("/"), SPEC_RUN_MANIFEST_FILE, JSON.stringify(manifest, null, 2) + "\n");
      const state = await this.readState(boardFolder);
      const entry = state[specId];
      if (entry !== undefined) {
        const text = await readConfinedTextFile(boardFolder, [...JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION], MAX_SPEC_BYTES);
        const isEstimateRewritten = text !== undefined && readSpecEstimate(text) !== started.estimate;
        const { estimateOutOfDate, ...rest } = entry;
        state[specId] = {
          ...rest,
          state: ending.outcome,
          ...(estimateOutOfDate === true && !isEstimateRewritten ? { estimateOutOfDate } : {}),
        };
        await this.writeState(boardFolder, state);
      }
      await rebuildAnalysesIndex(boardFolder);
    });
  }

  /**
   * Turns each shown analysis suggestion card into a spec in the queue, unless `isLegacyAnalysisGoing` reports that
   * its analysis is still running, waiting or waiting for its result card. Returns how many cards were left for later.
   * A card already migrated is skipped, so this can run any number of times.
   */
  async migrateAnalysisSuggestionCards(boardId: string, isLegacyAnalysisGoing: (cardId: string) => Promise<boolean>): Promise<number> {
    const suggestions = await this.boards.readShownAnalysisSuggestions(boardId);
    let leftForLater = 0;
    for (const suggestion of suggestions) {
      if (await isLegacyAnalysisGoing(suggestion.cardId)) {
        leftForLater++;
        continue;
      }
      await this.recordInOrder(() => this.migrateAnalysisSuggestionCard(boardId, suggestion));
    }
    return leftForLater;
  }

  private async migrateAnalysisSuggestionCard(boardId: string, suggestion: AnalysisSuggestion): Promise<void> {
    const boardFolder = await this.boards.boardFolder(boardId);
    const state = await this.readState(boardFolder);
    if (Object.values(state).some((entry) => entry.migratedFromCardId === suggestion.cardId)) return;
    const hasEarlierOutputs = (await verifyConfinedPath(boardFolder, `${ANALYSES_WORK_FOLDER}/${suggestion.cardId}`)) !== undefined;
    const text = writeMigratedSpecText(suggestion, hasEarlierOutputs);
    // A file with the same text is this migration's own, left by an interruption before the state was written.
    let specId = suggestion.cardId;
    for (let copy = 2; state[specId] !== undefined || !(await isSpecNameFreeFor(boardFolder, specId, text)); copy++) {
      specId = `${suggestion.cardId}-${copy}`;
    }
    await writeConfinedFile(boardFolder, JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION, text);
    state[specId] = { state: "proposed", addedAt: new Date().toISOString(), migratedFromCardId: suggestion.cardId };
    await this.writeState(boardFolder, state);
  }

  /** Sets each "running" spec whose run this app did not start to "failed": the app quit during its run. Returns whether any was. */
  private markCutOffRuns(boardFolder: string, state: JobsState): boolean {
    let isChanged = false;
    for (const [specId, entry] of Object.entries(state)) {
      if (entry.state !== "running" || this.runningSpecs.has(runningSpecKey(boardFolder, specId))) continue;
      state[specId] = { ...entry, state: "failed" };
      isChanged = true;
    }
    return isChanged;
  }

  /**
   * Returns the summaries of the spec files of the jobs folder, leaving out links, folders, unreadable files and names
   * that are not spec ids; a file is read again only when its stamp (size, change times and inode) changed.
   */
  private async readSpecSummaries(boardFolder: string): Promise<SpecSummary[]> {
    const jobsFolder = await verifyConfinedPath(boardFolder, JOBS_WORK_FOLDER);
    if (jobsFolder === undefined) return [];
    const summaries: SpecSummary[] = [];
    for (const entry of await readdir(jobsFolder, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(SPEC_FILE_EXTENSION)) continue;
      const id = entry.name.slice(0, -SPEC_FILE_EXTENSION.length);
      if (!isValidSpecId(id)) continue;
      const filePath = path.join(jobsFolder, entry.name);
      const stamp = await readFileStamp(filePath);
      if (stamp === undefined) continue;
      let summary = this.specSummaries.get(filePath);
      if (summary?.stamp !== stamp) {
        const text = await readConfinedTextFile(boardFolder, [...JOBS_WORK_FOLDER.split("/"), entry.name], MAX_SPEC_BYTES);
        if (text === undefined) continue;
        summary = { id, stamp, title: readSpecTitle(id, text), estimate: readSpecEstimate(text) };
        this.specSummaries.set(filePath, summary);
      }
      summaries.push(summary);
    }
    return summaries;
  }

  private async readQueuedSpec(boardFolder: string, specId: string): Promise<{ text: string; entry: JobStateEntry }> {
    const notFound = new BoardNotFound(`No spec "${specId}" is in the queue.`);
    if (!isValidSpecId(specId)) throw notFound;
    const text = await readConfinedTextFile(boardFolder, [...JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION], MAX_SPEC_BYTES);
    const state = await this.readState(boardFolder);
    this.markCutOffRuns(boardFolder, state);
    const entry = state[specId];
    if (text === undefined || entry === undefined || entry.state === "dismissed") throw notFound;
    return { text, entry };
  }

  private async readState(boardFolder: string): Promise<JobsState> {
    const text = await readAppStateText(boardFolder, JOBS_STATE_FILE, MAX_JOBS_STATE_BYTES, this.appDataFolder);
    return text === undefined ? {} : parseJobsState(text);
  }

  private async writeState(boardFolder: string, state: JobsState): Promise<void> {
    await writeAppStatePrivateOnly(boardFolder, JOBS_STATE_FILE, JSON.stringify(state, null, 2) + "\n", this.appDataFolder);
  }

  private recordInOrder<T>(change: () => Promise<T>): Promise<T> {
    const result = this.recording.then(change);
    this.recording = result.then(
      () => {},
      () => {},
    );
    return result;
  }
}

function runningSpecKey(boardFolder: string, specId: string): string {
  return `${boardFolder}\0${specId}`;
}

/**
 * Builds the manifest of an ended run of a spec: the scripts in its scripts folder, the files in its outputs folder
 * and any other file of the run folder that the agent listed in its outputs file, each with the agent's description
 * when it gave one, and the agent's summary.
 */
async function buildSpecRunManifest(boardFolder: string, specId: string, started: StartedSpecRun, ending: SpecRunEnding): Promise<SpecRunManifest> {
  const runSegments = started.runFolder.split("/");
  const reported = parseReportedOutputs(
    await readConfinedTextFile(boardFolder, [...runSegments, SPEC_RUN_OUTPUTS_FILE], MAX_SPEC_RUN_OUTPUTS_BYTES),
  );
  const runFiles = new Set(await listConfinedFiles(boardFolder, runSegments));
  const inRunFolder = (file: string) => `${started.runFolder}/${file.startsWith(`${started.runFolder}/`) ? file.slice(started.runFolder.length + 1) : file}`;
  const scripts = [...runFiles].filter((file) => file.startsWith(`${started.runFolder}/${SPEC_RUN_SCRIPTS_FOLDER}/`));
  const described = new Map(
    reported.outputs
      .map((output) => ({ ...output, file: inRunFolder(output.file), scripts: output.scripts.map(inRunFolder).filter((script) => runFiles.has(script)) }))
      .filter((output) => runFiles.has(output.file))
      .map((output) => [output.file, output]),
  );
  const savedFiles = [...runFiles].filter((file) => file.startsWith(`${started.runFolder}/${SPEC_RUN_RESULTS_FOLDER}/`));
  const outputs = [...new Set([...savedFiles, ...described.keys()])].sort().map((file) => ({
    file,
    description: described.get(file)?.description ?? null,
    scripts: described.get(file)?.scripts ?? [],
  }));
  return {
    specId,
    title: started.title,
    runId: ending.runId,
    startedAt: ending.startedAt,
    endedAt: new Date().toISOString(),
    outcome: ending.outcome,
    agentProgram: ending.agentProgram,
    model: ending.model,
    summary: reported.summary,
    scripts,
    outputs,
    cardIds: ending.cardIds,
  };
}

/** Reads the agent's outputs file; a missing or unreadable one, or a part of it with the wrong shape, counts as saying nothing. */
function parseReportedOutputs(text: string | undefined): { summary: string | null; outputs: { file: string; description: string | null; scripts: string[] }[] } {
  const parsed = parseJsonObject(text);
  const outputs = Array.isArray(parsed?.outputs) ? parsed.outputs : [];
  return {
    summary: typeof parsed?.summary === "string" && parsed.summary.trim() !== "" ? parsed.summary.trim() : null,
    outputs: outputs.flatMap((output: unknown) => {
      const { file, description, scripts } = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
      if (typeof file !== "string") return [];
      return [
        {
          file,
          description: typeof description === "string" && description.trim() !== "" ? description.trim() : null,
          scripts: Array.isArray(scripts) ? scripts.filter((script): script is string => typeof script === "string") : [],
        },
      ];
    }),
  };
}

/** Rewrites the analyses index from the manifests of every run folder of every spec, newest run first. */
async function rebuildAnalysesIndex(boardFolder: string): Promise<void> {
  const manifests: SpecRunManifest[] = [];
  const analysesFolder = await verifyConfinedPath(boardFolder, ANALYSES_WORK_FOLDER);
  for (const specEntry of analysesFolder === undefined ? [] : await readdir(analysesFolder, { withFileTypes: true })) {
    if (!specEntry.isDirectory() || !isValidSpecId(specEntry.name)) continue;
    const runsPath = `${ANALYSES_WORK_FOLDER}/${specEntry.name}/${SPEC_RUNS_FOLDER_NAME}`;
    const runsFolder = await verifyConfinedPath(boardFolder, runsPath);
    for (const runEntry of runsFolder === undefined ? [] : await readdir(runsFolder, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue;
      const text = await readConfinedTextFile(boardFolder, [...runsPath.split("/"), runEntry.name, SPEC_RUN_MANIFEST_FILE], MAX_SPEC_RUN_MANIFEST_BYTES);
      const manifest = parseSpecRunManifest(parseJsonObject(text));
      if (manifest !== undefined && manifest.specId === specEntry.name && manifest.runId === runEntry.name) manifests.push(manifest);
    }
  }
  manifests.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId));
  await writeConfinedFile(boardFolder, ANALYSES_WORK_FOLDER.split("/"), path.basename(ANALYSES_INDEX_FILE), JSON.stringify({ runs: manifests }, null, 2) + "\n");
}

/** Returns the last ended run of each spec that the analyses index lists, by spec id. */
async function readLastRunsBySpec(boardFolder: string): Promise<Map<string, SpecRunReport>> {
  const index = parseJsonObject(await readConfinedTextFile(boardFolder, ANALYSES_INDEX_FILE.split("/"), MAX_ANALYSES_INDEX_BYTES));
  const lastRuns = new Map<string, SpecRunReport>();
  // The index lists the newest run first.
  for (const raw of Array.isArray(index?.runs) ? index.runs : []) {
    const manifest = parseSpecRunManifest(raw);
    if (manifest === undefined || lastRuns.has(manifest.specId)) continue;
    lastRuns.set(manifest.specId, { runId: manifest.runId, outcome: manifest.outcome, cardIds: manifest.cardIds });
  }
  return lastRuns;
}

/** Reads a run manifest, parsed from its file or listed in the analyses index; undefined when it does not have the manifest's shape. */
function parseSpecRunManifest(raw: unknown): SpecRunManifest | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const manifest = raw as Record<string, unknown>;
  const isText = (field: unknown): field is string => typeof field === "string";
  const isTextOrNull = (field: unknown) => field === null || isText(field);
  const isTextList = (field: unknown): field is string[] => Array.isArray(field) && field.every(isText);
  const isOutputList =
    Array.isArray(manifest.outputs) &&
    manifest.outputs.every((output: unknown) => {
      const fields = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
      return isText(fields.file) && isTextOrNull(fields.description) && isTextList(fields.scripts);
    });
  const isValid =
    isText(manifest.specId) &&
    isValidSpecId(manifest.specId) &&
    isText(manifest.title) &&
    isText(manifest.runId) &&
    isText(manifest.startedAt) &&
    isText(manifest.endedAt) &&
    (manifest.outcome === "done" || manifest.outcome === "failed" || manifest.outcome === "stopped") &&
    isTextOrNull(manifest.agentProgram) &&
    isTextOrNull(manifest.model) &&
    isTextOrNull(manifest.summary) &&
    isTextList(manifest.scripts) &&
    isOutputList &&
    isTextList(manifest.cardIds);
  return isValid ? (manifest as unknown as SpecRunManifest) : undefined;
}

function parseJsonObject(text: string | undefined): Record<string, any> | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
}

/** Reports whether no file has the spec's file name, or one that holds exactly `text`. */
async function isSpecNameFreeFor(boardFolder: string, specId: string, text: string): Promise<boolean> {
  const fileName = specId + SPEC_FILE_EXTENSION;
  const existing = await readConfinedTextFile(boardFolder, [...JOBS_WORK_FOLDER.split("/"), fileName], MAX_SPEC_BYTES);
  if (existing !== undefined) return existing === text;
  return (await lstat(path.join(boardFolder, JOBS_WORK_FOLDER, fileName)).catch(() => undefined)) === undefined;
}

function parseJobsState(text: string): JobsState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const state: JobsState = {};
  for (const [specId, raw] of Object.entries(parsed)) {
    if (!isValidSpecId(specId) || typeof raw !== "object" || raw === null) continue;
    const { state: jobState, addedAt, estimateOutOfDate, migratedFromCardId } = raw as Record<string, unknown>;
    if (!JOB_STATES.includes(jobState as JobState) || typeof addedAt !== "string") continue;
    state[specId] = {
      state: jobState as JobState,
      addedAt,
      ...(estimateOutOfDate === true ? { estimateOutOfDate: true } : {}),
      ...(typeof migratedFromCardId === "string" ? { migratedFromCardId } : {}),
    };
  }
  return state;
}
