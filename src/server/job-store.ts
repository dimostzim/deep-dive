// The specs of a board's Jobs queue: one plain-language `<spec-id>.md` file per spec in the board's jobs
// folder, written by runs (and by the migration of analysis suggestion cards), the state of each spec in
// the app-private `jobs-state.json`, and what the runs of the specs saved: one run folder per run under
// `work/analyses/<spec-id>/runs/`, and the app's record of each ended run: kept privately, one file per run, and
// copied into the run folder as its manifest and into the analyses index that lists them all.

import { createHash } from "node:crypto";
import path from "node:path";
import {
  ANALYSES_WORK_FOLDER,
  BoardNotFound,
  ensureAppBoardStateInitialized,
  ensureConfinedFolder,
  InvalidBoardRequest,
  JOBS_WORK_FOLDER,
  listConfinedDirectoryEntries,
  listConfinedFiles,
  NotARealFolder,
  readAppStateText,
  readConfinedFileResult,
  readConfinedTextFile,
  SPEC_RUNS_MIGRATED_MARKER,
  SPEC_RUNS_STATE_FOLDER,
  verifyConfinedPath,
  writeAppStatePrivateOnly,
  writeConfinedFile,
  type AnalysisSuggestion,
  type BoardStore,
} from "./board-store.ts";
import {
  JOB_STATES,
  type EstimateRange,
  type FailedSpecRun,
  type JobState,
  type QueuedJobReport,
  type SpecRunOutcome,
  type SpecRunReport,
} from "../shared/api.ts";

export const JOBS_STATE_FILE = "jobs-state.json";

/** A run of a spec that ended by itself with no card; its summary is in the analyses index. */
export interface SpecRunWithoutCards {
  specId: string;
  runId: string;
  /** A board run was given its summary once and left the findings note as it was. */
  isGivenAgain?: true;
}
/**
 * App-private: the ids of the runs of specs that ended by themselves with no card and whose summary a board run
 * recorded in the findings note, as a JSON list; a board without it counts the runs ended before it as recorded.
 */
const RECORDED_SUMMARIES_FILE = "recorded-spec-run-summaries.json";
/**
 * App-private: the ids of the runs of specs whose summary a board run was given once and did not record, as a JSON
 * list; the next board run is given it once more, after which it counts as recorded.
 */
const SUMMARIES_GIVEN_ONCE_FILE = "spec-run-summaries-given-once.json";
/** Largest spec file the app reads or writes. */
export const MAX_SPEC_BYTES = 256 * 1024;
const MAX_JOBS_STATE_BYTES = 2 * 1024 * 1024;
/** The import of an older board's board-folder manifests examines at most this many folders and reads at most MAX_LEGACY_IMPORT_BYTES. */
export const MAX_LEGACY_RUN_ENTRIES_EXAMINED = 1000;
const MAX_LEGACY_IMPORT_BYTES = 64 * 1024 * 1024;
export const SPEC_FILE_EXTENSION = ".md";
// The shape of a card id, since a spec migrated from an analysis suggestion card keeps the card's id.
const SPEC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_SPEC_ID_BYTES = 200;
/** Estimate written into a spec migrated from an analysis suggestion card, which was made only for analyses of 10 minutes or longer. */
const MIGRATED_SPEC_ESTIMATE = "10 min or longer";
/** The summary that an earlier version wrote into `work/analyses/<card-id>/` once the script of an analysis suggestion card ran to the end. */
const LEGACY_ANALYSIS_RESULT_FILE = "result.json";

/** What an earlier version left in `work/analyses/<card-id>/` of an analysis suggestion card: nothing, the outputs of a run that did not end, or those of a run that ran to the end. */
type LegacyAnalysisOutputs = "none" | "unfinished" | "finished";

/** Board-relative path of the analyses index: every ended run of a spec, newest first, rebuilt by the app from the run manifests. */
export const ANALYSES_INDEX_FILE = `${ANALYSES_WORK_FOLDER}/index.json`;
/** In a run folder: the spec as it stood when the run started, written by the app. */
export const SPEC_RUN_SPEC_FILE = "spec.md";
/** In a run folder: how the agent says the analysis ended, its summary and list of outputs, `{"outcome", "summary", "outputs": [{"file", "description", "scripts"}]}`. */
export const SPEC_RUN_OUTPUTS_FILE = "outputs.json";
/** The outcomes an agent can report in the outputs file of a run of a spec. */
const REPORTED_SPEC_RUN_OUTCOMES = ["done", "failed"] as const;
type ReportedSpecRunOutcome = (typeof REPORTED_SPEC_RUN_OUTCOMES)[number];
/** In a run folder: a copy of the app's private record of the run, written when the run ends. */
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
/** Largest record of one ended run; a record that would be larger lists fewer of the run's files. */
const MAX_SPEC_RUN_MANIFEST_BYTES = 1024 * 1024;
/** A record that is still too large with no file listed keeps at least this much of the spec's title. */
const MIN_TITLE_CHARACTERS_KEPT = 100;
/** The analyses index lists the last run of every spec, and other runs only while it stays under this size. */
const MAX_ANALYSES_INDEX_BYTES = 8 * 1024 * 1024;
const SPEC_RUN_RECORD_EXTENSION = ".json";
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
  /** The cards the run made: those shown when it succeeded, else all it wrote, which are not shown. */
  cardIds: string[];
  /** Why a failed run failed. */
  reason?: string;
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
  /** Why a failed run failed. */
  reason?: string;
  /** How many paths of the run's files the manifest leaves out to stay under its size limit. */
  filesLeftOut?: number;
}

interface JobStateEntry {
  state: JobState;
  /** The run going while the state is "running"; its private record, once written, tells how it ended. */
  runId?: string;
  /** When the app first saw the spec file, as an ISO date; the queue lists the newest first. */
  addedAt: string;
  estimateOutOfDate?: true;
  /** The analysis suggestion card this spec was migrated from. */
  migratedFromCardId?: string;
}

type JobsState = Map<string, JobStateEntry>;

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
 * Returns the time range of an estimate such as "about 10-30 min", "1-2 h", "1 h 30 min" or "30 min to 2 h", in
 * minutes, with no upper end for one such as "10 min or longer"; undefined when it names no time, or several times
 * that are not one range.
 */
