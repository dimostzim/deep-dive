// The specs of a board's Jobs queue: one plain-language `<spec-id>.md` file per spec in the board's jobs
// folder, written by runs (and by the migration of analysis suggestion cards), and the state of each spec in
// the app-private `jobs-state.json`.

import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import {
  ANALYSES_WORK_FOLDER,
  BoardNotFound,
  InvalidBoardRequest,
  JOBS_WORK_FOLDER,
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
import { JOB_STATES, type JobState, type QueuedJobReport } from "../shared/api.ts";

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

export class SpecIsRunning extends Error {}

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
  /** Changes of jobs-state.json are made one after another, so that two quick changes cannot overwrite each other. */
  private recording: Promise<void> = Promise.resolve();

  constructor(boards: BoardStore, appDataFolder: string) {
    this.boards = boards;
    this.appDataFolder = appDataFolder;
  }

  /** Returns the board's specs that are not dismissed, newest first, and the cards migrated into specs; records specs seen for the first time. */
  async readJobs(boardId: string): Promise<BoardJobs> {
    return this.recordInOrder(async () => {
      const boardFolder = await this.boards.boardFolder(boardId);
      const specs = await this.readSpecSummaries(boardFolder);
      const state = await this.readState(boardFolder);
      const unseen = specs.filter((spec) => state[spec.id] === undefined);
      if (unseen.length > 0) {
        const addedAt = new Date().toISOString();
        for (const spec of unseen) state[spec.id] = { state: "proposed", addedAt };
        await this.writeState(boardFolder, state);
      }
      const queuedJobs = specs
        .filter((spec) => state[spec.id]!.state !== "dismissed")
        .sort((a, b) => state[b.id]!.addedAt.localeCompare(state[a.id]!.addedAt) || a.id.localeCompare(b.id))
        .map((spec): QueuedJobReport => {
          const entry = state[spec.id]!;
          return {
            id: spec.id,
            title: spec.title,
            estimate: spec.estimate,
            estimateOutOfDate: entry.estimateOutOfDate === true,
            state: entry.state,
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
    const entry = (await this.readState(boardFolder))[specId];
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