export function readEstimateRange(estimate: string): EstimateRange | undefined {
  const terms = /(\d+(?:\.\d+)?)(?:\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?))?\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|h|days?|d)\b/gi;
  const times: { from: number; to: number; unitMinutes: number; isRange: boolean; end: number }[] = [];
  for (const match of estimate.matchAll(terms)) {
    const [text, low, high, unit] = match;
    const first = unit!.toLowerCase()[0];
    const unitMinutes = first === "s" ? 1 / 60 : first === "m" ? 1 : first === "h" ? 60 : 24 * 60;
    const term = { from: Number(low) * unitMinutes, to: Number(high ?? low) * unitMinutes, unitMinutes, isRange: high !== undefined, end: match.index + text.length };
    const previous = times.at(-1);
    const between = previous === undefined ? "" : estimate.slice(previous.end, match.index);
    if (previous !== undefined && !previous.isRange && !term.isRange && unitMinutes < previous.unitMinutes && /^\s*(?:and\s+)?$/i.test(between)) {
      // A smaller unit right after a time adds to it, as in "1 h 30 min".
      times[times.length - 1] = { ...term, from: previous.from + term.from, to: previous.to + term.to };
    } else if (previous !== undefined && !previous.isRange && !term.isRange && /^\s*(?:-|–|—|to)\s*$/i.test(between)) {
      times[times.length - 1] = { ...term, from: previous.from, isRange: true };
    } else {
      times.push(term);
    }
  }
  if (times.length !== 1) return undefined;
  const isOpenEnded = /\bor (?:longer|more)\b|\bat least\b|\+/i.test(estimate);
  const fromMinutes = times[0]!.from;
  const toMinutes = isOpenEnded ? null : times[0]!.to;
  if (toMinutes !== null ? toMinutes <= 0 : fromMinutes <= 0) return undefined;
  return { fromMinutes, toMinutes };
}

/** Returns the board-relative folder of one run of a spec. */
export function specRunFolder(specId: string, runId: string): string {
  return `${ANALYSES_WORK_FOLDER}/${specId}/${SPEC_RUNS_FOLDER_NAME}/${runId}`;
}

/** Says whether a file of a spec run is compiled Python, which Python leaves in a __pycache__ folder when a script imports a module of the scripts folder: neither a script nor a result. */
export function isCompiledPythonFile(file: string): boolean {
  return file.endsWith(".pyc") || file.split("/").includes("__pycache__");
}

/** Returns the run folder of a board-relative path in the scripts folder of a spec run, or undefined for any other path. */
export function findSpecRunFolderOfScript(scriptPath: string): string | undefined {
  const [specId, runs, runId, scripts, ...rest] = scriptPath.startsWith(`${ANALYSES_WORK_FOLDER}/`) ? scriptPath.slice(ANALYSES_WORK_FOLDER.length + 1).split("/") : [];
  if (specId === undefined || runId === undefined || runs !== SPEC_RUNS_FOLDER_NAME || scripts !== SPEC_RUN_SCRIPTS_FOLDER || rest.length === 0) return undefined;
  return specRunFolder(specId, runId);
}

/** Writes the spec that an analysis suggestion card becomes, keeping its reason and its script, and pointing to the outputs of its earlier run. */
export function writeMigratedSpecText(suggestion: AnalysisSuggestion, earlierOutputs: LegacyAnalysisOutputs): string {
  const title = suggestion.title ?? suggestion.cardId;
  const longestBacktickRun = Math.max(0, ...(suggestion.code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  const packagesLine =
    suggestion.packages === undefined || suggestion.packages.length === 0
      ? ""
      : `\nPython packages the script imports: ${suggestion.packages.join(", ")}.\n`;
  const outputFolder = `${ANALYSES_WORK_FOLDER}/${suggestion.cardId}`;
  const earlierOutputsLine =
    earlierOutputs === "finished"
      ? ` Its script already ran to the end: the summary of the result is in ${outputFolder}/${LEGACY_ANALYSIS_RESULT_FILE} and the files it saved are in ${outputFolder}/. Reuse them instead of running the script again.`
      : earlierOutputs === "unfinished"
        ? ` Outputs of an earlier run of its script are in ${outputFolder}/.`
        : "";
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
  /** Each private run record read, by its path, with its stamp; undefined when it is damaged. */
  private readonly runRecords = new Map<string, { stamp: string; manifest: SpecRunManifest | undefined }>();
  /** The records of ended runs that could not be written yet, as `<board folder>\0<record name>`; the next read of Jobs writes them. */
  private readonly unwrittenRunRecords = new Map<string, SpecRunManifest>();

  constructor(boards: BoardStore, appDataFolder: string) {
    this.boards = boards;
    this.appDataFolder = appDataFolder;
  }

  /**
   * Returns the board's specs that are not dismissed, newest first, each with its run going (from `activeRuns`, by
   * spec id) and its ended runs; records specs seen for the first time.
   */
  async readJobs(boardId: string, activeRuns: ReadonlyMap<string, QueuedJobReport["run"]> = new Map()): Promise<QueuedJobReport[]> {
    return this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      await this.writeUnwrittenRunRecords(boardFolder).catch((error: unknown) =>
        console.warn(`Writing the record of an ended spec run of "${boardFolder}" failed again:`, error),
      );
      const specs = await this.readSpecSummaries(boardFolder);
      const state = await this.readState(boardFolder);
      const records = await this.readRunRecords(boardFolder);
      const unseen = specs.filter((spec) => !state.has(spec.id));
      const { isChanged: isStateChanged, recovered } = this.markCutOffRuns(boardFolder, state, records);
      if (unseen.length > 0) {
        const addedAt = new Date().toISOString();
        for (const spec of unseen) state.set(spec.id, { state: "proposed", addedAt });
      }
      if (unseen.length > 0 || isStateChanged) await this.writeState(boardFolder, state);
      if (recovered.length > 0) await this.writeMirrors(boardFolder, recovered);
      const lastRuns = lastRunsBySpecFromManifests(records);
      return specs
        .filter((spec) => state.get(spec.id)!.state !== "dismissed")
        .sort((a, b) => state.get(b.id)!.addedAt.localeCompare(state.get(a.id)!.addedAt) || a.id.localeCompare(b.id))
        .map((spec): QueuedJobReport => {
          const entry = state.get(spec.id)!;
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
    });
  }

  /** Returns the ids of the spec files of the jobs folder whose id starts with `prefix`, such as the specs one run wrote. */
  async readSpecIdsStartingWith(boardFolder: string, prefix: string): Promise<string[]> {
    return (await this.readSpecSummaries(boardFolder)).map((spec) => spec.id).filter((id) => id.startsWith(prefix));
  }

  /** Returns, by spec id, when the app first saw each spec of the board, as an ISO date. */
  async readAddedTimes(boardId: string): Promise<Map<string, string>> {
    const state = await this.readState(await this.boards.boardFolder(boardId));
    return new Map([...state].map(([specId, entry]) => [specId, entry.addedAt]));
  }

  /** Returns the runs of specs of the board whose saved outcome is failed. */
  async readFailedRuns(boardId: string): Promise<FailedSpecRun[]> {
    const records = await this.readRunRecords(await this.boards.boardFolder(boardId));
    return records
      .filter((record) => record.outcome === "failed")
      .map((record) => ({ specId: record.specId, title: record.title, endedAt: record.endedAt, reason: record.reason ?? null }));
  }

  /** Returns the text of a spec that is in the queue. */
  async readSpecText(boardId: string, specId: string): Promise<string> {
    const boardFolder = await this.boards.boardFolder(boardId);
    return (await this.readQueuedSpec(boardFolder, specId)).text;
  }

  /** Replaces the text of a spec that is in the queue, marking it edited and its estimate out of date, and logs the edit. */
  async writeSpecText(boardId: string, specId: string, text: string): Promise<void> {
    if (Buffer.byteLength(text) > MAX_SPEC_BYTES) throw new InvalidBoardRequest(`An analysis plan can hold at most ${MAX_SPEC_BYTES / 1024} KiB.`);
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const { entry } = await this.readQueuedSpec(boardFolder, specId);
      if (entry.state === "running") throw new SpecIsRunning(`The analysis plan "${specId}" is running, so it cannot be edited.`);
      await writeConfinedFile(boardFolder, JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION, text);
      const state = await this.readState(boardFolder);
      state.set(specId, { ...entry, state: "edited", estimateOutOfDate: true });
      await this.writeState(boardFolder, state);
      await this.boards.recordSpecAction(boardId, specId, "edit-spec");
    });
  }

  /** Takes a spec out of the queue and logs it; its file stays in the jobs folder. */
  async dismissSpec(boardId: string, specId: string): Promise<void> {
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const { entry } = await this.readQueuedSpec(boardFolder, specId);
      if (entry.state === "running") throw new SpecIsRunning(`The analysis plan "${specId}" is running, so it cannot be dismissed.`);
      const state = await this.readState(boardFolder);
      state.set(specId, { ...entry, state: "dismissed" });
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
      if (entry.state === "running") throw new SpecIsRunning(`The analysis plan "${specId}" is already running.`);
      const runFolder = specRunFolder(specId, runId);
      await writeConfinedFile(boardFolder, runFolder.split("/"), SPEC_RUN_SPEC_FILE, text);
      for (const folder of [SPEC_RUN_SCRIPTS_FOLDER, SPEC_RUN_RESULTS_FOLDER, SPEC_RUN_LOGS_FOLDER]) {
        await ensureConfinedFolder(boardFolder, [...runFolder.split("/"), folder]);
      }
      const state = await this.readState(boardFolder);
      const key = runningSpecKey(boardFolder, specId);
      state.set(specId, { ...entry, state: "running", runId });
      await this.writeState(boardFolder, state);
      this.runningSpecs.add(key);
      try {
        await this.boards.recordSpecAction(boardId, specId, "run-spec");
      } catch (error) {
        this.runningSpecs.delete(key);
        const rollbackState = await this.readState(boardFolder).catch(() => state);
        rollbackState.set(specId, entry);
        await this.writeState(boardFolder, rollbackState).catch(() => {});
        throw error;
      }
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
   * Records the end of a run of a spec, once: writes the run's private record from what its folder holds and what the
   * agent said of it, sets the spec's state to the outcome, clears the "estimate out of date" mark when the run
   * rewrote the estimate, and copies the record into the run folder and the analyses index. Does nothing for a spec
   * whose run already ended. A record that cannot be written is kept in memory and written at the next read of Jobs;
   * the error is thrown after the rest is done.
   */
  async finishSpecRun(boardId: string, specId: string, started: StartedSpecRun, ending: SpecRunEnding): Promise<void> {
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const key = runningSpecKey(boardFolder, specId);
      if (!this.runningSpecs.has(key)) return;
      // A board from before the list of recorded summaries gets it now, so that it never holds the run ending here.
      await this.listRecordedSummariesOnce(boardFolder).catch((error: unknown) =>
        console.warn(`Making the list of recorded summaries of "${boardFolder}" failed:`, error),
      );
      let manifest: SpecRunManifest;
      try {
        manifest = fitManifestInSize(await buildSpecRunManifest(boardFolder, specId, started, ending));
      } catch (error) {
        this.runningSpecs.delete(key);
        throw error;
      }
      // A spec left "running" by an interruption or a failed write takes the outcome of its record, written or kept here.
      this.unwrittenRunRecords.set(unwrittenRunRecordKey(boardFolder, manifest), manifest);
      this.runningSpecs.delete(key);
      const recordFailure = await this.writeUnwrittenRunRecords(boardFolder).catch((error: unknown) => error);
      const state = await this.readState(boardFolder);
      const entry = state.get(specId);
      if (entry !== undefined) {
        const text = await readConfinedTextFile(boardFolder, [...JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION], MAX_SPEC_BYTES);
        const isEstimateRewritten = text !== undefined && readSpecEstimate(text) !== started.estimate;
        state.set(specId, endedEntry(entry, ending.outcome, entry.estimateOutOfDate === true && !isEstimateRewritten));
        await this.writeState(boardFolder, state);
      }
      await this.writeMirrors(boardFolder, [manifest]);
      if (recordFailure !== undefined) throw recordFailure;
    });
  }

  /**
   * The runs of specs that ended by themselves with no card and whose summary no board run recorded in the findings
   * note yet, oldest first, from the private records of the runs, each marked when a board run was given it once already.
   */
  async readUnrecordedSummaries(boardFolder: string): Promise<SpecRunWithoutCards[]> {
    if (this.boards.appDataFolder === undefined) return [];
    return this.recordInOrder(async () => {
      const recorded = await this.listRecordedSummariesOnce(boardFolder);
      const givenOnce = await this.readRunIdList(boardFolder, SUMMARIES_GIVEN_ONCE_FILE);
      return (await this.readRunsWithoutCards(boardFolder))
        .filter(({ runId }) => !recorded.has(runId))
        .map((run) => (givenOnce?.has(run.runId) === true ? { ...run, isGivenAgain: true } : run));
    });
  }

  /**
   * Settles the summaries a board run that ended by itself was given. One counts as recorded when the accepted findings
   * note `findings.text` names its run or its spec, or changed in the run (`findings.isChanged`), and otherwise once a
   * board run was given it a second time; until then the next board run is given it once more.
   */
  async settleSummaries(boardFolder: string, runs: readonly SpecRunWithoutCards[], findings: { text: string; isChanged: boolean }): Promise<void> {
    if (runs.length === 0 || this.boards.appDataFolder === undefined) return;
    await this.recordInOrder(async () => {
      const recorded = await this.listRecordedSummariesOnce(boardFolder);
      const givenOnce = (await this.readRunIdList(boardFolder, SUMMARIES_GIVEN_ONCE_FILE)) ?? new Set<string>();
      const isRecorded = ({ specId, runId }: SpecRunWithoutCards) =>
        findings.isChanged || findings.text.includes(runId) || findings.text.includes(specId) || givenOnce.has(runId);
      const nowRecorded = runs.filter(isRecorded).map(({ runId }) => runId);
      const givenNow = runs.filter((run) => !isRecorded(run)).map(({ runId }) => runId);
      if (nowRecorded.length > 0) await this.writeRecordedSummaries(boardFolder, [...recorded, ...nowRecorded]);
      const nextGivenOnce = [...givenOnce, ...givenNow].filter((runId) => !nowRecorded.includes(runId));
      if (JSON.stringify(nextGivenOnce) !== JSON.stringify([...givenOnce])) {
        await writeAppStatePrivateOnly(boardFolder, SUMMARIES_GIVEN_ONCE_FILE, JSON.stringify([...new Set(nextGivenOnce)], null, 2) + "\n", this.appDataFolder);
      }
    });
  }

  /** The runs of specs that ended by themselves with no card, oldest first. */
  private async readRunsWithoutCards(boardFolder: string): Promise<SpecRunWithoutCards[]> {
    return (await this.readRunRecords(boardFolder))
      .filter((record) => record.outcome === "done" && record.cardIds.length === 0)
      .reverse()
      .map(({ specId, runId }) => ({ specId, runId }));
  }

  /**
   * The runs whose summary counts as recorded. A board from before this list gets it from the runs that ended before,
   * once: a run that ends later is never in it unless a board run recorded its summary.
   */
  private async listRecordedSummariesOnce(boardFolder: string): Promise<Set<string>> {
    const recorded = await this.readRecordedSummaries(boardFolder);
    if (recorded !== undefined) return recorded;
    const runIds = (await this.readRunsWithoutCards(boardFolder)).map(({ runId }) => runId);
    await this.writeRecordedSummaries(boardFolder, runIds);
    return new Set(runIds);
  }

  private async readRecordedSummaries(boardFolder: string): Promise<Set<string> | undefined> {
    return this.readRunIdList(boardFolder, RECORDED_SUMMARIES_FILE);
  }

  /** The run ids an app-private list holds; undefined when it is missing or not a JSON list. */
  private async readRunIdList(boardFolder: string, fileName: string): Promise<Set<string> | undefined> {
    const text = await readAppStateText(boardFolder, fileName, MAX_JOBS_STATE_BYTES, this.appDataFolder);
    if (text === undefined) return undefined;
    const runIds = parseJsonList(text);
    if (runIds === undefined) {
      console.warn(`The ${fileName} of "${boardFolder}" is not a JSON list; it is made again.`);
      return undefined;
    }
    return new Set(runIds.filter((runId): runId is string => typeof runId === "string"));
  }

  private async writeRecordedSummaries(boardFolder: string, runIds: readonly string[]): Promise<void> {
    await writeAppStatePrivateOnly(boardFolder, RECORDED_SUMMARIES_FILE, JSON.stringify([...new Set(runIds)], null, 2) + "\n", this.appDataFolder);
  }

  /**
   * Turns each analysis suggestion card of an earlier version on the board into a spec in the queue. A card already
   * migrated is skipped, so this runs on every read of the board, and reads that overlap migrate a card once.
   */
  async migrateAnalysisSuggestionCards(boardId: string): Promise<void> {
    const suggestions = await this.boards.readAnalysisSuggestions(boardId);
    if (suggestions.length === 0) return;
    await this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      for (const suggestion of suggestions) await this.migrateAnalysisSuggestionCard(boardFolder, suggestion);
    });
  }

  private async migrateAnalysisSuggestionCard(boardFolder: string, suggestion: AnalysisSuggestion): Promise<void> {
    const state = await this.readState(boardFolder);
    if ([...state.values()].some((entry) => entry.migratedFromCardId === suggestion.cardId)) return;
    const outputFolder = `${ANALYSES_WORK_FOLDER}/${suggestion.cardId}`;
    const earlierOutputs: LegacyAnalysisOutputs =
      (await verifyConfinedPath(boardFolder, `${outputFolder}/${LEGACY_ANALYSIS_RESULT_FILE}`)) !== undefined
        ? "finished"
        : (await verifyConfinedPath(boardFolder, outputFolder)) !== undefined
          ? "unfinished"
          : "none";
    const text = writeMigratedSpecText(suggestion, earlierOutputs);
    // A file with the same text is this migration's own, left by an interruption before the state was written.
    let specId = suggestion.cardId;
    for (let copy = 2; state.has(specId) || !(await isSpecNameFreeFor(boardFolder, specId, text)); copy++) {
      specId = `${suggestion.cardId}-${copy}`;
    }
    await writeConfinedFile(boardFolder, JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION, text);
    state.set(specId, { state: "proposed", addedAt: new Date().toISOString(), migratedFromCardId: suggestion.cardId });
    await this.writeState(boardFolder, state);
  }

  /**
   * Ends each "running" spec whose run this app is not running: with the outcome of the run's private record when the
   * app recorded the run's end before it was interrupted, and otherwise as "failed", since the app quit during the run.
   * Returns whether any spec was ended, and the records of the runs ended from their record.
   */
  private markCutOffRuns(boardFolder: string, state: JobsState, records: readonly SpecRunManifest[]): { isChanged: boolean; recovered: SpecRunManifest[] } {
    let isChanged = false;
    const recovered: SpecRunManifest[] = [];
    for (const [specId, entry] of state.entries()) {
      if (entry.state !== "running" || this.runningSpecs.has(runningSpecKey(boardFolder, specId))) continue;
      const record = records.find((manifest) => manifest.specId === specId && manifest.runId === entry.runId);
      if (record !== undefined) recovered.push(record);
      state.set(specId, endedEntry(entry, record?.outcome ?? "failed", entry.estimateOutOfDate === true));
      isChanged = true;
    }
    return { isChanged, recovered };
  }

  /**
   * Returns the summaries of the spec files of the jobs folder, leaving out links, folders, unreadable files and names
   * that are not spec ids; a file is read again only when its stamp (size, change times and inode) changed.
   */
  private async readSpecSummaries(boardFolder: string): Promise<SpecSummary[]> {
    const jobsSegments = JOBS_WORK_FOLDER.split("/");
    const entries = await listConfinedDirectoryEntries(boardFolder, jobsSegments);
    if (entries === undefined) return [];
    const summaries: SpecSummary[] = [];
    for (const entry of entries) {
      if (entry.kind !== "file" || entry.stamp === null || !entry.name.endsWith(SPEC_FILE_EXTENSION)) continue;
      const id = entry.name.slice(0, -SPEC_FILE_EXTENSION.length);
      if (!isValidSpecId(id)) continue;
      const cacheKey = `${boardFolder}\0${JOBS_WORK_FOLDER}/${entry.name}`;
      let summary = this.specSummaries.get(cacheKey);
      if (summary?.stamp !== entry.stamp) {
        const text = await readConfinedTextFile(boardFolder, [...jobsSegments, entry.name], MAX_SPEC_BYTES);
        if (text === undefined) continue;
        summary = { id, stamp: entry.stamp, title: readSpecTitle(id, text), estimate: readSpecEstimate(text) };
        this.specSummaries.set(cacheKey, summary);
      }
      summaries.push(summary);
    }
    return summaries;
  }

  private async readQueuedSpec(boardFolder: string, specId: string): Promise<{ text: string; entry: JobStateEntry }> {
    const notFound = new BoardNotFound(`No analysis plan "${specId}" is in the queue.`);
    if (!isValidSpecId(specId)) throw notFound;
    const text = await readConfinedTextFile(boardFolder, [...JOBS_WORK_FOLDER.split("/"), specId + SPEC_FILE_EXTENSION], MAX_SPEC_BYTES);
    const state = await this.readState(boardFolder);
    this.markCutOffRuns(boardFolder, state, await this.readRunRecords(boardFolder));
    const entry = state.get(specId);
    if (text === undefined || entry === undefined || entry.state === "dismissed") throw notFound;
    return { text, entry };
  }

  private async readState(boardFolder: string): Promise<JobsState> {
    const text = await readAppStateText(boardFolder, JOBS_STATE_FILE, MAX_JOBS_STATE_BYTES, this.appDataFolder);
    return text === undefined ? new Map() : parseJobsState(text);
  }

  private async writeState(boardFolder: string, state: JobsState): Promise<void> {
    const serialized = Object.create(null) as Record<string, JobStateEntry>;
    for (const [specId, entry] of state.entries()) serialized[specId] = entry;
    await writeAppStatePrivateOnly(boardFolder, JOBS_STATE_FILE, JSON.stringify(serialized, null, 2) + "\n", this.appDataFolder);
  }

  /**
   * Returns the private records of the board's ended spec runs, newest first, leaving out damaged ones with a warning.
   * On an older board that has no records yet, first imports its board-folder manifests once.
   */
  private async readRunRecords(boardFolder: string): Promise<SpecRunManifest[]> {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, this.appDataFolder);
    const marker = await readConfinedFileResult(stateDir, [SPEC_RUNS_MIGRATED_MARKER], 16);
    if (marker.status === "missing") await this.importLegacyManifests(boardFolder, stateDir);
    const records: SpecRunManifest[] = [];
    for (const entry of (await listConfinedDirectoryEntries(stateDir, [SPEC_RUNS_STATE_FOLDER])) ?? []) {
      if (!entry.name.endsWith(SPEC_RUN_RECORD_EXTENSION)) continue;
      const cacheKey = `${stateDir}\0${entry.name}`;
      let cached = this.runRecords.get(cacheKey);
      if (cached === undefined || cached.stamp !== entry.stamp) {
        cached = { stamp: entry.stamp ?? "", manifest: await readRunRecord(stateDir, entry.name) };
        this.runRecords.set(cacheKey, cached);
      }
      if (cached.manifest !== undefined) records.push(cached.manifest);
    }
    for (const [key, manifest] of this.unwrittenRunRecords) {
      if (key.startsWith(`${boardFolder}\0`)) records.push(manifest);
    }
    sortManifestsNewestFirst(records);
    return records;
  }

  /** Writes the kept records of the board's ended runs; one that fails stays kept, and the first failure is thrown. */
  private async writeUnwrittenRunRecords(boardFolder: string): Promise<void> {
    let failure: unknown;
    for (const [key, manifest] of this.unwrittenRunRecords) {
      if (!key.startsWith(`${boardFolder}\0`)) continue;
      try {
        await this.writeRunRecord(boardFolder, manifest);
        this.unwrittenRunRecords.delete(key);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) throw failure;
  }

  private async writeRunRecord(boardFolder: string, manifest: SpecRunManifest): Promise<void> {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, this.appDataFolder);
    await writeConfinedFile(stateDir, [SPEC_RUNS_STATE_FOLDER], runRecordName(manifest.specId, manifest.runId), serializeManifest(manifest), 0o600);
  }

  /**
   * Imports the manifests that an older board kept only in its board folder as private records, examining at most
   * MAX_LEGACY_RUN_ENTRIES_EXAMINED folders in name order and reading at most MAX_LEGACY_IMPORT_BYTES, then marks the
   * board as imported. A run that already has a private record, even a damaged one, keeps it.
   */
  private async importLegacyManifests(boardFolder: string, stateDir: string): Promise<void> {
    const recorded = new Set(((await listConfinedDirectoryEntries(stateDir, [SPEC_RUNS_STATE_FOLDER])) ?? []).map((entry) => entry.name));
    const analysesSegments = ANALYSES_WORK_FOLDER.split("/");
    let entriesLeft = MAX_LEGACY_RUN_ENTRIES_EXAMINED;
    let bytesLeft = MAX_LEGACY_IMPORT_BYTES;
    const listSorted = async (segments: string[]) =>
      ((await listConfinedDirectoryEntries(boardFolder, segments)) ?? []).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    examine: for (const specEntry of await listSorted(analysesSegments)) {
      if (entriesLeft-- <= 0 || bytesLeft <= 0) break;
      if (specEntry.kind !== "dir" || !isValidSpecId(specEntry.name)) continue;
      const runsSegments = [...analysesSegments, specEntry.name, SPEC_RUNS_FOLDER_NAME];
      for (const runEntry of await listSorted(runsSegments)) {
        if (entriesLeft-- <= 0 || bytesLeft <= 0) break examine;
        if (runEntry.kind !== "dir" || !isValidRunId(runEntry.name) || recorded.has(runRecordName(specEntry.name, runEntry.name))) continue;
        const read = await readConfinedFileResult(boardFolder, [...runsSegments, runEntry.name, SPEC_RUN_MANIFEST_FILE], MAX_SPEC_RUN_MANIFEST_BYTES);
        if (read.status !== "ok") continue;
        bytesLeft -= read.data.length;
        const manifest = parseSpecRunManifest(parseJsonObject(read.data.toString("utf8")));
        if (manifest !== undefined && manifest.specId === specEntry.name && manifest.runId === runEntry.name) {
          await this.writeRunRecord(boardFolder, manifest);
        }
      }
    }
    if (entriesLeft < 0 || bytesLeft <= 0) {
      console.warn(`Importing the spec run manifests of "${boardFolder}" stopped at its limit; later runs are not listed in Jobs.`);
    }
    await writeConfinedFile(stateDir, [], SPEC_RUNS_MIGRATED_MARKER, "1\n", 0o600);
  }

  /**
   * Rebuilds the analyses index from the private records when it differs from them, such as after a failed write or
   * a run that changed it, so that the run about to start reads what Jobs shows. A board with no record and no index
   * keeps none.
   */
  async refreshAnalysesIndex(boardFolder: string): Promise<void> {
    if (this.boards.appDataFolder === undefined) return;
    await this.recordInOrder(async () => {
      const records = await this.readRunRecords(boardFolder);
      const indexSegments = ANALYSES_INDEX_FILE.split("/");
      const current = await readConfinedFileResult(boardFolder, indexSegments, 2 * MAX_ANALYSES_INDEX_BYTES);
      if (records.length === 0 && current.status === "missing") return;
      const index = serializeAnalysesIndex(records);
      if (current.status === "ok" && current.data.toString("utf8") === index) return;
      await this.writeAnalysesIndex(boardFolder, index);
    });
  }

  /** Copies the records of `ended` into their run folders and rebuilds the analyses index from the private records; a copy that fails is only warned about. */
  private async writeMirrors(boardFolder: string, ended: readonly SpecRunManifest[]): Promise<void> {
    for (const manifest of ended) {
      await writeConfinedFile(boardFolder, specRunFolder(manifest.specId, manifest.runId).split("/"), SPEC_RUN_MANIFEST_FILE, serializeManifest(manifest)).catch(
        (error: unknown) => console.warn(`Copying the record of the run "${manifest.runId}" of the spec "${manifest.specId}" into its run folder failed:`, error),
      );
    }
    await this.writeAnalysesIndex(boardFolder, serializeAnalysesIndex(await this.readRunRecords(boardFolder)));
  }

  /** Writes the analyses index; a write that fails is only warned about, and the next run's start writes it again. */
  private async writeAnalysesIndex(boardFolder: string, index: string): Promise<void> {
    await writeConfinedFile(boardFolder, ANALYSES_WORK_FOLDER.split("/"), path.basename(ANALYSES_INDEX_FILE), index).catch((error: unknown) =>
      console.warn(`Rebuilding the analyses index of "${boardFolder}" failed:`, error),
    );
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

function unwrittenRunRecordKey(boardFolder: string, manifest: SpecRunManifest): string {
  return `${boardFolder}\0${runRecordName(manifest.specId, manifest.runId)}`;
}

function runningSpecKey(boardFolder: string, specId: string): string {
  return `${boardFolder}\0${specId}`;
}

/** Run ids have the shape of spec ids, so a record's file name `<spec-id>.<run-id>.json` names both. */
function isValidRunId(runId: string): boolean {
  return isValidSpecId(runId);
}

function runRecordName(specId: string, runId: string): string {
  return `${specId}.${runId}${SPEC_RUN_RECORD_EXTENSION}`;
}

/**
 * Returns the outputs of a spec run, each with the scripts that made it, by their paths in the board folder: as the
 * manifest in its run folder lists them, or, when the manifest leaves out files to stay under its size limit or cannot
 * be read, as the outputs file of the run lists them. Undefined when neither can be read.
 */
export async function readSpecRunOutputs(boardFolder: string, runFolder: string): Promise<SpecRunManifest["outputs"] | undefined> {
  const runSegments = runFolder.split("/");
  const read = await readConfinedFileResult(boardFolder, [...runSegments, SPEC_RUN_MANIFEST_FILE], MAX_SPEC_RUN_MANIFEST_BYTES);
  const manifest = read.status === "ok" ? parseSpecRunManifest(parseJsonObject(read.data.toString("utf8"))) : undefined;
  if (manifest !== undefined && manifest.filesLeftOut === undefined) return manifest.outputs;
  const reportedText = await readConfinedTextFile(boardFolder, [...runSegments, SPEC_RUN_OUTPUTS_FILE], MAX_SPEC_RUN_OUTPUTS_BYTES);
  if (reportedText === undefined) return undefined;
  return parseReportedOutputs(reportedText).outputs.map((output) => ({
    ...output,
    file: placeInRunFolder(runFolder, output.file),
    scripts: output.scripts.map((script) => placeInRunFolder(runFolder, script)),
  }));
}

/** The path in the board folder of a file of a run, which the agent names by its path in the run folder or in the board folder. */
function placeInRunFolder(runFolder: string, file: string): string {
  return `${runFolder}/${file.startsWith(`${runFolder}/`) ? file.slice(runFolder.length + 1) : file}`;
}

/** Reads one private run record; undefined, with a warning, when it is not a readable file of a run of its name. */
async function readRunRecord(stateDir: string, name: string): Promise<SpecRunManifest | undefined> {
  const read = await readConfinedFileResult(stateDir, [SPEC_RUNS_STATE_FOLDER, name], MAX_SPEC_RUN_MANIFEST_BYTES);
  const manifest = read.status === "ok" ? parseSpecRunManifest(parseJsonObject(read.data.toString("utf8"))) : undefined;
  if (manifest !== undefined && runRecordName(manifest.specId, manifest.runId) === name) return manifest;
  console.warn(`The record "${path.join(stateDir, SPEC_RUNS_STATE_FOLDER, name)}" of an ended spec run is damaged (${read.status === "ok" ? "not a run record" : read.status}), so Jobs leaves it out.`);
  return undefined;
}

/** Returns the entry of a spec whose run ended with `outcome`, with the "estimate out of date" mark only when `isEstimateOutOfDate`. */
function endedEntry(entry: JobStateEntry, outcome: JobState, isEstimateOutOfDate: boolean): JobStateEntry {
  return {
    state: outcome,
    addedAt: entry.addedAt,
    ...(isEstimateOutOfDate ? { estimateOutOfDate: true } : {}),
    ...(entry.migratedFromCardId !== undefined ? { migratedFromCardId: entry.migratedFromCardId } : {}),
  };
}

function serializeManifest(manifest: SpecRunManifest): string {
  return JSON.stringify(manifest, null, 2) + "\n";
}

/**
 * Returns the manifest with as many of its paths as fit under the size limit, counting those left out; the run folder
 * still holds them all. It leaves out first the scripts of each output, then the scripts and the outputs without a
 * description, then the outputs with one, and last shortens the summary and the title, so that the outcome is always recorded.
 */
function fitManifestInSize(manifest: SpecRunManifest): SpecRunManifest {
  const fits = (candidate: SpecRunManifest) => Buffer.byteLength(serializeManifest(candidate)) <= MAX_SPEC_RUN_MANIFEST_BYTES;
  if (fits(manifest)) return manifest;
  const countPaths = (candidate: SpecRunManifest) => candidate.scripts.length + candidate.outputs.reduce((total, output) => total + 1 + output.scripts.length, 0);
  const allPaths = countPaths(manifest);
  /** The first of `shorten(kept)`, for `kept` from `count` halving down to 0, that fits; the one for 0 when none does. */
  const shortenUntilFits = (count: number, shorten: (kept: number) => SpecRunManifest): SpecRunManifest => {
    for (let kept = count; ; kept = Math.floor(kept / 2)) {
      const candidate = shorten(kept);
      const leftOut = allPaths - countPaths(candidate);
      const counted = leftOut > 0 ? { ...candidate, filesLeftOut: leftOut } : candidate;
      if (kept === 0 || fits(counted)) return counted;
    }
  };
  const longestScriptList = Math.max(0, ...manifest.outputs.map((output) => output.scripts.length));
  const fewerOutputScripts = shortenUntilFits(longestScriptList, (kept) => ({
    ...manifest,
    outputs: manifest.outputs.map((output) => ({ ...output, scripts: output.scripts.slice(0, kept) })),
  }));
  if (fits(fewerOutputScripts)) return fewerOutputScripts;
  const undescribed = fewerOutputScripts.outputs.filter((output) => output.description === null);
  const fewerFiles = shortenUntilFits(manifest.scripts.length + undescribed.length, (kept) => {
    const scripts = manifest.scripts.slice(0, kept);
    const keptUndescribed = new Set(undescribed.slice(0, kept - scripts.length));
    return { ...fewerOutputScripts, scripts, outputs: fewerOutputScripts.outputs.filter((output) => output.description !== null || keptUndescribed.has(output)) };
  });
  if (fits(fewerFiles)) return fewerFiles;
  const fewerDescribed = shortenUntilFits(fewerFiles.outputs.length, (kept) => ({ ...fewerFiles, outputs: fewerFiles.outputs.slice(0, kept) }));
  if (fits(fewerDescribed)) return fewerDescribed;
  const summary = fewerDescribed.summary ?? "";
  const shorterText = shortenUntilFits(Math.max(summary.length, manifest.title.length), (kept) => ({
    ...fewerDescribed,
    title: manifest.title.slice(0, Math.max(kept, MIN_TITLE_CHARACTERS_KEPT)),
    summary: kept === 0 ? null : summary.slice(0, kept),
  }));
  if (!fits(shorterText)) throw new Error(`The record of the run "${manifest.runId}" of the analysis plan "${manifest.specId}" does not fit in ${MAX_SPEC_RUN_MANIFEST_BYTES} bytes.`);
  return shorterText;
}

/** Serializes the analyses index: the last run of every spec, and the other runs while the index stays under its size limit, newest first. */
function serializeAnalysesIndex(records: readonly SpecRunManifest[]): string {
  const lastRuns = new Set([...lastRunsBySpecFromManifests(records).entries()].map(([specId, run]) => runRecordName(specId, run.runId)));
  const isLastRun = (manifest: SpecRunManifest) => lastRuns.has(runRecordName(manifest.specId, manifest.runId));
  // Sizes are those of the records on their own, a close estimate of their size in the index.
  let bytes = records.filter(isLastRun).reduce((total, manifest) => total + Buffer.byteLength(serializeManifest(manifest)), 0);
  const runs = records.filter((manifest) => {
    if (isLastRun(manifest)) return true;
    const size = Buffer.byteLength(serializeManifest(manifest));
    if (bytes + size > MAX_ANALYSES_INDEX_BYTES) return false;
    bytes += size;
    return true;
  });
  return JSON.stringify({ runs }, null, 2) + "\n";
}

/**
 * Builds the manifest of an ended run of a spec: the scripts in its scripts folder, the files in its outputs folder
 * and any other file of the run folder that the agent listed in its outputs file, each with the agent's description
 * when it gave one, and the agent's summary. Compiled Python is left out.
 */
async function buildSpecRunManifest(boardFolder: string, specId: string, started: StartedSpecRun, ending: SpecRunEnding): Promise<SpecRunManifest> {
  const runSegments = started.runFolder.split("/");
  const reported = parseReportedOutputs(
    await readConfinedTextFile(boardFolder, [...runSegments, SPEC_RUN_OUTPUTS_FILE], MAX_SPEC_RUN_OUTPUTS_BYTES),
  );
  const runFiles = new Set(
    (
      await listConfinedFiles(boardFolder, runSegments).catch((error: unknown) => {
        if (!(error instanceof NotARealFolder)) throw error;
        console.warn(`The run folder "${started.runFolder}" of the spec "${specId}" is not a real folder, so its record lists no files:`, error);
        return [];
      })
    ).filter((file) => !isCompiledPythonFile(file)),
  );
  const inRunFolder = (file: string) => placeInRunFolder(started.runFolder, file);
  const scripts = [...runFiles].filter((file) => file.startsWith(`${started.runFolder}/${SPEC_RUN_SCRIPTS_FOLDER}/`));
  const described = new Map(
    reported.outputs
      .map((output) => ({ ...output, file: inRunFolder(output.file), scripts: [...new Set(output.scripts.map(inRunFolder))].filter((script) => runFiles.has(script)) }))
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
    ...(ending.reason === undefined ? {} : { reason: ending.reason }),
  };
}

/** How the agent said a run of a spec ended, in its outputs file, and its summary; undefined when the file is missing or names no outcome. */
export async function readReportedSpecRunEnd(boardFolder: string, runFolder: string): Promise<{ outcome: ReportedSpecRunOutcome; summary: string | null } | undefined> {
  const reported = parseReportedOutputs(await readConfinedTextFile(boardFolder, [...runFolder.split("/"), SPEC_RUN_OUTPUTS_FILE], MAX_SPEC_RUN_OUTPUTS_BYTES));
  return reported.outcome === null ? undefined : { outcome: reported.outcome, summary: reported.summary };
}

/** Reads the agent's outputs file; a missing or unreadable one, or a part of it with the wrong shape, counts as saying nothing. */
function parseReportedOutputs(text: string | undefined): {
  outcome: ReportedSpecRunOutcome | null;
  summary: string | null;
  outputs: { file: string; description: string | null; scripts: string[] }[];
} {
  const parsed = parseJsonObject(text);
  const outputs = Array.isArray(parsed?.outputs) ? parsed.outputs : [];
  return {
    outcome: REPORTED_SPEC_RUN_OUTCOMES.find((outcome) => outcome === parsed?.outcome) ?? null,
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

function sortManifestsNewestFirst(manifests: SpecRunManifest[]): void {
  manifests.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId));
}

/** Returns the last ended run of each spec from authoritative manifests (newest first), by spec id. */
function lastRunsBySpecFromManifests(manifests: readonly SpecRunManifest[]): Map<string, SpecRunReport> {
  const lastRuns = new Map<string, SpecRunReport>();
  for (const manifest of manifests) {
    if (lastRuns.has(manifest.specId)) continue;
    lastRuns.set(manifest.specId, { runId: manifest.runId, outcome: manifest.outcome, cardIds: manifest.cardIds, reason: manifest.reason ?? null });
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
    isTextList(manifest.cardIds) &&
    (manifest.reason === undefined || isText(manifest.reason)) &&
    (manifest.filesLeftOut === undefined || (Number.isInteger(manifest.filesLeftOut) && (manifest.filesLeftOut as number) > 0));
  return isValid ? (manifest as unknown as SpecRunManifest) : undefined;
}

/** The text as a JSON list; undefined when it is not one. */
export function parseJsonList(text: string): unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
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
  const jobsSegments = JOBS_WORK_FOLDER.split("/");
  const existing = await readConfinedTextFile(boardFolder, [...jobsSegments, fileName], MAX_SPEC_BYTES);
  if (existing !== undefined) return existing === text;
  const entries = await listConfinedDirectoryEntries(boardFolder, jobsSegments);
  return entries === undefined || !entries.some((entry) => entry.name === fileName);
}

function parseJobsState(text: string): JobsState {
  const state: JobsState = new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return state;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return state;
  for (const [specId, raw] of Object.entries(parsed)) {
    if (!isValidSpecId(specId) || typeof raw !== "object" || raw === null) continue;
    const { state: jobState, runId, addedAt, estimateOutOfDate, migratedFromCardId } = raw as Record<string, unknown>;
    if (!JOB_STATES.includes(jobState as JobState) || typeof addedAt !== "string") continue;
    state.set(specId, {
      state: jobState as JobState,
      ...(typeof runId === "string" ? { runId } : {}),
      addedAt,
      ...(estimateOutOfDate === true ? { estimateOutOfDate: true } : {}),
      ...(typeof migratedFromCardId === "string" ? { migratedFromCardId } : {}),
    });
  }
  return state;
}
