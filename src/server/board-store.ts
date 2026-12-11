// The board folder format. A board is one folder; everything the app knows about a board is read
// from that folder, so a board survives a restart and can be copied without the app.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { registerVerifiedRunLog } from "../agent-programs/warm-session.ts";
import {
  CARD_WIDTHS,
  type ActiveProcessReport,
  type AgentProgramChoice,
  type AnalysisState,
  type BoardReport,
  type BoardSummary,
  type CardAction,
  type CardView,
  type CardWidth,
  type CreateBoardRequest,
  type CreateUserCardRequest,
  type ExportJobOutcome,
  type MemoryFileRequest,
  type MemoryVersion,
  type MemoryVersionCause,
  type PromptHistoryItem,
  type QuestionCardInfo,
  type QueuedJobReport,
  type RunReport,
  type SuggestionCardInfo,
  type TargetedRunReport,
} from "../shared/api.ts";
import { findSourcePage, isPdfFileName, parseHttpUrl, readCardRecordFields } from "../shared/card-record.ts";
import { findDroppedFindings, formatMemoryLine, markUserEdit, MEMORY_FILE_KINDS, MEMORY_FILE_NAMES, parseMemoryFile, type MemoryFileKind } from "../shared/board-memory.ts";
import { describeUninspectedHtml, findCardProblem, inspectCardHtml, type CardContext, type CardHtmlCheck } from "./card-checker.ts";
import { runConfinedFsOp, type ConfinedDirectoryEntry, type ConfinedReadResult } from "./confined-fs.ts";
import type { UserStatementCounts } from "./memory-check.ts";
import { findSystemCommand } from "./platform.ts";
import { buildSandboxedCommand, validateAnalysisPackages } from "./python-environment.ts";
import {
  makeStartUpQuestionCards,
  nameStartUpQuestionCard,
  START_UP_QUESTION_CARD_ID_PREFIX,
  type StartUpQuestion,
} from "./start-up-questions.ts";
import { prepareUserCard } from "./user-card.ts";

const execFileAsync = promisify(execFile);

export const BOARD_FILE = "board.json";
export const SOURCES_FOLDER = "sources";
export const CARDS_FOLDER = "cards";
export const CARD_ORDER_FILE = "card-order.json";
export const INTEREST_PROFILE_FILE = "interest-profile.md";
/** The findings note: what the board has established. Only board runs, rebuilds of the note from the cards and the user write it. */
export const FINDINGS_FILE = "findings.md";
/**
 * The findings that runs dropped from the findings note, oldest first, one per line, as "- 2026-12-11 Established:
 * <the line with its marks>". Only the app writes it, in app-private state; the copy in the board folder is for runs to read.
 */
export const FINDINGS_ARCHIVE_FILE = "findings-archive.md";
/** The file of each kind of the board's memory. */
export const MEMORY_FILES: Record<MemoryFileKind, string> = { "interest-profile": INTEREST_PROFILE_FILE, findings: FINDINGS_FILE };
/** The action of the line of the log that records the user's edit of each file of the board's memory. */
const MEMORY_EDIT_ACTIONS = { "interest-profile": "edit-interest-profile", findings: "edit-findings" } as const satisfies Record<MemoryFileKind, string>;
export const INTERACTION_LOG_FILE = "interaction-log.jsonl";
export const REMOVED_CARDS_FILE = "removed-cards.json";
/** The ids of custom panels added directly by the user; written only by the server. */
export const USER_CARDS_FILE = "user-cards.json";
/** App-owned ordered list of card ids the user sent to the end of the board without deleting them. */
export const DEMOTED_CARDS_FILE = "demoted-cards.json";
/** App-owned record of completed targeted subagent runs (analysis conversions and card remakes) per board. */
export const TARGETED_OUTCOMES_FILE = "targeted-outcomes.json";
/** App-private mapping from paper suggestion card id to the source file names added from it. */
export const SUGGESTION_SOURCES_FILE = "suggestion-sources.json";
/** The cards shown when the last run started; the cards shown now that it does not list are New. */
export const CARDS_BEFORE_LAST_RUN_FILE = "cards-before-last-run.json";
/** What the last run reported at its end, as plain text, one sentence per line; missing when it reported nothing. */
export const END_OF_RUN_MESSAGE_FILE = "end-of-run-message.txt";
/**
 * How many lines the log of interactions had, and which sources the board had, when the last run that
 * finished, neither stopped nor failed, took the board, as {"interactionLogLines": 12, "sources": ["paper.pdf"]};
 * the lines and sources after them are new to the next run. An interest profile update that finished after
 * that run, or a rewrite of the interest profile that the app discarded, adds "interestProfileLines".
 */
export const LAST_FINISHED_RUN_FILE = "last-finished-run.json";
/**
 * Written by the agent program: the removed cards that a prompt asked to bring back, as a JSON list of card
 * ids. The server takes them out of the list of removed cards, which only the server writes.
 */
export const CARDS_TO_BRING_BACK_FILE = "cards-to-bring-back.json";
/** The sources the agent program could not read in the run that is going or ended last: a JSON list of {"source", "reason"}. */
export const UNREAD_SOURCES_FILE = "unread-sources.json";
/** Added files are copied into a hidden folder of this name first, so that the sources folder never holds a half-copied file. */
const SOURCES_BEING_COPIED_PREFIX = ".sources-being-copied-";
/** The agent program, model and effort level that the user chose in the picker; missing until the user chooses. */
export const AGENT_PROGRAM_CHOICE_FILE = "agent-program-choice.json";
/** One file per run, holding what the agent program printed during the run. */
export const RUN_LOGS_FOLDER = "run-logs";
/** The agent program's working files, such as rendered pages. */
export const WORK_FOLDER = "work";
/** Working folder for background analyses started from analysis suggestion cards, one subfolder per card id. */
export const ANALYSES_WORK_FOLDER = `${WORK_FOLDER}/analyses`;
/** Folder of the specs that wait in the Jobs queue, one `<spec-id>.md` file per spec. */
export const JOBS_WORK_FOLDER = `${WORK_FOLDER}/jobs`;
const CARD_FILE_EXTENSION = ".html";
/** Added to the name of a file the app writes whole, while it is written. */
const APP_TEMPORARY_EXTENSION = ".app-tmp";
const CARD_RECORD_EXTENSION = ".json";
const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A card file is complete when it ends with its closing html tag; one still being written does not. */
const CARD_FILE_END_PATTERN = /<\/html>\s*$/i;
const MAX_FILE_NAME_BYTES = 255;
// This leaves room in the Mac's 255 bytes for the number added to a repeated name.
const MAX_FOLDER_NAME_BYTES = 200;
const APP_STATE_FOLDER = "board-state";
const APP_STATE_INDEX_FILE = "folder-index.json";
const APP_STATE_INIT_MARKER = ".initialized";
const INTERACTION_STATE_FILE = "interaction-state.json";
const STATE_ID_PATTERN = /^[0-9a-f]{32}$/;
const APP_STAGING_FOLDER = "staging";
const APP_QUARANTINE_FOLDER = "quarantine";
const MAX_SMALL_METADATA_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_CARD_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_INTERACTION_LOG_BYTES = 16 * 1024 * 1024;
/** Maximum number of recent asked questions returned in `BoardReport.promptHistory`. */
const MAX_PROMPT_HISTORY_ITEMS = 100;
/** Question cards open on a board at a time, shown and neither answered nor declined; the app shows no more. */
export const MAX_OPEN_QUESTION_CARDS = 2;
/** User cards may embed a 20 MiB image as base64 (~27 MiB HTML); 32 MiB accommodates it while bounding OOM risk. */
const MAX_CARD_HTML_BYTES = 32 * 1024 * 1024;
const MAX_RUN_LOG_BYTES = 32 * 1024 * 1024;

interface UserCardHashEntry {
  htmlSha256: string;
  jsonSha256: string;
}

type UserCardHashMap = Record<string, UserCardHashEntry>;
type SuggestionSourcesMap = Record<string, string[]>;

interface InteractionDerivedState {
  pinnedCardIds: string[];
  thumbsUpCardIds: string[];
  lineCount: number;
  /** Byte offset in private interaction-log.jsonl covered by this checkpoint; absent in legacy states. */
  logByteOffset?: number;
}

interface BoardFile {
  name: string;
  createdAt: string;
  /** Stable 128-bit hex identifier tying a board to its app-private state directory across folder renames. */
  stateId?: string;
}

/** What the board held when a run took it, kept for the next run once the run has finished. */
export interface BoardAtRunStart {
  interactionLogLines: number;
  /** The file names in the sources folder. */
  sources: string[];
  /** Specific targeted-run log lines that were still active when this run finished (replayed only if never settled). */
  unsettledTargetedLines?: number[];
  /**
   * How many lines of the log the interest profile has learned from, when it differs from `interactionLogLines`: more
   * after an interest profile update, fewer when the app discarded the run's rewrite of the interest profile.
   */
  interestProfileLines?: number;
}

/** A source the agent program could not read, with the reason, as the agent program writes it. */
export interface UnreadSource {
  source: string;
  reason: string;
}

/** What the agent program appends to the run's log, as one JSON line, for an analysis that failed and so made no card. */
export interface FailedAnalysis {
  /** What the analysis was for. */
  failedAnalysis: string;
  /** The error, in one line. */
  error: string;
}

/** What is kept about a card file between board reads, so that a card file is read again only when it changed. */
interface CardFileCheck {
  /** The stamp of the card file when it was read. */
  stamp: string;
  /** A hash of the card file's content, so that a card file written again unchanged keeps its version; undefined while it is not complete. */
  version: string | undefined;
  /** Hex SHA-256 of the raw HTML bytes, used to verify app-owned user panels against tampering. */
  htmlSha256: string;
  isComplete: boolean;
  htmlCheck: CardHtmlCheck;
  /** Why the card was not shown at the last board read; a warning is logged only when this changes. */
  lastProblem: string | undefined;
}

/** By card file path; an entry is replaced when its card file changes. */
const cardFileChecks = new Map<string, CardFileCheck>();

/** A line of the log of interactions about one card. */
interface CardInteraction {
  time: string;
  action: CardAction;
  cardId: string;
  reason?: string;
}

/** What the user can do to a spec in the Jobs queue that is written to the board's log of interactions. */
export type SpecAction = "edit-spec" | "dismiss-spec" | "run-spec";

/** A line of the log of interactions recording the user's action on a spec; an edit's text stays in the spec file. */
interface SpecInteraction {
  time: string;
  action: SpecAction;
  specId: string;
}

/** A line of the log of interactions recording that the user sent a card to the end of the board without deleting it. */
interface SendToEndInteraction {
  time: string;
  action: "send-to-end";
  cardId: string;
  reason?: string;
}

/** A line of the log of interactions recording that the user asked to remake a card with feedback. */
interface RemakeCardInteraction {
  time: string;
  action: "remake-card";
  cardId: string;
  feedback: string;
}

/** A line of the log of interactions recording that the user saved an edit of the interest profile or the findings note. */
interface MemoryEditInteraction {
  time: string;
  action: (typeof MEMORY_EDIT_ACTIONS)[MemoryFileKind];
}

/** A line of the log of interactions recording that the user requested a web search for external papers and resources. */
interface WebSearchInteraction {
  time: string;
  action: "web-search";
  query?: string;
}

/** A thumbs-down reason entry read from the board's interaction log. */
export interface ThumbsDownReasonRecord {
  cardId: string;
  reason: string;
  /** 1-based line number in interaction-log.jsonl. */
  lineNumber: number;
  time: string;
}

/** A remake-card request entry read from the board's interaction log. */
export interface RemakeCardRecord {
  cardId: string;
  feedback: string;
  /** 1-based line number in interaction-log.jsonl. */
  lineNumber: number;
  time: string;
}

/** A line of the log of interactions holding a prompt the user sent, for the whole board or, from an enlarged card, about one card. */
interface PromptInteraction {
  time: string;
  action: "prompt";
  text: string;
  cardId?: string;
}

/** A line of the log of interactions holding the user's answer to a question card, in the user's own words, with the card's question. */
interface AnswerQuestionInteraction {
  time: string;
  action: "answer-question";
  cardId: string;
  question: string;
  answer: string;
}

/** A line of the log of interactions recording that a background analysis finished and its result is ready for a computed card. */
interface AnalysisFinishedInteraction {
  time: string;
  action: "analysis-finished";
  cardId: string;
  resultFile: string;
}

/** A finished background analysis entry read from the board's interaction log. */
export interface FinishedAnalysisRecord {
  cardId: string;
  resultFile: string;
  /** 1-based line number in interaction-log.jsonl. */
  lineNumber: number;
  time: string;
}

/** Durable state derived from disk for a shown analysis suggestion card that has a logged analysis-finished line. */
export type DurableAnalysisState =
  | { status: "waiting-for-result-card"; lineNumber: number; resultFile: string }
  | { status: "conversion-failed"; lineNumber: number; reason: string };

/** In-memory analysis state provided by AnalysisController when reading a board. */
export type LiveAnalysisState =
  | Exclude<AnalysisState, { status: "waiting-for-result-card" }>
  | { status: "dismissed"; afterLogLine: number };

/** A prompt in the log of interactions; `cardId` is the card it is about, if any. */
/** A shown analysis suggestion card, as its card file and card record give it. */
export interface AnalysisSuggestion {
  cardId: string;
  code: string;
  title?: string;
  reason?: string;
  packages?: string[];
}

/** The specs of a board's Jobs queue, and the analysis suggestion cards that became specs and so are not shown. */
export interface BoardJobs {
  queuedJobs: QueuedJobReport[];
  migratedCardIds: ReadonlySet<string>;
}

export interface Prompt {
  text: string;
  cardId: string | undefined;
}

/** Outcome recorded when a targeted analysis-result run finishes cleanly for an interaction log line. */
export interface TargetedAnalysisOutcome {
  lineNumber: number;
  succeeded: boolean;
  reason?: string;
}

/** Outcome recorded when a targeted remake-card run finishes cleanly for an interaction log line. */
export interface TargetedRemakeOutcome {
  lineNumber: number;
  outputCardIds: string[];
}

/** Outcome recorded when a targeted web-search run finishes or is stopped for an interaction log line. */
export interface TargetedWebSearchOutcome {
  lineNumber: number;
  outputCardIds: string[];
}

/** Outcome recorded when a targeted prompt run finishes or is stopped for an interaction log line. */
export interface TargetedPromptOutcome {
  lineNumber: number;
  outputCardIds: string[];
}

/** Outcome recorded when a targeted per-source ingestion worker succeeds for a source file. */
export interface TargetedSourceIngestOutcome {
  sourceName: string;
  outputCardIds: string[];
}

/** App-owned durable outcomes of completed targeted runs on a board. */
export interface TargetedOutcomes {
  analyses: Record<string, TargetedAnalysisOutcome>;
  remakes: Record<string, TargetedRemakeOutcome>;
  webSearches: Record<string, TargetedWebSearchOutcome>;
  prompts: Record<string, TargetedPromptOutcome>;
  sourceIngests: Record<string, TargetedSourceIngestOutcome>;
  /** All interaction-log line numbers handled (succeeded, failed, or stopped) by any targeted run. */
  handledLines: number[];
}

/** Atomic card-order splice performed by the server when a targeted run finishes. */
export interface TargetedCardOrderUpdate {
  targetCardId?: string;
  outputCardIds: readonly string[];
  targetRemoved: boolean;
}

interface ShownCard {
  width: CardWidth;
  /** A hash of the card file's content. */
  version: string;
  /** Hex SHA-256 of the validated HTML bytes so served HTML cannot diverge from the checked content. */
  htmlSha256: string;
  title?: string;
  record: Record<string, unknown>;
}

export class InvalidBoardRequest extends Error {}
export class BoardNotFound extends Error {}

export function isValidCardId(cardId: string): boolean {
  return CARD_ID_PATTERN.test(cardId);
}

export function cardFilePath(boardFolder: string, cardId: string): string {
  return path.join(boardFolder, CARDS_FOLDER, cardId + CARD_FILE_EXTENSION);
}

export function cardRecordPath(boardFolder: string, cardId: string): string {
  return path.join(boardFolder, CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION);
}

/** Records the cards shown now as the cards before the run that is starting, so that the cards this run makes are New. */
export async function writeCardsBeforeRun(boardFolder: string, appDataFolder?: string): Promise<void> {
  const cardIds = (await readShownCards(boardFolder, new Map(), new Set(), new Set(), appDataFolder)).cards.map((card) => card.id);
  await clearPlantedNonFile(boardFolder, CARDS_BEFORE_LAST_RUN_FILE, appDataFolder);
  await writeConfinedFile(boardFolder, [], CARDS_BEFORE_LAST_RUN_FILE, JSON.stringify(cardIds, null, 2) + "\n");
}

export async function writeEndOfRunMessage(boardFolder: string, message: string, appDataFolder?: string): Promise<void> {
  await clearPlantedNonFile(boardFolder, END_OF_RUN_MESSAGE_FILE, appDataFolder);
  await writeConfinedFile(boardFolder, [], END_OF_RUN_MESSAGE_FILE, message + "\n");
}

export async function appendEndOfRunMessage(boardFolder: string, sentence: string, appDataFolder?: string): Promise<void> {
  const trimmed = sentence.trim();
  if (trimmed === "") return;
  const existing = (await readConfinedTextFile(boardFolder, [END_OF_RUN_MESSAGE_FILE], MAX_METADATA_BYTES))?.trimEnd() ?? "";
  const lines = existing === "" ? [] : existing.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (!lines.includes(trimmed)) lines.push(trimmed);
  await writeEndOfRunMessage(boardFolder, lines.join("\n"), appDataFolder);
}

export async function removeEndOfRunMessage(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, END_OF_RUN_MESSAGE_FILE, appDataFolder);
}

export async function removeUnreadSources(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, UNREAD_SOURCES_FILE, appDataFolder);
}

export async function removeCardsToBringBack(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, CARDS_TO_BRING_BACK_FILE, appDataFolder);
}

async function clearPlantedNonFile(boardFolder: string, fileName: string, appDataFolder?: string): Promise<void> {
  const realBoard = await resolveRealDirectory(boardFolder);
  if (realBoard === undefined) return;
  const target = path.join(realBoard, fileName);
  const info = await lstat(target).catch(() => undefined);
  if (info === undefined) return;
  if (info.isSymbolicLink()) {
    await unlink(target).catch(() => {});
  } else if (info.isDirectory()) {
    await removeConfinedTree(boardFolder, [fileName], appDataFolder).catch(() => {});
  }
}

async function removeBoardMetadataFile(boardFolder: string, fileName: string, appDataFolder?: string): Promise<void> {
  const realBoard = await resolveRealDirectory(boardFolder);
  if (realBoard === undefined) return;
  const target = path.join(realBoard, fileName);
  const info = await lstat(target).catch(() => undefined);
  if (info === undefined) return;
  if (info.isDirectory() && !info.isSymbolicLink()) {
    await removeConfinedTree(boardFolder, [fileName], appDataFolder).catch(() => {});
    return;
  }
  await unlink(target).catch(() => {});
}

/** Reads the sources the agent program could not read; a missing file means none, and one that is not such a list is left out. */
export async function readUnreadSources(boardFolder: string): Promise<UnreadSource[]> {
  const unreadText = await readConfinedTextFile(boardFolder, [UNREAD_SOURCES_FILE], MAX_METADATA_BYTES);
  if (unreadText === undefined) return [];
  const unreadSources = parseJson(unreadText);
  const isUnreadSource = (value: unknown): value is UnreadSource => isJsonObject(value) && typeof value.source === "string" && typeof value.reason === "string";
  if (!Array.isArray(unreadSources) || !unreadSources.every(isUnreadSource)) {
    console.warn(`The ${UNREAD_SOURCES_FILE} in "${boardFolder}" is not a JSON list of {"source", "reason"}; it is left out.`);
    return [];
  }
  return unreadSources.map(({ source, reason }) => ({ source, reason }));
}

/** Reads what the board's runs use; a board on which the user has not chosen, or whose choice file is not valid, uses `defaultChoice`. */
export async function readAgentProgramChoice(
  boardFolder: string,
  defaultChoice: AgentProgramChoice,
  appDataFolder?: string,
): Promise<AgentProgramChoice> {
  const choiceText = await readAppStateText(boardFolder, AGENT_PROGRAM_CHOICE_FILE, MAX_SMALL_METADATA_BYTES, appDataFolder);
  if (choiceText === undefined) return defaultChoice;
  const choice = parseJson(choiceText);
  if (isAgentProgramChoice(choice)) return copyAgentProgramChoice(choice);
  console.warn(`The ${AGENT_PROGRAM_CHOICE_FILE} in "${boardFolder}" is not valid; the default agent program and model are used.`);
  return defaultChoice;
}

/** Copies only the fields of a choice, without an effort field when it has no effort level. */
export function copyAgentProgramChoice({ agentProgram, model, effort }: AgentProgramChoice): AgentProgramChoice {
  return effort === undefined ? { agentProgram, model } : { agentProgram, model, effort };
}

export function isAgentProgramChoice(value: unknown): value is AgentProgramChoice {
  return (
    isJsonObject(value) &&
    typeof value.agentProgram === "string" &&
    value.agentProgram !== "" &&
    typeof value.model === "string" &&
    value.model !== "" &&
    (value.effort === undefined || (typeof value.effort === "string" && value.effort !== ""))
  );
}

/** Creates the empty log of the run that starts at `startedAt` (optionally with `suffix`) and returns its path. */
export async function createRunLog(boardFolder: string, startedAt: string, suffix?: string): Promise<string> {
  const runLogsFolder = await ensureConfinedFolder(boardFolder, [RUN_LOGS_FOLDER]);
  const stamp = startedAt.replace(/[:.]/g, "-");
  const baseName = suffix !== undefined && suffix !== "" ? `${stamp}-${suffix}` : stamp;
  for (let attempt = 0; ; attempt++) {
    const fileName = attempt === 0 ? `${baseName}.jsonl` : `${baseName}-${randomBytes(4).toString("hex")}.jsonl`;
    const candidate = path.join(runLogsFolder, fileName);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      const stats = await handle.stat();
      if ((await realpath(runLogsFolder)) !== runLogsFolder || !stats.isFile() || stats.nlink !== 1) {
        await handle.close();
        await unlink(candidate).catch(() => {});
        throw new NotARealFolder(`"${runLogsFolder}" could not be verified inside "${boardFolder}".`);
      }
      await handle.close();
      // Return a path rooted at the caller's `boardFolder` so `path.relative(boardFolder, runLogFile)` always
      // yields `run-logs/<fileName>` even when `boardFolder` traverses a symlink (e.g. macOS `/var` -> `/private/var`).
      const returnedPath = path.join(boardFolder, RUN_LOGS_FOLDER, fileName);
      registerVerifiedRunLog(returnedPath, {
        realPath: candidate,
        realDir: runLogsFolder,
        dev: stats.dev,
        ino: stats.ino,
      });
      return returnedPath;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (hasErrorCode(error, "EEXIST")) continue;
      throw error;
    }
  }
}

/**
 * Writes a FailedAnalysis JSON line for a failed background analysis into its own file under `run-logs/`
 * (`run-logs/<timestamp>-analysis-<cardId>.jsonl`), created exclusively with O_NOFOLLOW inside the
 * verified board folder so it never writes into an unrelated run's log or follows a planted symlink.
 */
export async function writeFailedAnalysisLog(boardFolder: string, cardId: string, entry: FailedAnalysis): Promise<string> {
  const runLogsFolder = await ensureConfinedFolder(boardFolder, [RUN_LOGS_FOLDER]);
  const safeCardId = isValidCardId(cardId) ? cardId : "analysis";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const payload = JSON.stringify(entry) + "\n";
  for (let suffix = 0; ; suffix++) {
    const fileName = suffix === 0 ? `${stamp}-analysis-${safeCardId}.jsonl` : `${stamp}-analysis-${safeCardId}-${suffix}.jsonl`;
    const candidate = path.join(runLogsFolder, fileName);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      // Re-verify parent confinement after opening so a concurrently swapped ancestor cannot redirect writes.
      if ((await realpath(runLogsFolder)) !== runLogsFolder || !(await handle.stat()).isFile()) {
        await handle.close();
        await unlink(candidate).catch(() => {});
        throw new NotARealFolder(`"${runLogsFolder}" could not be verified inside "${boardFolder}".`);
      }
      await handle.writeFile(payload, "utf8");
      await handle.close();
      return candidate;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (hasErrorCode(error, "EEXIST")) continue;
      throw error;
    }
  }
}

/** Reads what a later run needs to tell what is new: the number of lines of the log of interactions and the sources. */
export async function readBoardAtRunStart(boardFolder: string, appDataFolder?: string): Promise<BoardAtRunStart> {
  const interactionState = await readInteractionDerivedState(boardFolder, appDataFolder);
  const interactionLogLines = interactionState.lineCount;
  const sourcesDir = await verifyConfinedPath(boardFolder, SOURCES_FOLDER);
  const sources =
    sourcesDir === undefined
      ? []
      : (await readdir(sourcesDir, { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
          .sort();
  return { interactionLogLines, sources };
}

/** Reads what the board held when the last finished run took it; undefined when no run has finished on the board, or when the file does not hold it. */
export async function readLastFinishedRun(boardFolder: string, appDataFolder?: string): Promise<BoardAtRunStart | undefined> {
  const lastRunText = await readAppStateText(boardFolder, LAST_FINISHED_RUN_FILE, MAX_METADATA_BYTES, appDataFolder);
  if (lastRunText === undefined) return undefined;
  const lastRun = parseJson(lastRunText);
  if (lastRun === null) return undefined;
  const isLastRun =
    isJsonObject(lastRun) &&
    Number.isInteger(lastRun.interactionLogLines) &&
    (lastRun.interactionLogLines as number) >= 0 &&
    Array.isArray(lastRun.sources) &&
    lastRun.sources.every((source) => typeof source === "string");
  if (!isLastRun) {
    console.warn(`The ${LAST_FINISHED_RUN_FILE} in "${boardFolder}" does not hold a count of lines and a list of sources; it counts as missing.`);
    return undefined;
  }
  const unsettledTargetedLines = Array.isArray(lastRun.unsettledTargetedLines)
    ? lastRun.unsettledTargetedLines.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1)
    : undefined;
  const interestProfileLines = lastRun.interestProfileLines;
  return {
    interactionLogLines: lastRun.interactionLogLines as number,
    sources: lastRun.sources as string[],
    ...(unsettledTargetedLines !== undefined && unsettledTargetedLines.length > 0 ? { unsettledTargetedLines } : {}),
    ...(Number.isInteger(interestProfileLines) && (interestProfileLines as number) >= 0 && interestProfileLines !== lastRun.interactionLogLines
      ? { interestProfileLines: interestProfileLines as number }
      : {}),
  };
}

/**
 * How many of the first `lines` lines of the log the last finished run took. A log shorter than it took was changed
 * by hand, so every line of it counts as new.
 */
export function countLinesTakenByLastRun(lastFinishedRun: BoardAtRunStart | undefined, lines: number): number {
  return lastFinishedRun === undefined || lastFinishedRun.interactionLogLines > lines ? 0 : lastFinishedRun.interactionLogLines;
}

/**
 * How many of the first `lines` lines of the log the interest profile has learned from: those the last finished run
 * took, more when an interest profile update finished after it, or fewer when the app discarded the run's rewrite of
 * the interest profile. A log shorter than they took was changed by hand, so the interest profile learns from every
 * line of it again.
 */
export function countInterestProfileLines(lastFinishedRun: BoardAtRunStart | undefined, lines: number): number {
  if (lastFinishedRun === undefined || lastFinishedRun.interactionLogLines > lines) return 0;
  const learnedLines = lastFinishedRun.interestProfileLines ?? lastFinishedRun.interactionLogLines;
  return learnedLines > lines ? 0 : learnedLines;
}

/**
 * Counts the user's statements in the 0-based slice `[afterLine, upToLine)` of the log, all of them and those after
 * the user's last edit of the file of the board's memory in that slice. A statement is a line in the user's own
 * words: a prompt, an answer to a question card, remake feedback, a web search query, or the reason of a thumbs down
 * or of a send to end.
 */
export async function countUserStatements(
  boardFolder: string,
  kind: MemoryFileKind,
  afterLine: number,
  upToLine: number,
  appDataFolder?: string,
): Promise<UserStatementCounts> {
  const start = Math.max(0, afterLine);
  if (upToLine <= start) return { statements: 0, statementsAfterLastEdit: 0 };
  const editAction = MEMORY_EDIT_ACTIONS[kind];
  let statements = 0;
  let statementsAfterLastEdit = 0;
  await streamInteractionLogSlice(boardFolder, start, upToLine, appDataFolder, (rawLine) => {
    const interaction = parseJson(rawLine);
    if (isJsonObject(interaction) && interaction.action === editAction) {
      statementsAfterLastEdit = 0;
      return;
    }
    if (isUserStatement(interaction)) {
      statements++;
      statementsAfterLastEdit++;
    }
  });
  return { statements, statementsAfterLastEdit };
}

function isUserStatement(interaction: unknown): boolean {
  if (!isJsonObject(interaction)) return false;
  const words =
    interaction.action === "prompt"
      ? interaction.text
      : interaction.action === "answer-question"
        ? interaction.answer
        : interaction.action === "remake-card"
          ? interaction.feedback
          : interaction.action === "web-search"
            ? interaction.query
            : interaction.action === "thumbs-down" || interaction.action === "send-to-end"
              ? interaction.reason
              : undefined;
  return typeof words === "string" && words.trim() !== "";
}

/** The last rewrite of a file of the board's memory by a run that the app did not accept. */
export interface RejectedRewrite {
  /** Why, completing "The rewrite was not accepted: ". */
  reason: string;
  /** The rewrite learned from the lines of the log after the first `afterLine`. */
  afterLine: number;
  /** How many rewrites in a row that learned from the lines after `afterLine` were not accepted. */
  rejectionsInARow: number;
}

/** App-private per file of the board's memory, until a run's rewrite of the file is accepted or the user saves it. */
function rejectedRewriteFileName(kind: MemoryFileKind): string {
  return `rejected-rewrite-${kind}.json`;
}

/** Reads the last rewrite of the file that the app did not accept; undefined when there is none since the last accepted one. */
export async function readRejectedRewrite(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<RejectedRewrite | undefined> {
  const text = await readAppStateText(boardFolder, rejectedRewriteFileName(kind), MAX_SMALL_METADATA_BYTES, appDataFolder);
  const rejected = text === undefined ? undefined : parseJson(text);
  const isRejectedRewrite =
    isJsonObject(rejected) &&
    typeof rejected.reason === "string" &&
    Number.isInteger(rejected.afterLine) &&
    Number.isInteger(rejected.rejectionsInARow);
  return isRejectedRewrite ? (rejected as unknown as RejectedRewrite) : undefined;
}

/**
 * Records a run's rewrite that the app did not accept, and returns the record. It counts as one more in a row when the
 * last one not accepted learned from the same lines of the log, which happens when the learned position stayed back.
 */
export async function recordRejectedRewrite(
  boardFolder: string,
  kind: MemoryFileKind,
  reason: string,
  afterLine: number,
  appDataFolder?: string,
): Promise<RejectedRewrite> {
  const earlier = await readRejectedRewrite(boardFolder, kind, appDataFolder);
  const rejected = { reason, afterLine, rejectionsInARow: earlier?.afterLine === afterLine ? earlier.rejectionsInARow + 1 : 1 };
  await writeRejectedRewriteText(boardFolder, kind, JSON.stringify(rejected, null, 2) + "\n", appDataFolder);
  return rejected;
}

/** Why the app did not accept the last rewrite of each file of the board's memory, for the files that have one. */
export async function readRejectedReasons(boardFolder: string, appDataFolder?: string): Promise<Partial<Record<MemoryFileKind, string>>> {
  const reasons: Partial<Record<MemoryFileKind, string>> = {};
  for (const kind of MEMORY_FILE_KINDS) {
    const rejected = await readRejectedRewrite(boardFolder, kind, appDataFolder);
    if (rejected !== undefined) reasons[kind] = rejected.reason;
  }
  return reasons;
}

/** Forgets the rewrite the app did not accept, once a run's rewrite is accepted or the user saves the file. */
export async function clearRejectedRewrite(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<void> {
  if ((await readRejectedRewrite(boardFolder, kind, appDataFolder)) === undefined) return;
  await writeRejectedRewriteText(boardFolder, kind, "null\n", appDataFolder);
}

async function writeRejectedRewriteText(boardFolder: string, kind: MemoryFileKind, text: string, appDataFolder: string | undefined): Promise<void> {
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], rejectedRewriteFileName(kind), text);
  else await writeAppStatePrivateOnly(boardFolder, rejectedRewriteFileName(kind), text, appDataFolder);
}

/** Versions kept of each file of the board's memory; the oldest are dropped first. */
const MAX_MEMORY_VERSIONS = 100;
/** Bytes of the versions kept of each file of the board's memory; the oldest are dropped first, so that they can always be read back. */
const MAX_MEMORY_VERSIONS_BYTES = 16 * 1024 * 1024;

/** App-private per file of the board's memory: the versions the app accepted, oldest first, as a JSON list of MemoryVersion. */
function memoryVersionsFileName(kind: MemoryFileKind): string {
  return `memory-versions-${kind}.json`;
}

/** App-private per file of the board's memory: when the file was last written back to its last accepted version, as {"time": "<ISO date>"}, or null once a version is accepted after that. */
function revertedChangeFileName(kind: MemoryFileKind): string {
  return `reverted-change-${kind}.json`;
}

/** The files of the board's memory that were written back to their last accepted version since a version of them was last accepted. */
export async function readRevertedChanges(boardFolder: string, appDataFolder?: string): Promise<MemoryFileKind[]> {
  const kinds: MemoryFileKind[] = [];
  for (const kind of MEMORY_FILE_KINDS) if (await isChangeReverted(boardFolder, kind, appDataFolder)) kinds.push(kind);
  return kinds;
}

async function isChangeReverted(boardFolder: string, kind: MemoryFileKind, appDataFolder: string | undefined): Promise<boolean> {
  const text = await readAppStateText(boardFolder, revertedChangeFileName(kind), MAX_SMALL_METADATA_BYTES, appDataFolder);
  return isJsonObject(text === undefined ? undefined : parseJson(text));
}

async function writeRevertedChangeText(boardFolder: string, kind: MemoryFileKind, text: string, appDataFolder: string | undefined): Promise<void> {
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], revertedChangeFileName(kind), text);
  else await writeAppStatePrivateOnly(boardFolder, revertedChangeFileName(kind), text, appDataFolder);
}

const PENDING_FINDINGS_COMMIT_FILE = "pending-findings-commit.json";

interface PendingFindingsCommit {
  previousText: string;
  newText: string;
  cause: MemoryVersionCause;
  versionNumber: number;
  date: string;
  droppedEntries: string[];
}

async function readMemoryVersionsRaw(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<MemoryVersion[]> {
  const text = await readAppStateText(boardFolder, memoryVersionsFileName(kind), MAX_MEMORY_VERSIONS_BYTES, appDataFolder);
  const versions = text === undefined ? undefined : parseJson(text);
  return Array.isArray(versions) ? (versions as MemoryVersion[]) : [];
}

/** The versions of the file that the app accepted, oldest first; the last one is what the file must hold. Empty until the first is kept. */
export async function readMemoryVersions(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<MemoryVersion[]> {
  if (kind === "findings") await replayPendingFindingsCommit(boardFolder, appDataFolder);
  return readMemoryVersionsRaw(boardFolder, kind, appDataFolder);
}

/**
 * Returns the authoritative accepted text of the interest profile or the findings note from app-private version
 * history. On pre-upgrade boards without version history yet, seeds version 1 once from the board-folder file.
 */
export async function readAcceptedMemoryFile(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<string> {
  const versions = await readMemoryVersions(boardFolder, kind, appDataFolder);
  if (versions.length > 0) return versions.at(-1)!.text;
  const text = (await readMemoryFile(boardFolder, kind)) ?? "";
  if (appDataFolder !== undefined && (await isExistingBoardFolder(boardFolder))) {
    await writeMemoryVersions(boardFolder, kind, [makeMemoryVersion(1, text, { by: "history-start" })], appDataFolder);
  }
  return text;
}

/** Returns the authoritative accepted interest profile and findings note snapshot for a board. */
export async function readAcceptedMemorySnapshot(
  boardFolder: string,
  appDataFolder?: string,
): Promise<{ interestProfile: string; findings: string }> {
  const [interestProfile, findings] = await Promise.all([
    readAcceptedMemoryFile(boardFolder, "interest-profile", appDataFolder),
    readAcceptedMemoryFile(boardFolder, "findings", appDataFolder),
  ]);
  return { interestProfile, findings };
}

/**
 * Keeps a version of the file that the app accepted, which ends the notice of a change written back. When no version
 * is kept yet, the text it replaces is kept first, so that the user can go back to it.
 */
export async function recordMemoryVersion(
  boardFolder: string,
  kind: MemoryFileKind,
  previousText: string,
  text: string,
  cause: MemoryVersionCause,
  appDataFolder?: string,
): Promise<void> {
  const versions = await readMemoryVersionsRaw(boardFolder, kind, appDataFolder);
  if (versions.length === 0) versions.push(makeMemoryVersion(1, previousText, { by: "history-start" }));
  versions.push(makeMemoryVersion(versions.at(-1)!.number + 1, text, cause));
  await writeMemoryVersions(boardFolder, kind, versions, appDataFolder);
  if (await isChangeReverted(boardFolder, kind, appDataFolder)) await writeRevertedChangeText(boardFolder, kind, "null\n", appDataFolder);
}

/**
 * Records an accepted memory rewrite atomically with its dropped-findings archive delta (for `findings`) via a
 * recoverable app-private journal, so an interruption between the archive write and the version write is always
 * replayed idempotently on reopen or next read.
 */
export async function commitAcceptedMemoryVersion(
  boardFolder: string,
  kind: MemoryFileKind,
  previousText: string,
  newText: string,
  cause: MemoryVersionCause,
  appDataFolder?: string,
): Promise<void> {
  if (kind !== "findings") {
    await recordMemoryVersion(boardFolder, kind, previousText, newText, cause, appDataFolder);
    return;
  }
  await replayPendingFindingsCommit(boardFolder, appDataFolder);
  const versions = await readMemoryVersionsRaw(boardFolder, "findings", appDataFolder);
  const nextNumber = versions.length === 0 ? 2 : versions.at(-1)!.number + 1;
  const dropped = findDroppedFindings(parseMemoryFile("findings", previousText).lines, parseMemoryFile("findings", newText).lines);
  const droppedEntries = [...new Set(dropped.map((line) => `${line.section ?? "Outside the sections"}: ${formatMemoryLine(line)}`))];
  const pending: PendingFindingsCommit = {
    previousText,
    newText,
    cause,
    versionNumber: nextNumber,
    date: new Date().toLocaleDateString("en-CA"),
    droppedEntries,
  };
  await writePendingFindingsCommit(boardFolder, JSON.stringify(pending, null, 2) + "\n", appDataFolder);
  await applyPendingFindingsCommit(boardFolder, pending, appDataFolder);
}

async function readPendingFindingsCommit(boardFolder: string, appDataFolder?: string): Promise<PendingFindingsCommit | undefined> {
  const text = await readAppStateText(boardFolder, PENDING_FINDINGS_COMMIT_FILE, MAX_MEMORY_VERSIONS_BYTES, appDataFolder);
  if (text === undefined) return undefined;
  const parsed = parseJson(text);
  if (
    !isJsonObject(parsed) ||
    typeof parsed.previousText !== "string" ||
    typeof parsed.newText !== "string" ||
    !isJsonObject(parsed.cause) ||
    typeof parsed.versionNumber !== "number" ||
    !Number.isInteger(parsed.versionNumber) ||
    typeof parsed.date !== "string" ||
    !Array.isArray(parsed.droppedEntries) ||
    !parsed.droppedEntries.every((entry) => typeof entry === "string")
  ) {
    return undefined;
  }
  return parsed as unknown as PendingFindingsCommit;
}

async function writePendingFindingsCommit(boardFolder: string, text: string, appDataFolder: string | undefined): Promise<void> {
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], PENDING_FINDINGS_COMMIT_FILE, text);
  else await writeAppStatePrivateOnly(boardFolder, PENDING_FINDINGS_COMMIT_FILE, text, appDataFolder);
}

/** Replays any incomplete findings commit (archive delta + version update) idempotently and clears the journal. */
export async function replayPendingFindingsCommit(boardFolder: string, appDataFolder?: string): Promise<void> {
  const pending = await readPendingFindingsCommit(boardFolder, appDataFolder);
  if (pending === undefined) return;
  await applyPendingFindingsCommit(boardFolder, pending, appDataFolder);
}

async function applyPendingFindingsCommit(
  boardFolder: string,
  pending: PendingFindingsCommit,
  appDataFolder: string | undefined,
): Promise<void> {
  if (pending.droppedEntries.length > 0) {
    await appendFindingsArchiveEntries(boardFolder, pending.droppedEntries, pending.date, appDataFolder);
  }
  const versions = await readMemoryVersionsRaw(boardFolder, "findings", appDataFolder);
  const alreadyRecorded = versions.some((version) => version.number === pending.versionNumber);
  if (!alreadyRecorded) {
    if (versions.length === 0) versions.push(makeMemoryVersion(1, pending.previousText, { by: "history-start" }));
    versions.push(makeMemoryVersion(pending.versionNumber, pending.newText, pending.cause));
    await writeMemoryVersions(boardFolder, "findings", versions, appDataFolder);
  }
  if (await isChangeReverted(boardFolder, "findings", appDataFolder)) {
    await writeRevertedChangeText(boardFolder, "findings", "null\n", appDataFolder);
  }
  await writePendingFindingsCommit(boardFolder, "null\n", appDataFolder);
}

/**
 * Writes back the version of the file that the app accepted last when the file differs from it, a missing file
 * counting as empty, records that for the drawer, and returns whether it did. When no version is kept yet, the file
 * as it is becomes the first.
 */
export async function restoreAcceptedMemoryFile(
  boardFolder: string,
  kind: MemoryFileKind,
  appDataFolder?: string,
  options: { recordNotice?: boolean } = {},
): Promise<boolean> {
  const text = (await readMemoryFile(boardFolder, kind)) ?? "";
  const accepted = (await readMemoryVersions(boardFolder, kind, appDataFolder)).at(-1);
  if (accepted === undefined) {
    await writeMemoryVersions(boardFolder, kind, [makeMemoryVersion(1, text, { by: "history-start" })], appDataFolder);
    return false;
  }
  if (text === accepted.text) return false;
  await writeConfinedFile(boardFolder, [], MEMORY_FILES[kind], accepted.text);
  if (options.recordNotice !== false) {
    await writeRevertedChangeText(boardFolder, kind, JSON.stringify({ time: new Date().toISOString() }) + "\n", appDataFolder);
  }
  return true;
}

function makeMemoryVersion(number: number, text: string, cause: MemoryVersionCause): MemoryVersion {
  return { number, time: new Date().toISOString(), cause, text };
}

async function writeMemoryVersions(boardFolder: string, kind: MemoryFileKind, versions: MemoryVersion[], appDataFolder: string | undefined): Promise<void> {
  let kept = versions.slice(-MAX_MEMORY_VERSIONS);
  let text = JSON.stringify(kept, null, 2) + "\n";
  while (kept.length > 1 && Buffer.byteLength(text) > MAX_MEMORY_VERSIONS_BYTES) {
    kept = kept.slice(1);
    text = JSON.stringify(kept, null, 2) + "\n";
  }
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], memoryVersionsFileName(kind), text);
  else await writeAppStatePrivateOnly(boardFolder, memoryVersionsFileName(kind), text, appDataFolder);
}

const FINDINGS_ARCHIVE_HEADING = "# Findings archive\n\nFindings that runs dropped from the findings note, oldest first, with the date they were dropped.\n\n";

/**
 * Adds to the findings archive each finding of the previous version of the findings note that the new version no
 * longer holds (see `findDroppedFindings`), unless the archive already holds that line in that section.
 * Streams the existing archive in O(1) memory so crossing 16 MiB never blocks appends or later runs.
 */
export async function archiveDroppedFindings(boardFolder: string, previousText: string, newText: string, appDataFolder?: string): Promise<void> {
  const dropped = findDroppedFindings(parseMemoryFile("findings", previousText).lines, parseMemoryFile("findings", newText).lines);
  if (dropped.length === 0) return;
  const entries = [...new Set(dropped.map((line) => `${line.section ?? "Outside the sections"}: ${formatMemoryLine(line)}`))];
  await appendFindingsArchiveEntries(boardFolder, entries, new Date().toLocaleDateString("en-CA"), appDataFolder);
}

async function appendFindingsArchiveEntries(
  boardFolder: string,
  candidateEntries: readonly string[],
  date: string,
  appDataFolder: string | undefined,
): Promise<void> {
  const remaining = new Set(candidateEntries);
  if (remaining.size === 0) return;
  const archiveDir =
    appDataFolder === undefined
      ? await requireRealDirectory(boardFolder)
      : await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  const archivePath = path.join(archiveDir, FINDINGS_ARCHIVE_FILE);
  let isArchiveEmpty = true;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(archivePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new NotARealFolder(`The findings archive of "${boardFolder}" is not a single-link regular file.`);
    }
    if (stats.size > 0) {
      isArchiveEmpty = false;
      const stream = handle.createReadStream({ encoding: "utf8", autoClose: false });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          remaining.delete(line.replace(/^- \d{4}-\d{2}-\d{2} /, ""));
          if (remaining.size === 0) break;
        }
      } finally {
        rl.close();
        if (!stream.destroyed) {
          stream.destroy();
          await new Promise<void>((resolve) => stream.once("close", resolve));
        }
      }
    }
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
  if (remaining.size === 0) return;
  const orderedToAppend = candidateEntries.filter((entry) => remaining.has(entry));
  const chunk = `${isArchiveEmpty ? FINDINGS_ARCHIVE_HEADING : ""}${orderedToAppend.map((entry) => `- ${date} ${entry}\n`).join("")}`;
  await appendConfinedLine(archiveDir, FINDINGS_ARCHIVE_FILE, chunk, appDataFolder === undefined ? 0o644 : 0o600, {
    ensureLeadingNewline: !isArchiveEmpty,
  });
  if (appDataFolder !== undefined) {
    await clearPlantedNonFile(boardFolder, FINDINGS_ARCHIVE_FILE, appDataFolder);
    await copyFileAtomicConfined(archivePath, boardFolder, FINDINGS_ARCHIVE_FILE).catch(() => {});
  }
}

/** Reads the interest profile or the findings note; undefined when it is missing or is not a regular file. */
export async function readMemoryFile(boardFolder: string, kind: MemoryFileKind): Promise<string | undefined> {
  return readConfinedTextFile(boardFolder, [MEMORY_FILES[kind]], MAX_CARD_RECORD_BYTES);
}

/** The ids of the valid cards currently shown on the board, plus the app-private removed cards. */
export async function readKnownCardIds(boardFolder: string, appDataFolder?: string): Promise<Set<string>> {
  const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, appDataFolder);
  const removedCardIds = await readRemovedCards(boardFolder, appDataFolder);
  const known = new Set<string>(removedCardIds);
  for (const cardId of context.cardIds) {
    const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
    if (card !== undefined) known.add(cardId);
  }
  return known;
}

/** Records what the board held when the run that has just finished took it. */
export async function writeLastFinishedRun(boardFolder: string, lastRun: BoardAtRunStart, appDataFolder?: string): Promise<void> {
  if (!(await isExistingBoardFolder(boardFolder))) return;
  await writeAppStateText(boardFolder, LAST_FINISHED_RUN_FILE, JSON.stringify(lastRun, null, 2) + "\n", appDataFolder);
}

/**
 * Checks the card files, card records, card order, interest profile and file of cards to bring back every
 * `intervalMs`, and calls `onChange` at the first check and whenever they changed since the last one,
 * until the returned function is called.
 */
export function watchRunFiles(boardFolder: string, intervalMs: number, onChange: () => void): () => void {
  // File events on the Mac now and then brought no event for a finished card record; checking
  // the stamps of the files does not miss one.
  let isWatching = true;
  let lastState: string | undefined;
  let isChecking = false;
  const check = async () => {
    if (isChecking) return;
    isChecking = true;
    try {
      const state = await readRunFilesState(boardFolder);
      if (isWatching && state !== lastState) onChange();
      lastState = state;
    } finally {
      isChecking = false;
    }
  };
  const timer = setInterval(() => {
    check().catch((error: unknown) => console.error(`Checking the files of the run in "${boardFolder}" failed:`, error));
  }, intervalMs);
  return () => {
    isWatching = false;
    clearInterval(timer);
  };
}

/** Returns the card records of the cards shown on the board. */
export async function readShownCardRecords(boardFolder: string, appDataFolder?: string): Promise<Record<string, unknown>[]> {
  const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, appDataFolder);
  const removedCardIds = await readRemovedCards(boardFolder, appDataFolder);
  const records: Record<string, unknown>[] = [];
  for (const cardId of context.cardIds) {
    const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
    if (card !== undefined) records.push(card.record);
  }
  return records;
}

/** Returns every prompt in the 0-based slice `[afterLine, upToLine)` of the board's log of interactions, oldest first; lines that are not JSON objects are left out. */
export async function readPrompts(boardFolder: string, afterLine = 0, upToLine?: number, appDataFolder?: string): Promise<Prompt[]> {
  const prompts: Prompt[] = [];
  await streamInteractionLogSlice(boardFolder, Math.max(0, afterLine), upToLine, appDataFolder, (rawLine) => {
    const interaction = parseJson(rawLine);
    if (isJsonObject(interaction) && interaction.action === "prompt" && typeof interaction.text === "string") {
      prompts.push({ text: interaction.text, cardId: typeof interaction.cardId === "string" ? interaction.cardId : undefined });
    }
  });
  return prompts;
}

/** Returns every answer to a question card in the 0-based slice `[afterLine, upToLine)` of the board's log of interactions, oldest first. */
export async function readQuestionAnswers(
  boardFolder: string,
  afterLine = 0,
  upToLine?: number,
  appDataFolder?: string,
): Promise<{ cardId: string; question: string; answer: string }[]> {
  const answers: { cardId: string; question: string; answer: string }[] = [];
  await streamInteractionLogSlice(boardFolder, Math.max(0, afterLine), upToLine, appDataFolder, (rawLine) => {
    const interaction = parseJson(rawLine);
    if (
      isJsonObject(interaction) &&
      interaction.action === "answer-question" &&
      typeof interaction.cardId === "string" &&
      typeof interaction.question === "string" &&
      typeof interaction.answer === "string"
    ) {
      answers.push({ cardId: interaction.cardId, question: interaction.question, answer: interaction.answer });
    }
  });
  return answers;
}

/**
 * Returns every valid "analysis-finished" record in the board's log of interactions in the 0-based slice
 * `[afterLine, upToLine)` (matching the run instruction's range). Entries with invalid card ids or
 * result paths outside `work/analyses/<cardId>/` are ignored.
 */
export async function readFinishedAnalyses(
  boardFolder: string,
  afterLine = 0,
  upToLine?: number,
  appDataFolder?: string,
): Promise<FinishedAnalysisRecord[]> {
  const lines = splitLogLines(await readInteractionLog(boardFolder, appDataFolder));
  const end = upToLine === undefined ? lines.length : Math.min(Math.max(0, upToLine), lines.length);
  const start = afterLine > 0 && afterLine <= end ? afterLine : 0;
  const entries: FinishedAnalysisRecord[] = [];
  for (let index = start; index < end; index++) {
    const interaction = parseJson(lines[index]!);
    if (
      !isJsonObject(interaction) ||
      interaction.action !== "analysis-finished" ||
      typeof interaction.cardId !== "string" ||
      typeof interaction.resultFile !== "string" ||
      !isValidCardId(interaction.cardId) ||
      !isCleanRelativePathInside(interaction.resultFile, [WORK_FOLDER, "analyses", interaction.cardId])
    ) {
      continue;
    }
    entries.push({
      cardId: interaction.cardId,
      resultFile: interaction.resultFile,
      lineNumber: index + 1,
      time: typeof interaction.time === "string" ? interaction.time : "",
    });
  }
  return entries;
}

/** Reads the durable analysis states (pending result card, or failed conversion after a successful run) for currently shown cards. */
export async function readDurableAnalysisStates(
  boardFolder: string,
  shownCardIds: ReadonlySet<string>,
  activeTargetedAnalysisCardIds: ReadonlySet<string> = new Set(),
  appDataFolder?: string,
): Promise<Map<string, DurableAnalysisState>> {
  const logPath = await resolveInteractionLogPath(boardFolder, appDataFolder);
  const scanned = await scanInteractionLogFile(logPath, boardFolder, shownCardIds);
  const targetedOutcomes =
    scanned.latestFinishedByCard.size > 0 ? await readTargetedOutcomes(boardFolder, appDataFolder) : undefined;
  return readDurableAnalysisStatesFromScan(
    boardFolder,
    scanned,
    activeTargetedAnalysisCardIds,
    targetedOutcomes,
    appDataFolder,
  );
}

async function readDurableAnalysisStatesFromScan(
  boardFolder: string,
  scanned: ScannedInteractionLog,
  activeTargetedAnalysisCardIds: ReadonlySet<string>,
  targetedOutcomes: TargetedOutcomes | undefined,
  appDataFolder?: string,
): Promise<Map<string, DurableAnalysisState>> {
  const latestByCard = scanned.latestFinishedByCard;
  const states = new Map<string, DurableAnalysisState>();
  if (latestByCard.size === 0) return states;

  const lastFinishedRun = await readLastFinishedRun(boardFolder, appDataFolder);
  const lastFinishedLines =
    lastFinishedRun === undefined || lastFinishedRun.interactionLogLines > scanned.lineCount ? 0 : lastFinishedRun.interactionLogLines;
  const outcomes = targetedOutcomes ?? (await readTargetedOutcomes(boardFolder, appDataFolder));
  const conversionFailedCandidates = new Map<string, FinishedAnalysisRecord>();
  for (const [cardId, record] of latestByCard) {
    // An actively running targeted analysis-result conversion always remains waiting-for-result-card even if a general run finished first.
    if (activeTargetedAnalysisCardIds.has(cardId)) {
      states.set(cardId, { status: "waiting-for-result-card", lineNumber: record.lineNumber, resultFile: record.resultFile });
      continue;
    }
    const targetedOutcome = outcomes.analyses[cardId];
    if (targetedOutcome !== undefined && targetedOutcome.lineNumber >= record.lineNumber) {
      if (!targetedOutcome.succeeded) {
        if (targetedOutcome.reason !== undefined && targetedOutcome.reason.trim() !== "") {
          states.set(cardId, {
            status: "conversion-failed",
            lineNumber: record.lineNumber,
            reason: targetedOutcome.reason,
          });
        } else {
          conversionFailedCandidates.set(cardId, record);
        }
      }
      continue;
    }
    if (record.lineNumber > lastFinishedLines) {
      states.set(cardId, { status: "waiting-for-result-card", lineNumber: record.lineNumber, resultFile: record.resultFile });
    } else {
      conversionFailedCandidates.set(cardId, record);
    }
  }
  if (conversionFailedCandidates.size > 0) {
    const loggedReasons = await readRunConversionFailureReasons(boardFolder, conversionFailedCandidates);
    for (const [cardId, record] of conversionFailedCandidates) {
      states.set(cardId, {
        status: "conversion-failed",
        lineNumber: record.lineNumber,
        reason: loggedReasons.get(cardId) ?? "The run made no card from the result",
      });
    }
  }
  return states;
}

/** The prompts and the answered question cards, newest first, at most MAX_PROMPT_HISTORY_ITEMS of them. */
function buildPromptHistory(
  recentPrompts: readonly ScannedPromptRecord[],
  answeredQuestions: readonly AnsweredQuestionRecord[],
  targetedOutcomes: TargetedOutcomes | undefined,
  shownCardIds: ReadonlySet<string>,
): PromptHistoryItem[] {
  const outputsByLine = new Map<number, string[]>();
  for (const outcome of Object.values(targetedOutcomes?.prompts ?? {})) {
    const shownOutputs = outcome.outputCardIds.filter((cardId) => shownCardIds.has(cardId));
    if (shownOutputs.length === 0) continue;
    const existing = outputsByLine.get(outcome.lineNumber);
    if (existing === undefined) {
      outputsByLine.set(outcome.lineNumber, [...new Set(shownOutputs)]);
    } else {
      for (const cardId of shownOutputs) {
        if (!existing.includes(cardId)) existing.push(cardId);
      }
    }
  }
  const items: { lineNumber: number; item: PromptHistoryItem }[] = [
    ...recentPrompts.map((prompt) => ({
      lineNumber: prompt.lineNumber,
      item: {
        id: `prompt:${prompt.lineNumber}`,
        text: prompt.text,
        time: prompt.time,
        ...(prompt.cardId === undefined ? {} : { cardId: prompt.cardId }),
        outputCardIds: outputsByLine.get(prompt.lineNumber) ?? [],
      },
    })),
    ...answeredQuestions.map(({ lineNumber, time, cardId, questionText, answer, question }) => ({
      lineNumber,
      item: {
        id: `question:${cardId}`,
        text: questionText,
        time,
        outputCardIds: [],
        answeredQuestion: { cardId, answer, ...(question === undefined ? {} : { question }) },
      },
    })),
  ];
  return items
    .sort((a, b) => b.lineNumber - a.lineNumber)
    .slice(0, MAX_PROMPT_HISTORY_ITEMS)
    .map(({ item }) => item);
}

/** Reads the card ids currently listed in `removed-cards.json`. */
export async function readRemovedCardIds(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  return readRemovedCards(boardFolder, appDataFolder);
}

/** Returns the ids of the pinned cards, most recently pinned first, replayed from the board's log of interactions. */
export async function readPinnedCardIds(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  return (await readInteractionDerivedState(boardFolder, appDataFolder)).pinnedCardIds;
}

/** The ids of the pinned cards, most recently pinned first, and of the cards with a thumbs up. */
export interface PinnedAndThumbsUpCardIds {
  pinnedCardIds: string[];
  thumbsUpCardIds: string[];
}

export async function readPinnedAndThumbsUpCardIds(boardFolder: string, appDataFolder?: string): Promise<PinnedAndThumbsUpCardIds> {
  const { pinnedCardIds, thumbsUpCardIds } = await readInteractionDerivedState(boardFolder, appDataFolder);
  return { pinnedCardIds, thumbsUpCardIds };
}

/** Reads the card ids registered by the server in `user-cards.json` (never following symlinks). */
export async function readUserCardIds(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  return readUserCards(boardFolder, appDataFolder);
}

/** Reads the ordered card ids currently listed in `demoted-cards.json` without following symlinks. */
export async function readDemotedCardIds(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  return readDemotedCards(boardFolder, appDataFolder);
}

/**
 * Returns every "thumbs-down" record with a non-empty reason in the board's interaction log in the 0-based
 * slice `[afterLine, upToLine)`.
 */
export async function readThumbsDownReasons(
  boardFolder: string,
  afterLine = 0,
  upToLine?: number,
  appDataFolder?: string,
): Promise<ThumbsDownReasonRecord[]> {
  const lines = splitLogLines(await readInteractionLog(boardFolder, appDataFolder));
  const end = upToLine === undefined ? lines.length : Math.min(Math.max(0, upToLine), lines.length);
  const start = afterLine > 0 && afterLine <= end ? afterLine : 0;
  const entries: ThumbsDownReasonRecord[] = [];
  for (let index = start; index < end; index++) {
    const interaction = parseJson(lines[index]!);
    if (
      !isJsonObject(interaction) ||
      interaction.action !== "thumbs-down" ||
      typeof interaction.cardId !== "string" ||
      typeof interaction.reason !== "string"
    ) {
      continue;
    }
    const reason = interaction.reason.trim();
    if (reason === "") continue;
    entries.push({
      cardId: interaction.cardId,
      reason,
      lineNumber: index + 1,
      time: typeof interaction.time === "string" ? interaction.time : "",
    });
  }
  return entries;
}

/**
 * Returns every valid "remake-card" record in the board's interaction log in the 0-based slice
 * `[afterLine, upToLine)`.
 */
export async function readRemakeRequests(
  boardFolder: string,
  afterLine = 0,
  upToLine?: number,
  appDataFolder?: string,
): Promise<RemakeCardRecord[]> {
  const lines = splitLogLines(await readInteractionLog(boardFolder, appDataFolder));
  const end = upToLine === undefined ? lines.length : Math.min(Math.max(0, upToLine), lines.length);
  const start = afterLine > 0 && afterLine <= end ? afterLine : 0;
  const entries: RemakeCardRecord[] = [];
  for (let index = start; index < end; index++) {
    const interaction = parseJson(lines[index]!);
    if (
      !isJsonObject(interaction) ||
      interaction.action !== "remake-card" ||
      typeof interaction.cardId !== "string" ||
      !isValidCardId(interaction.cardId) ||
      typeof interaction.feedback !== "string"
    ) {
      continue;
    }
    const feedback = interaction.feedback.trim();
    if (feedback === "") continue;
    entries.push({
      cardId: interaction.cardId,
      feedback,
      lineNumber: index + 1,
      time: typeof interaction.time === "string" ? interaction.time : "",
    });
  }
  return entries;
}

export class BoardStore {
  readonly boardsFolder: string;
  /** What the runs of a board use until the user chooses in the picker. */
  readonly defaultAgentProgramChoice: AgentProgramChoice;
  /** App-private data directory outside agent-writable board folders for authoritative board state, staging, and quarantine. */
  readonly appDataFolder: string | undefined;
  /** The user's actions are recorded one after another, so that two quick actions cannot overwrite each other. */
  private recording: Promise<void> = Promise.resolve();

  constructor(boardsFolder: string, defaultAgentProgramChoice: AgentProgramChoice, appDataFolder?: string) {
    this.boardsFolder = boardsFolder;
    this.defaultAgentProgramChoice = defaultAgentProgramChoice;
    this.appDataFolder = appDataFolder;
  }

  /** Lists the boards, newest first. A folder whose board file cannot be read is left out. */
  async listBoards(): Promise<BoardSummary[]> {
    const boards: (BoardSummary & { createdAt: string })[] = [];
    for (const folderName of await this.listBoardFolders()) {
      const board = await readBoardFile(path.join(this.boardsFolder, folderName));
      if (board === undefined) {
        console.warn(`The board folder "${folderName}" is left out: its ${BOARD_FILE} cannot be read.`);
        continue;
      }
      boards.push({ id: folderName, name: board.name, createdAt: board.createdAt });
    }
    boards.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return boards.map(({ id, name }) => ({ id, name }));
  }

  /** Removes the files that an add of sources left half copied when the app was quit or ended during the add. */
  async removeUnfinishedSourceCopies(): Promise<void> {
    for (const folderName of await this.listBoardFolders()) {
      const boardFolder = path.join(this.boardsFolder, folderName);
      for (const name of await readdir(boardFolder)) {
        if (name.startsWith(SOURCES_BEING_COPIED_PREFIX)) {
          await removeConfinedTree(boardFolder, [name], this.appDataFolder);
        }
      }
    }
    if (this.appDataFolder !== undefined) {
      for (const folder of [APP_STAGING_FOLDER, "export-synthesis", "export-staging"]) {
        const dir = path.join(this.appDataFolder, folder);
        for (const name of await readdir(dir).catch(() => [])) {
          await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  /** Creates the board folder, copies the dropped or chosen files into it as sources and returns the board id and saved source names. */
  async createBoard(request: CreateBoardRequest): Promise<{ id: string; sourceNames: string[] }> {
    const name = request.name.trim();
    if (name.includes("\0")) throw new InvalidBoardRequest("The board name cannot contain NUL bytes.");
    // Codex 0.172.0 cannot build its sandbox for a folder whose name holds a double quote.
    const folderName = name.replace(/[/\\:"]/g, "-").replace(/^[.\s]+/, "");
    if (folderName === "") throw new InvalidBoardRequest("A board needs a name.");
    if (Buffer.byteLength(folderName) > MAX_FOLDER_NAME_BYTES) throw new InvalidBoardRequest("The board name is too long.");
    if (request.sourcePaths.length === 0) throw new InvalidBoardRequest("A board needs at least one source.");
    await validateSourcePaths(request.sourcePaths);

    const id = await this.makeBoardFolder(folderName);
    const boardFolder = path.join(this.boardsFolder, id);
    let sourceNames: string[];
    try {
      await mkdir(path.join(boardFolder, SOURCES_FOLDER));
      await mkdir(path.join(boardFolder, CARDS_FOLDER));
      sourceNames = await copySources(boardFolder, request.sourcePaths, this.appDataFolder);
      const interestLine = request.interestLine.trim();
      const initialInterestProfile = interestLine === "" ? "" : interestLine + "\n";
      await writeFile(path.join(boardFolder, INTEREST_PROFILE_FILE), initialInterestProfile);
      const stateId = randomBytes(16).toString("hex");
      const board: BoardFile = { name, createdAt: new Date().toISOString(), stateId };
      await writeFile(path.join(boardFolder, BOARD_FILE), JSON.stringify(board, null, 2) + "\n");
      // Initialize authoritative app-private state so a freshly created board never trusts tampered board files.
      await this.initializeAuthoritativeState(boardFolder, stateId, initialInterestProfile);
    } catch (error) {
      await rm(boardFolder, { recursive: true, force: true });
      throw error;
    }
    return { id, sourceNames };
  }

  /**
   * Copies the dropped or chosen files into the board folder as sources and returns their saved file names.
   * A source never overwrites another: a name already taken gets a number, as "paper 2.pdf" next to "paper.pdf".
   */
  async addSources(boardId: string, sourcePaths: string[]): Promise<string[]> {
    const boardFolder = await this.boardFolder(boardId);
    if (sourcePaths.length === 0) throw new InvalidBoardRequest("No sources to add.");
    await validateSourcePaths(sourcePaths);
    return copySources(boardFolder, sourcePaths, this.appDataFolder);
  }

  /**
   * Saves downloaded bytes into the board's sources folder without overwriting an existing source,
   * and returns the saved file name. Writes outside sources/ first so a half-written file never appears.
   */
  async addDownloadedSource(boardId: string, fileName: string, bytes: Buffer): Promise<string> {
    const boardFolder = await this.boardFolder(boardId);
    if (!isValidSourceFileName(fileName)) {
      throw new InvalidBoardRequest(`"${fileName}" is not a valid source file name.`);
    }
    const sourcesFolder = await ensureConfinedFolder(boardFolder, [SOURCES_FOLDER]);
    const copyFolder = await createStagingFolder(boardFolder, this.appDataFolder);
    try {
      const copyPath = path.join(copyFolder, "0");
      await writeFile(copyPath, bytes, { flag: "wx" });
      return await putIntoSources(copyPath, sourcesFolder, fileName, this.appDataFolder !== undefined);
    } finally {
      await rm(copyFolder, { recursive: true, force: true });
    }
  }

  /**
   * Records in app-private state that `sourceNames` were added from paper suggestion card `cardId`,
   * so reopening the board continues to offer "Remove source" while those files remain in `sources/`.
   */
  async recordSuggestionSources(boardId: string, cardId: string, sourceNames: readonly string[]): Promise<void> {
    if (!isValidCardId(cardId)) throw new InvalidBoardRequest(`"${cardId}" is not a valid card id.`);
    const validNames = sourceNames.filter(isValidSourceFileName);
    if (validNames.length === 0) return;
    const boardFolder = await this.boardFolder(boardId);
    await this.recordInOrder(async () => {
      const liveBoardFolder = await this.boardFolder(boardId);
      const current = await readSuggestionSources(liveBoardFolder, this.appDataFolder);
      const merged = [...(current[cardId] ?? [])];
      for (const name of validNames) {
        if (!merged.includes(name)) merged.push(name);
      }
      current[cardId] = merged;
      await writeSuggestionSources(liveBoardFolder, current, this.appDataFolder);
    });
  }

  /**
   * Removes a regular source file strictly confined inside the board's `sources/` folder, refusing
   * traversal, slashes, leading dots, symlinks, directories, and missing files, and clears any
   * persisted paper-suggestion link referencing it.
   */
  async removeSource(boardId: string, sourceName: string): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    if (!isValidSourceFileName(sourceName)) {
      throw new InvalidBoardRequest(`"${sourceName}" is not a valid source file name.`);
    }
    const sourcesDir = await verifyConfinedPath(boardFolder, SOURCES_FOLDER);
    if (sourcesDir === undefined) {
      throw new BoardNotFound(`No source "${sourceName}" on board "${boardId}".`);
    }
    const entries = await readdir(sourcesDir).catch(() => [] as string[]);
    const normalizedTarget = sourceName.normalize("NFC");
    const matchedEntry =
      entries.find((entry) => entry === sourceName) ??
      entries.find((entry) => entry.normalize("NFC") === normalizedTarget);
    if (matchedEntry === undefined) {
      await this.pruneMissingSuggestionSources(boardFolder);
      throw new BoardNotFound(`No source "${sourceName}" on board "${boardId}".`);
    }
    if (!isValidSourceFileName(matchedEntry)) {
      throw new InvalidBoardRequest(`"${sourceName}" is not a valid source file name.`);
    }
    const candidatePath = path.join(sourcesDir, matchedEntry);
    let stats;
    try {
      stats = await lstat(candidatePath);
    } catch (error) {
      if (isMissingFileError(error)) {
        await this.pruneMissingSuggestionSources(boardFolder);
        throw new BoardNotFound(`No source "${sourceName}" on board "${boardId}".`);
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new InvalidBoardRequest(`"${sourceName}" is a symbolic link and cannot be removed.`);
    }
    if (stats.isDirectory() || !stats.isFile()) {
      throw new InvalidBoardRequest(`"${sourceName}" is not a regular file in ${SOURCES_FOLDER}/.`);
    }
    const verifiedPath = await verifyConfinedPath(boardFolder, `${SOURCES_FOLDER}/${matchedEntry}`, [SOURCES_FOLDER]);
    if (verifiedPath === undefined) {
      throw new InvalidBoardRequest(`"${sourceName}" could not be verified inside ${SOURCES_FOLDER}/.`);
    }
    const verifiedStats = await lstat(verifiedPath).catch(() => undefined);
    if (verifiedStats === undefined || verifiedStats.isSymbolicLink() || !verifiedStats.isFile()) {
      throw new InvalidBoardRequest(`"${sourceName}" is not a confined regular file in ${SOURCES_FOLDER}/.`);
    }
    await removeConfinedTree(boardFolder, [SOURCES_FOLDER, matchedEntry], this.appDataFolder);
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const current = await readSuggestionSources(boardFolder, this.appDataFolder);
      let changed = false;
      for (const [cardId, names] of Object.entries(current)) {
        const remaining = names.filter((name) => name !== sourceName && name !== matchedEntry && name.normalize("NFC") !== normalizedTarget);
        if (remaining.length !== names.length) {
          changed = true;
          if (remaining.length === 0) {
            delete current[cardId];
          } else {
            current[cardId] = remaining;
          }
        }
      }
      if (changed) {
        await writeSuggestionSources(boardFolder, current, this.appDataFolder);
      }
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      let outcomesChanged = false;
      for (const [runId, outcome] of Object.entries(outcomes.sourceIngests)) {
        if (
          outcome.sourceName === sourceName ||
          outcome.sourceName === matchedEntry ||
          outcome.sourceName.normalize("NFC") === normalizedTarget
        ) {
          delete outcomes.sourceIngests[runId];
          outcomesChanged = true;
        }
      }
      if (outcomesChanged) {
        await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
      }
      const lastFinishedRun = await readLastFinishedRun(boardFolder, this.appDataFolder);
      if (lastFinishedRun !== undefined) {
        const remainingSources = lastFinishedRun.sources.filter(
          (name) => name !== sourceName && name !== matchedEntry && name.normalize("NFC") !== normalizedTarget,
        );
        if (remainingSources.length !== lastFinishedRun.sources.length) {
          await writeLastFinishedRun(boardFolder, { ...lastFinishedRun, sources: remainingSources }, this.appDataFolder);
        }
      }
    });
  }

  /** Returns the folder of an existing board, refusing any id that is not a real board folder in the boards folder. */
  async boardFolder(boardId: string): Promise<string> {
    const isFolderName = boardId !== "" && !boardId.startsWith(".") && !/[/\\]/.test(boardId) && !boardId.includes("\0");
    if (!isFolderName) throw new BoardNotFound(`No board "${boardId}".`);
    const boardFolder = path.join(this.boardsFolder, boardId);
    const realBoardsFolder = await realpath(this.boardsFolder).catch(() => undefined);
    const realBoard = await resolveRealDirectory(boardFolder);
    if (
      realBoardsFolder === undefined ||
      realBoard === undefined ||
      path.dirname(realBoard) !== realBoardsFolder ||
      path.basename(realBoard) !== boardId
    ) {
      throw new BoardNotFound(`No board "${boardId}".`);
    }
    const boardFileText = await readConfinedTextFile(boardFolder, [BOARD_FILE], MAX_SMALL_METADATA_BYTES);
    if (boardFileText === undefined) {
      throw new BoardNotFound(`No board "${boardId}".`);
    }
    return boardFolder;
  }

  /** Permanently deletes a board folder (confined inside `boardsFolder`) and its app-private state. */
  async deleteBoard(boardId: string): Promise<void> {
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const boardFile = await readBoardFile(boardFolder);
      if (boardFile === undefined) throw new BoardNotFound(`No board "${boardId}".`);
      const realBoard = await requireRealDirectory(boardFolder);
      const inodeKey = await boardFolderInodeKey(realBoard);
      const stateDir =
        this.appDataFolder === undefined ? undefined : await appBoardStateFolder(boardFolder, this.appDataFolder);
      if (this.appDataFolder !== undefined && stateDir !== undefined) {
        const pendingMigration = boardStateMigrationLocks.get(`${this.appDataFolder}::${stateDir}`);
        if (pendingMigration !== undefined) await pendingMigration.catch(() => {});
      }

      await removeConfinedTree(this.boardsFolder, [boardId], this.appDataFolder);
      const remaining = await lstat(boardFolder).catch(() => undefined);
      if (remaining !== undefined) {
        throw new Error(`Could not remove board folder "${boardId}".`);
      }

      const realPrefix = realBoard.endsWith(path.sep) ? realBoard : realBoard + path.sep;
      const resolvedBoard = path.resolve(boardFolder);
      const resolvedPrefix = resolvedBoard.endsWith(path.sep) ? resolvedBoard : resolvedBoard + path.sep;
      for (const cachedPath of [...cardFileChecks.keys()]) {
        if (cachedPath.startsWith(realPrefix) || cachedPath.startsWith(resolvedPrefix)) {
          cardFileChecks.delete(cachedPath);
        }
      }

      if (this.appDataFolder !== undefined) {
        await removeAppBoardState(this.appDataFolder, realBoard, inodeKey, stateDir);
      }
    });
  }

  async readBoard(
    boardId: string,
    run: RunReport | null,
    analysisStates: ReadonlyMap<string, LiveAnalysisState> = new Map(),
    targetedRuns: TargetedRunReport[] = [],
    exportProcesses: readonly ActiveProcessReport[] = [],
    lastExport: ExportJobOutcome | null = null,
    jobs: BoardJobs = { queuedJobs: [], migratedCardIds: new Set() },
  ): Promise<BoardReport> {
    const boardFolder = await this.boardFolder(boardId);
    if (this.appDataFolder !== undefined) {
      await ensureAppBoardStateInitialized(boardFolder, this.appDataFolder);
    }
    const board = await readBoardFile(boardFolder);
    if (board === undefined) throw new BoardNotFound(`The ${BOARD_FILE} of board "${boardId}" cannot be read.`);
    const { interestProfile, findings } = await readAcceptedMemorySnapshot(boardFolder, this.appDataFolder);
    const rejectedRewrites = await readRejectedReasons(boardFolder, this.appDataFolder);
    const revertedChanges = await readRevertedChanges(boardFolder, this.appDataFolder);
    const endOfRunMessage = (await readConfinedTextFile(boardFolder, [END_OF_RUN_MESSAGE_FILE], MAX_METADATA_BYTES))?.trimEnd() || null;
    const agentProgramChoice = await readAgentProgramChoice(boardFolder, this.defaultAgentProgramChoice, this.appDataFolder);
    const activeTargetedRemakeCardIds = new Set(
      targetedRuns
        .filter((targeted) => targeted.kind === "remake-card" && targeted.targetCardId !== undefined)
        .map((targeted) => targeted.targetCardId!),
    );
    const activeTargetedAnalysisCardIds = new Set(
      targetedRuns
        .filter((targeted) => targeted.kind === "analysis-result" && targeted.targetCardId !== undefined)
        .map((targeted) => targeted.targetCardId!),
    );
    const { cards, titles, hasStaleSuggestionSources, promptHistory } = await readShownCards(
      boardFolder,
      analysisStates,
      activeTargetedRemakeCardIds,
      activeTargetedAnalysisCardIds,
      this.appDataFolder,
      jobs.migratedCardIds,
    );
    if (hasStaleSuggestionSources) {
      await this.pruneMissingSuggestionSources(boardFolder);
    }
    const activeProcesses = [...buildActiveProcesses(run, targetedRuns, cards, titles), ...exportProcesses];
    return {
      id: boardId,
      name: board.name,
      interestProfile,
      findings,
      ...(Object.keys(rejectedRewrites).length === 0 ? {} : { rejectedRewrites }),
      ...(revertedChanges.length === 0 ? {} : { revertedChanges }),
      agentProgramChoice,
      run,
      targetedRuns,
      activeProcesses,
      queuedJobs: jobs.queuedJobs,
      ...(lastExport === null ? {} : { lastExport }),
      endOfRunMessage,
      cards,
      ...(promptHistory.length === 0 ? {} : { promptHistory }),
    };
  }

  /** Returns the title (or undefined) of a currently shown card, throwing BoardNotFound if it is not shown. */
  async readShownCardTitle(boardId: string, cardId: string): Promise<string | undefined> {
    return (await this.readShownCardOfBoard(boardId, cardId)).title;
  }

  /** Returns the HTML of a card that is shown; a card that is not shown is not served. */
  /**
   * Returns the validated HTML and record of a card that is shown, verifying that the served bytes match
   * the SHA-256 hash inspected during validation so a concurrent rewrite cannot slip unchecked HTML through.
   */
  async readCardPage(boardId: string, cardId: string): Promise<{ html: string; record: Record<string, unknown> }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const shown = await this.readShownCardOfBoard(boardId, cardId);
      const boardFolder = await this.boardFolder(boardId);
      const html = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
      if (html === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      if (sha256Text(html) === shown.htmlSha256) {
        return { html, record: shown.record };
      }
    }
    throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
  }

  /** Returns the HTML of a card that is shown, as it is in the board folder. */
  async readCardHtml(boardId: string, cardId: string): Promise<string> {
    return (await this.readCardPage(boardId, cardId)).html;
  }

  /** Returns the card record of a card that is shown, as it is in the board folder. */
  async readCardRecord(boardId: string, cardId: string): Promise<Record<string, unknown>> {
    return (await this.readShownCardOfBoard(boardId, cardId)).record;
  }

  /**
   * Returns the authoritative user prompt text that produced `cardId`, derived from app-private
   * `targeted-outcomes.json` and `interaction-log.jsonl`, or undefined when the card was not generated by a prompt.
   */
  async readAskedPromptForCard(boardId: string, cardId: string): Promise<string | undefined> {
    if (!isValidCardId(cardId)) return undefined;
    const boardFolder = await this.boardFolder(boardId);
    if (this.appDataFolder !== undefined) {
      await ensureAppBoardStateInitialized(boardFolder, this.appDataFolder);
    }
    const targetedOutcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
    let targetLineNumber = 0;
    for (const outcome of Object.values(targetedOutcomes.prompts)) {
      if (outcome.outputCardIds.includes(cardId) && outcome.lineNumber > targetLineNumber) {
        targetLineNumber = outcome.lineNumber;
      }
    }
    if (targetLineNumber === 0) return undefined;
    const logPath = await resolveInteractionLogPath(boardFolder, this.appDataFolder);
    return readPromptTextAtLogLine(logPath, targetLineNumber);
  }

  /**
   * Returns the PDF source and the page that the card record of a shown extracted card names, or of the
   * original figure of a shown computed card that recreates one. The source must be a file in the sources
   * folder itself, not a link to a file elsewhere, since an agent program that writes in the board folder
   * can also write links.
   */
  async readSourcePage(boardId: string, cardId: string): Promise<{ filePath: string; page: number }> {
    const sourcePage = findSourcePage(readCardRecordFields(await this.readCardRecord(boardId, cardId)));
    if (sourcePage === undefined) throw new InvalidBoardRequest(`The card record of card "${cardId}" names no page of a source.`);
    const { source, page } = sourcePage;
    const notFound = new BoardNotFound(`The source "${source}" of card "${cardId}" is not a file in the ${SOURCES_FOLDER} folder of board "${boardId}".`);
    if (source !== path.basename(source) || source.startsWith(".")) throw notFound;
    if (!isPdfFileName(source)) throw new InvalidBoardRequest(`The source "${source}" of card "${cardId}" is not a PDF file.`);
    const filePath = path.join(await requireRealDirectory(await this.boardFolder(boardId)), SOURCES_FOLDER, source);
    const realFilePath = await realpath(filePath).catch((error: unknown) => {
      // A link that points at itself, directly or through others, leads to no file either.
      if (isMissingFileError(error) || (error instanceof Error && "code" in error && error.code === "ELOOP")) return undefined;
      throw error;
    });
    if (realFilePath !== filePath || !(await isFile(filePath))) throw notFound;
    return { filePath, page };
  }

  /** Returns the validated http or https link of a shown paper suggestion card. */
  async readSuggestionLink(boardId: string, cardId: string): Promise<string> {
    const fields = readCardRecordFields(await this.readCardRecord(boardId, cardId));
    if (fields.kind !== "suggestion" || fields.link === undefined) {
      throw new InvalidBoardRequest(`The card "${cardId}" is not a suggested paper with a link.`);
    }
    const url = parseHttpUrl(fields.link);
    if (url === undefined) throw new InvalidBoardRequest(`The link of card "${cardId}" is not an http or https address.`);
    return url.href;
  }

  /**
   * Validates that `cardId` is an exact, currently shown analysis suggestion card with runnable Python code
   * and valid optional packages, returning its board folder, code, packages, and durable state if any.
   */
  async readAnalysisSuggestion(
    boardId: string,
    cardId: string,
    activeTargetedAnalysisCardIds: ReadonlySet<string> = new Set(),
  ): Promise<{ boardFolder: string; code: string; packages: string[]; durableState: DurableAnalysisState | undefined; title?: string }> {
    const boardFolder = await this.boardFolder(boardId);
    const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
    const card = await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder, this.appDataFolder), context, userCardHashes);
    if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    const fields = readCardRecordFields(card.record);
    if (fields.kind !== "suggestion" || fields.link !== undefined) {
      throw new InvalidBoardRequest(`The card "${cardId}" is not a suggested analysis.`);
    }
    if (fields.code === undefined) {
      throw new InvalidBoardRequest(`The suggested analysis "${cardId}" has no Python code in its card record.`);
    }
    let packages: string[];
    try {
      packages = fields.packages === undefined ? [] : validateAnalysisPackages(fields.packages);
    } catch (error) {
      throw new InvalidBoardRequest(error instanceof Error ? error.message : String(error));
    }
    const durableStates = await readDurableAnalysisStates(boardFolder, new Set([cardId]), activeTargetedAnalysisCardIds, this.appDataFolder);
    return {
      boardFolder,
      code: fields.code,
      packages,
      durableState: durableStates.get(cardId),
      ...(card.title === undefined ? {} : { title: card.title }),
    };
  }

  /** Returns the current runnable `code` for each shown analysis suggestion card on `boardId` (exact card ids). */
  async readShownAnalysisCodes(boardId: string): Promise<Map<string, string>> {
    return new Map((await this.readShownAnalysisSuggestions(boardId)).map((suggestion) => [suggestion.cardId, suggestion.code]));
  }

  /** Returns each shown analysis suggestion card on `boardId` (a suggestion card with "code" and no "link"). */
  async readShownAnalysisSuggestions(boardId: string): Promise<AnalysisSuggestion[]> {
    const boardFolder = await this.boardFolder(boardId);
    const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
    const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
    const suggestions: AnalysisSuggestion[] = [];
    for (const cardId of context.cardIds) {
      const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
      if (card === undefined) continue;
      const fields = readCardRecordFields(card.record);
      if (fields.kind === "suggestion" && fields.link === undefined && fields.code !== undefined) {
        suggestions.push({
          cardId,
          code: fields.code,
          ...(card.title === undefined ? {} : { title: card.title }),
          ...(fields.reason === undefined ? {} : { reason: fields.reason }),
          ...(fields.packages === undefined ? {} : { packages: fields.packages }),
        });
      }
    }
    return suggestions;
  }

  /** Returns the current durable analysis state for a shown card, or undefined if none. */
  async readCardDurableAnalysisState(
    boardId: string,
    cardId: string,
    activeTargetedAnalysisCardIds: ReadonlySet<string> = new Set(),
  ): Promise<DurableAnalysisState | undefined> {
    const boardFolder = await this.boardFolder(boardId);
    const durable = await readDurableAnalysisStates(boardFolder, new Set([cardId]), activeTargetedAnalysisCardIds, this.appDataFolder);
    return durable.get(cardId);
  }

  /**
   * Records in the board's log of interactions that a background analysis finished with its result at `resultFile`,
   * ONLY if `cardId` is still shown on the board as an analysis suggestion with the exact same `expectedCode`.
   * Returns the 1-based log line number when recorded, or undefined when skipped.
   */
  async recordAnalysisFinishedIfUnchanged(boardId: string, cardId: string, expectedCode: string, resultFile: string): Promise<number | undefined> {
    const boardFolder = await this.boardFolder(boardId);
    let lineNumber: number | undefined;
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const card = await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder, this.appDataFolder), context, userCardHashes);
      if (card === undefined) return;
      const fields = readCardRecordFields(card.record);
      if (fields.kind !== "suggestion" || fields.link !== undefined || fields.code !== expectedCode) return;
      const interaction: AnalysisFinishedInteraction = { time: new Date().toISOString(), action: "analysis-finished", cardId, resultFile };
      lineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
    });
    return lineNumber;
  }

  /**
   * Writes the action on a shown card to the board's log of interactions at once, unless it changes
   * nothing, such as a pin on a pinned card. A thumbs down also adds the card to the list of removed
   * cards; the files of a removed card are kept. Pinning or thumbs-upping a demoted card clears its
   * demoted status.
   */
  /** Writes the user's action on a spec to the board's log of interactions. */
  async recordSpecAction(boardId: string, specId: string, action: SpecAction): Promise<void> {
    return this.recordInOrder(async () => {
      const interaction: SpecInteraction = { time: new Date().toISOString(), action, specId };
      await appendInteractionAndState(await this.boardFolder(boardId), interaction, this.appDataFolder);
    });
  }

  async recordCardAction(boardId: string, cardId: string, action: CardAction): Promise<void> {
    if (action === "thumbs-down") return this.recordThumbsDown(boardId, cardId);
    await this.boardFolder(boardId);
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
      if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      // A question card is answered or declined, never kept: it has no pin and no thumbs up.
      if (card.record.kind === "question" && (action === "pin" || action === "thumbs-up")) {
        throw new InvalidBoardRequest(`The question card "${cardId}" cannot be given a ${action === "pin" ? "pin" : "thumbs up"}; answer it or give it a thumbs down.`);
      }
      const derived = await readInteractionDerivedState(boardFolder, this.appDataFolder);
      const pinnedCardIds = derived.pinnedCardIds;
      const thumbsUpCardIds = new Set(derived.thumbsUpCardIds);
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      const isDemoted = demotedCardIds.includes(cardId);
      const changesNothing =
        (action === "thumbs-up" && thumbsUpCardIds.has(cardId) && !isDemoted) ||
        (action === "withdraw-thumbs-up" && !thumbsUpCardIds.has(cardId)) ||
        (action === "pin" && pinnedCardIds.includes(cardId) && !isDemoted) ||
        (action === "unpin" && !pinnedCardIds.includes(cardId));
      if (changesNothing) return;

      const interaction: CardInteraction = { time: new Date().toISOString(), action, cardId };
      await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      if ((action === "pin" || action === "thumbs-up") && isDemoted) {
        await writeDemotedCards(boardFolder, demotedCardIds.filter((id) => id !== cardId), this.appDataFolder);
      }
    });
  }

  /**
   * Records a thumbs-down removal on a shown card (with an optional reason), adds it to `removed-cards.json`,
   * and clears it from `demoted-cards.json` if present. The files of a removed card are kept.
   */
  async recordThumbsDown(boardId: string, cardId: string, reason?: string): Promise<void> {
    await this.boardFolder(boardId);
    const trimmedReason = reason?.trim();
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      if ((await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const interaction: CardInteraction = {
        time: new Date().toISOString(),
        action: "thumbs-down",
        cardId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      };
      await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      await writeRemovedCards(boardFolder, [...removedCardIds, cardId], this.appDataFolder);
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      if (demotedCardIds.includes(cardId)) {
        await writeDemotedCards(boardFolder, demotedCardIds.filter((id) => id !== cardId), this.appDataFolder);
      }
    });
  }

  /**
   * Sends a shown card to the end of the board without deleting it: unpins it if pinned, appends it to
   * the confined app-owned `demoted-cards.json`, and logs `{ action: "send-to-end", cardId, reason? }`.
   */
  async recordSendToEnd(boardId: string, cardId: string, reason?: string): Promise<void> {
    await this.boardFolder(boardId);
    const trimmedReason = reason?.trim();
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      if ((await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const interaction: SendToEndInteraction = {
        time: new Date().toISOString(),
        action: "send-to-end",
        cardId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      };
      await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      const nextDemoted = [...demotedCardIds.filter((id) => id !== cardId), cardId];
      await writeDemotedCards(boardFolder, nextDemoted, this.appDataFolder);
    });
  }

  /**
   * Records a user request to remake a shown card according to `feedback` in `interaction-log.jsonl`.
   * Returns the 1-based log line number and the card's title (if present).
   */
  async recordRemakeCard(boardId: string, cardId: string, feedback: string): Promise<{ lineNumber: number; title?: string }> {
    const trimmedFeedback = feedback.trim();
    if (trimmedFeedback === "") throw new InvalidBoardRequest("Remaking a card needs feedback.");
    await this.boardFolder(boardId);
    let result: { lineNumber: number; title?: string } = { lineNumber: 0 };
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
      if (card === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const interaction: RemakeCardInteraction = {
        time: new Date().toISOString(),
        action: "remake-card",
        cardId,
        feedback: trimmedFeedback,
      };
      const lineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      result = { lineNumber, ...(card.title === undefined ? {} : { title: card.title }) };
    });
    return result;
  }

  /**
   * Records a user request to search the web for related external papers and online resources in
   * `interaction-log.jsonl`. Returns the 1-based log line number and trimmed query (if provided).
   */
  async recordWebSearch(boardId: string, query?: string): Promise<{ lineNumber: number; query?: string }> {
    const trimmedQuery = query?.trim() || undefined;
    await this.boardFolder(boardId);
    let lineNumber = 0;
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const interaction: WebSearchInteraction = {
        time: new Date().toISOString(),
        action: "web-search",
        ...(trimmedQuery === undefined ? {} : { query: trimmedQuery }),
      };
      lineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
    });
    return { lineNumber, ...(trimmedQuery === undefined ? {} : { query: trimmedQuery }) };
  }

  /** Writes a prompt to the board's log of interactions at once: for the whole board, or about a shown card. */
  async recordPrompt(boardId: string, text: string, cardId: string | undefined): Promise<{ lineNumber: number; title?: string }> {
    const promptText = text.trim();
    if (promptText === "") throw new InvalidBoardRequest("A prompt needs text.");
    await this.boardFolder(boardId);
    let result: { lineNumber: number; title?: string } = { lineNumber: 0 };
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      let title: string | undefined;
      if (cardId !== undefined) {
        const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
        const card = await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder, this.appDataFolder), context, userCardHashes);
        if (card === undefined) {
          throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
        }
        title = card.title;
      }
      const interaction: PromptInteraction = { time: new Date().toISOString(), action: "prompt", text: promptText, cardId };
      const lineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      result = { lineNumber, ...(title === undefined ? {} : { title }) };
    });
    return result;
  }

  /**
   * Writes the user's answer to a question card to the board's log of interactions, with the card's question, and takes
   * the card off the board by adding it to the list of removed cards. The card is an open question card, a start-up
   * question not yet made into a card, whose question is `startUpQuestion`, or one the user answered before, whose answer
   * this one replaces. Returns the 1-based line number of the answer.
   */
  async recordAnswer(boardId: string, cardId: string, answer: string, startUpQuestion?: string): Promise<number> {
    const trimmedAnswer = answer.trim();
    if (trimmedAnswer === "") throw new InvalidBoardRequest("An answer needs text.");
    await this.boardFolder(boardId);
    let lineNumber = 0;
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const openCard = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
      const openQuestionText = openCard?.record.kind === "question" ? (openCard.record.question as string) : undefined;
      const questionText =
        openQuestionText ??
        startUpQuestion ??
        (await scanInteractionLogFile(await resolveInteractionLogPath(boardFolder, this.appDataFolder), boardFolder)).latestAnswers.get(cardId)
          ?.questionText;
      if (questionText === undefined) throw new BoardNotFound(`No question card "${cardId}" is open or answered on board "${boardId}".`);
      const interaction: AnswerQuestionInteraction = {
        time: new Date().toISOString(),
        action: "answer-question",
        cardId,
        question: questionText,
        answer: trimmedAnswer,
      };
      lineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      if (openQuestionText !== undefined) {
        await writeRemovedCards(boardFolder, [...removedCardIds, cardId], this.appDataFolder);
      }
    });
    return lineNumber;
  }

  /**
   * Accepts the recommended answer for every start-up question that is still unanswered, under the same serialized
   * queue as `recordAnswer` so an explicit answer submitted before or concurrently can never be overwritten.
   * Returns the last appended 1-based interaction-log line number, or undefined when every question was already answered.
   */
  async recordRecommendedStartUpAnswers(boardId: string, questions: readonly StartUpQuestion[]): Promise<number | undefined> {
    await this.boardFolder(boardId);
    let lastLineNumber: number | undefined;
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const { latestAnswers } = await scanInteractionLogFile(await resolveInteractionLogPath(boardFolder, this.appDataFolder), boardFolder);
      const candidates: { cardId: string; question: string; recommendedAnswer: string; isOpenCard: boolean }[] = [];
      if (questions.length > 0) {
        for (let index = 0; index < questions.length; index++) {
          const item = questions[index]!;
          const cardId = nameStartUpQuestionCard(index);
          const openCard = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
          candidates.push({
            cardId,
            question: item.question,
            recommendedAnswer: item.recommendedAnswer,
            isOpenCard: openCard?.record.kind === "question",
          });
        }
      } else {
        for (const cardId of context.cardIds) {
          if (!cardId.startsWith(START_UP_QUESTION_CARD_ID_PREFIX)) continue;
          const openCard = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
          if (openCard?.record.kind !== "question") continue;
          const question = openCard.record.question;
          const recommendedAnswer = openCard.record.recommendedAnswer;
          if (typeof question !== "string" || typeof recommendedAnswer !== "string") continue;
          candidates.push({ cardId, question, recommendedAnswer, isOpenCard: true });
        }
      }
      const newlyRemoved: string[] = [];
      for (const candidate of candidates) {
        if (latestAnswers.has(candidate.cardId)) continue;
        const trimmedAnswer = candidate.recommendedAnswer.trim();
        if (trimmedAnswer === "") continue;
        const interaction: AnswerQuestionInteraction = {
          time: new Date().toISOString(),
          action: "answer-question",
          cardId: candidate.cardId,
          question: candidate.question,
          answer: trimmedAnswer,
        };
        lastLineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
        if (candidate.isOpenCard) newlyRemoved.push(candidate.cardId);
      }
      if (newlyRemoved.length > 0) {
        await writeRemovedCards(boardFolder, [...new Set([...removedCardIds, ...newlyRemoved])], this.appDataFolder);
      }
    });
    return lastLineNumber;
  }

  /**
   * Writes the start-up questions as question cards (see `makeStartUpQuestionCards`), after the actions sent before it;
   * an answered one goes into the list of removed cards before its card is written. Returns the ids of the unanswered ones.
   */
  async writeStartUpQuestionCards(boardFolder: string, questions: readonly StartUpQuestion[], choice: AgentProgramChoice): Promise<string[]> {
    let unansweredCardIds: string[] = [];
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const shownCards: { id: string; record: Record<string, unknown> }[] = [];
      for (const cardId of context.cardIds) {
        const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
        if (card !== undefined) shownCards.push({ id: cardId, record: card.record });
      }
      const { latestAnswers } = await scanInteractionLogFile(await resolveInteractionLogPath(boardFolder, this.appDataFolder), boardFolder);
      const cards = makeStartUpQuestionCards(questions, shownCards, new Set(latestAnswers.keys()), choice, new Date());
      const answeredCardIds = cards.filter((card) => card.isAnswered).map((card) => card.id);
      if (answeredCardIds.length > 0) await writeRemovedCards(boardFolder, [...new Set([...removedCardIds, ...answeredCardIds])], this.appDataFolder);
      for (const card of cards) {
        await writeConfinedFile(boardFolder, [CARDS_FOLDER], card.id + CARD_FILE_EXTENSION, card.html);
        await writeConfinedFile(boardFolder, [CARDS_FOLDER], card.id + CARD_RECORD_EXTENSION, JSON.stringify(card.record, null, 2) + "\n");
      }
      unansweredCardIds = cards.filter((card) => !card.isAnswered).map((card) => card.id);
    });
    return unansweredCardIds;
  }

  /**
   * Replaces the interest profile or the findings note with the user's edit, after the actions sent before it, and
   * keeps it as a version. In new text the lines the user added or changed are marked stated; a version the user goes
   * back to is written as it was kept, with its own marks. The edit is recorded in the log of interactions.
   */
  async writeMemoryFile(boardId: string, kind: MemoryFileKind, edit: MemoryFileRequest): Promise<void> {
    await this.boardFolder(boardId);
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const previousText = await readAcceptedMemoryFile(boardFolder, kind, this.appDataFolder);
      let text: string;
      if ("goBackTo" in edit) {
        const version = (await readMemoryVersions(boardFolder, kind, this.appDataFolder)).find((candidate) => candidate.number === edit.goBackTo);
        if (version === undefined) throw new InvalidBoardRequest(`The ${MEMORY_FILE_NAMES[kind]} has no version ${edit.goBackTo}.`);
        text = version.text;
      } else {
        text = markUserEdit(kind, previousText, edit.text);
      }
      if (text === previousText) {
        if (((await readMemoryFile(boardFolder, kind)) ?? "") !== text) {
          await writeConfinedFile(boardFolder, [], MEMORY_FILES[kind], text);
        }
        return;
      }
      await writeConfinedFile(boardFolder, [], MEMORY_FILES[kind], text);
      await appendInteractionAndState(boardFolder, { time: new Date().toISOString(), action: MEMORY_EDIT_ACTIONS[kind] }, this.appDataFolder);
      const cause: MemoryVersionCause = "goBackTo" in edit ? { by: "user", goBackTo: edit.goBackTo } : { by: "user" };
      await recordMemoryVersion(boardFolder, kind, previousText, text, cause, this.appDataFolder);
      await clearRejectedRewrite(boardFolder, kind, this.appDataFolder);
    });
  }

  /** The versions of the interest profile or the findings note that the app accepted, oldest first. */
  async listMemoryVersions(boardId: string, kind: MemoryFileKind): Promise<MemoryVersion[]> {
    return readMemoryVersions(await this.boardFolder(boardId), kind, this.appDataFolder);
  }

  /**
   * After the actions sent before it, writes back the version that the app accepted last of each file of the board's
   * memory that `selectKinds` names, when the file was changed without the app accepting the change; returns the files
   * written back. `selectKinds` is asked at that moment, so that it sees the runs going then.
   */
  async restoreAcceptedMemoryFiles(
    boardFolder: string,
    selectKinds: () => MemoryFileKind[],
    options: { recordNotice?: boolean } = {},
  ): Promise<MemoryFileKind[]> {
    const restored: MemoryFileKind[] = [];
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      for (const kind of selectKinds()) {
        if (await restoreAcceptedMemoryFile(boardFolder, kind, this.appDataFolder, options)) restored.push(kind);
      }
    });
    return restored;
  }

  /** Keeps the agent program, model and effort level the user chose in the picker for the board's next runs. */
  async writeAgentProgramChoice(boardId: string, choice: AgentProgramChoice): Promise<void> {
    await this.boardFolder(boardId);
    const choiceText = JSON.stringify(copyAgentProgramChoice(choice), null, 2) + "\n";
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      await writeAppStateText(boardFolder, AGENT_PROGRAM_CHOICE_FILE, choiceText, this.appDataFolder);
    });
  }

  /**
   * Creates a user-authored custom panel inside the board's confined `cards/` folder, atomically writing
   * `<id>.html` then `<id>.json`, recording their content hashes in app-private state, and prepending `<id>`
   * to `card-order.json`. Returns the new card id.
   */
  async createUserCard(
    boardId: string,
    request: CreateUserCardRequest,
    options: { skipBoardMirror?: boolean } = {},
  ): Promise<string> {
    const prepared = prepareUserCard(request);
    await this.boardFolder(boardId);
    let createdCardId = "";
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const cardsFolder = await ensureConfinedFolder(boardFolder, [CARDS_FOLDER]);
      let cardId = "";
      for (let attempt = 0; attempt < 16; attempt++) {
        const candidate = `user-${prepared.slug}-${randomBytes(4).toString("hex")}`;
        const htmlExists = await lstat(path.join(cardsFolder, candidate + CARD_FILE_EXTENSION)).then(
          () => true,
          () => false,
        );
        const jsonExists = await lstat(path.join(cardsFolder, candidate + CARD_RECORD_EXTENSION)).then(
          () => true,
          () => false,
        );
        if (!htmlExists && !jsonExists) {
          cardId = candidate;
          break;
        }
      }
      if (cardId === "") throw new Error("Could not allocate a unique card id.");
      const jsonText = JSON.stringify(prepared.record, null, 2) + "\n";
      const htmlPath = await writeConfinedFile(boardFolder, [CARDS_FOLDER], cardId + CARD_FILE_EXTENSION, prepared.html);
      const jsonPath = path.join(cardsFolder, cardId + CARD_RECORD_EXTENSION);
      try {
        await writeConfinedFile(boardFolder, [CARDS_FOLDER], cardId + CARD_RECORD_EXTENSION, jsonText);
        const entry: UserCardHashEntry = {
          htmlSha256: sha256Text(prepared.html),
          jsonSha256: sha256Text(jsonText),
        };
        if (this.appDataFolder !== undefined) {
          const hashes = await readAppUserCardHashesForMutation(boardFolder, this.appDataFolder);
          hashes[cardId] = entry;
          await writeAppUserCardHashes(boardFolder, hashes, this.appDataFolder);
          await writeConfinedFile(boardFolder, [], USER_CARDS_FILE, JSON.stringify(Object.keys(hashes), null, 2) + "\n").catch(() => {});
        } else {
          const existingUserCards = await readUserCards(boardFolder);
          const nextUserCards = existingUserCards.includes(cardId) ? existingUserCards : [...existingUserCards, cardId];
          await writeConfinedFile(boardFolder, [], USER_CARDS_FILE, JSON.stringify(nextUserCards, null, 2) + "\n");
        }
      } catch (error) {
        await unlink(jsonPath).catch(() => {});
        await unlink(htmlPath).catch(() => {});
        throw error;
      }
      const currentOrder = (await readCardOrder(boardFolder, this.appDataFolder)) ?? [];
      const nextOrder = [cardId, ...currentOrder.filter((id) => id !== cardId)];
      await writeCardOrder(boardFolder, nextOrder, this.appDataFolder, options.skipBoardMirror ?? false);
      createdCardId = cardId;
    });
    return createdCardId;
  }

  /** Refreshes agent-readable board-folder mirrors from app-private authoritative state before a run starts. */
  async syncMirrorsBeforeRun(boardFolder: string, options: { skipCardOrderMirror?: boolean } = {}): Promise<void> {
    const appDataFolder = this.appDataFolder;
    if (appDataFolder === undefined) return;
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
      const removed = await readRemovedCards(boardFolder, appDataFolder);
      await clearPlantedNonFile(boardFolder, REMOVED_CARDS_FILE, appDataFolder);
      await writeConfinedFile(boardFolder, [], REMOVED_CARDS_FILE, JSON.stringify(removed, null, 2) + "\n").catch(() => {});

      const demoted = await readDemotedCards(boardFolder, appDataFolder);
      await clearPlantedNonFile(boardFolder, DEMOTED_CARDS_FILE, appDataFolder);
      await writeConfinedFile(boardFolder, [], DEMOTED_CARDS_FILE, JSON.stringify(demoted, null, 2) + "\n").catch(() => {});

      const hashes = await readAppUserCardHashes(boardFolder, appDataFolder);
      await clearPlantedNonFile(boardFolder, USER_CARDS_FILE, appDataFolder);
      await writeConfinedFile(boardFolder, [], USER_CARDS_FILE, JSON.stringify(Object.keys(hashes), null, 2) + "\n").catch(() => {});

      if (!options.skipCardOrderMirror) {
        const cardOrder = (await readCardOrder(boardFolder, appDataFolder)) ?? [];
        if (cardOrder.length > 0) {
          await clearPlantedNonFile(boardFolder, CARD_ORDER_FILE, appDataFolder);
          await writeConfinedFile(boardFolder, [], CARD_ORDER_FILE, JSON.stringify(cardOrder, null, 2) + "\n").catch(() => {});
        }
      }

      await replayPendingFindingsCommit(boardFolder, appDataFolder);
      // Stream-copy private findings-archive.md so archives past 16 MiB never fail mirror synchronization.
      const privateArchivePath = path.join(stateDir, FINDINGS_ARCHIVE_FILE);
      const privateArchiveStats = await lstat(privateArchivePath).catch(() => undefined);
      if (privateArchiveStats !== undefined && !privateArchiveStats.isSymbolicLink() && privateArchiveStats.isFile() && privateArchiveStats.size > 0) {
        await clearPlantedNonFile(boardFolder, FINDINGS_ARCHIVE_FILE, appDataFolder);
        await copyFileAtomicConfined(privateArchivePath, boardFolder, FINDINGS_ARCHIVE_FILE).catch(() => {});
      }

      // Stream-copy private interaction-log.jsonl so boards whose log exceeds 16 MiB are NEVER wiped to 0 bytes.
      const privateLogPath = path.join(stateDir, INTERACTION_LOG_FILE);
      const privateLogStats = await lstat(privateLogPath).catch(() => undefined);
      if (privateLogStats !== undefined && !privateLogStats.isSymbolicLink() && privateLogStats.isFile()) {
        await clearPlantedNonFile(boardFolder, INTERACTION_LOG_FILE, appDataFolder);
        await copyFileAtomicConfined(privateLogPath, boardFolder, INTERACTION_LOG_FILE).catch(() => {});
      }
    });
  }

  /**
   * Validates the agent's proposed board-folder `card-order.json` when a general run ends and persists
   * the accepted order into app-private state (preserving any user cards added concurrently).
   */
  async acceptProposedCardOrderFromRun(boardFolder: string, replayUpdates: readonly TargetedCardOrderUpdate[] = []): Promise<void> {
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const proposed = await readCardIdList(boardFolder, CARD_ORDER_FILE);
      const previousPrivate = (await readCardOrder(boardFolder, this.appDataFolder)) ?? [];
      const existingCardIds = new Set((await readCardContextWithHashes(boardFolder, this.appDataFolder)).context.cardIds);
      const dedupeAndCap = (ids: readonly string[]): string[] => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const id of ids) {
          if (!isValidCardId(id) || seen.has(id)) continue;
          if (existingCardIds.size > 0 && !existingCardIds.has(id)) continue;
          seen.add(id);
          out.push(id);
          if (out.length >= 2000) break;
        }
        return out;
      };
      let nextOrder = proposed !== undefined ? dedupeAndCap(proposed) : [...previousPrivate];
      const removedSet = new Set(await readRemovedCards(boardFolder, this.appDataFolder));
      nextOrder = nextOrder.filter((id) => !removedSet.has(id));
      for (const update of replayUpdates) {
        const validOutputs = [...new Set(update.outputCardIds.filter((id) => isValidCardId(id) && !removedSet.has(id)))];
        if (validOutputs.length === 0 && !update.targetRemoved) continue;
        nextOrder = applyCardOrderUpdate(nextOrder, { ...update, outputCardIds: validOutputs });
      }
      if (proposed !== undefined || replayUpdates.length > 0) {
        await writeCardOrder(boardFolder, nextOrder, this.appDataFolder);
      }
    });
  }

  private async initializeAuthoritativeState(boardFolder: string, stateId: string, initialInterestProfile: string): Promise<void> {
    if (this.appDataFolder === undefined) return;
    const stateDir = await registerBoardStateId(boardFolder, stateId, this.appDataFolder);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writePrivateStateFile(stateDir, REMOVED_CARDS_FILE, "[]\n", true);
    await writePrivateStateFile(stateDir, DEMOTED_CARDS_FILE, "[]\n", true);
    await writePrivateStateFile(stateDir, USER_CARDS_FILE, "{}\n", true);
    await writePrivateStateFile(stateDir, CARD_ORDER_FILE, "[]\n", true);
    await writePrivateStateFile(stateDir, TARGETED_OUTCOMES_FILE, JSON.stringify(emptyTargetedOutcomes(), null, 2) + "\n", true);
    await writePrivateStateFile(stateDir, SUGGESTION_SOURCES_FILE, "{}\n", true);
    await writePrivateStateFile(stateDir, LAST_FINISHED_RUN_FILE, "null\n", true);
    await writePrivateStateFile(
      stateDir,
      memoryVersionsFileName("interest-profile"),
      JSON.stringify([makeMemoryVersion(1, initialInterestProfile, { by: "history-start" })], null, 2) + "\n",
      false,
    );
    await writePrivateStateFile(
      stateDir,
      memoryVersionsFileName("findings"),
      JSON.stringify([makeMemoryVersion(1, "", { by: "history-start" })], null, 2) + "\n",
      false,
    );
    await writePrivateStateFile(
      stateDir,
      INTERACTION_STATE_FILE,
      JSON.stringify({ pinnedCardIds: [], thumbsUpCardIds: [], lineCount: 0, logByteOffset: 0 } satisfies InteractionDerivedState, null, 2) + "\n",
      true,
    );
    await writePrivateStateFile(stateDir, INTERACTION_LOG_FILE, "", false);
    await writePrivateStateFile(stateDir, APP_STATE_INIT_MARKER, "1\n", false);
  }

  private async readShownCardOfBoard(boardId: string, cardId: string): Promise<ShownCard> {
    const boardFolder = await this.boardFolder(boardId);
    const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
    const card = await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder, this.appDataFolder), context, userCardHashes);
    if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    return card;
  }

  /**
   * Takes the cards that the run going in the board folder asked to bring back out of the list of removed
   * cards, in order with the user's actions. A card in `broughtBackCardIds`, the cards this run has brought
   * back so far, is not taken out again, so that a card the user removes again during the run stays removed;
   * the cards taken out now are added to it. A file of cards to bring back that is not a list of card ids is left out.
   */
  bringBackCards(boardFolder: string, broughtBackCardIds: Set<string>): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const cardIds = (await readCardIdList(boardFolder, CARDS_TO_BRING_BACK_FILE)) ?? [];
      const newCardIds = cardIds.filter((cardId) => !broughtBackCardIds.has(cardId));
      if (newCardIds.length === 0) return;
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const keptCardIds = removedCardIds.filter((cardId) => !newCardIds.includes(cardId));
      if (keptCardIds.length < removedCardIds.length) await writeRemovedCards(boardFolder, keptCardIds, this.appDataFolder);
      for (const cardId of newCardIds) broughtBackCardIds.add(cardId);
    });
  }

  /**
   * Atomically updates `card-order.json` for a completed targeted run, serialized under the store's lock
   * so concurrent targeted runs never clobber each other's card order edits.
   */
  updateCardOrderForTargetedRun(
    boardFolder: string,
    update: TargetedCardOrderUpdate,
    options: { skipBoardMirror?: boolean } = {},
  ): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const removedSet = new Set(await readRemovedCards(boardFolder, this.appDataFolder));
      const validOutputs = [...new Set(update.outputCardIds.filter((id) => isValidCardId(id) && !removedSet.has(id)))];
      if (validOutputs.length === 0 && !update.targetRemoved) return;
      const existingOrder =
        (await readCardOrder(boardFolder, this.appDataFolder)) ??
        (await readCardContextWithHashes(boardFolder, this.appDataFolder)).context.cardIds;
      const nextOrder = applyCardOrderUpdate(existingOrder, { ...update, outputCardIds: validOutputs });
      await writeCardOrder(boardFolder, nextOrder, this.appDataFolder, options.skipBoardMirror ?? false);
    });
  }

  /** Atomically records the completion outcome of a targeted analysis-result run. */
  recordTargetedAnalysisOutcome(boardFolder: string, cardId: string, outcome: TargetedAnalysisOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.analyses[cardId];
      if (existing === undefined || existing.lineNumber <= outcome.lineNumber) {
        outcomes.analyses[cardId] = outcome;
      }
      addHandledTargetedLine(outcomes, outcome.lineNumber);
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Atomically records the completion outcome of a targeted remake-card run. */
  recordTargetedRemakeOutcome(boardFolder: string, cardId: string, outcome: TargetedRemakeOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.remakes[cardId];
      if (existing === undefined || existing.lineNumber <= outcome.lineNumber) {
        outcomes.remakes[cardId] = outcome;
      }
      addHandledTargetedLine(outcomes, outcome.lineNumber);
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Atomically records the completion outcome of a targeted web-search run. */
  recordTargetedWebSearchOutcome(boardFolder: string, runId: string, outcome: TargetedWebSearchOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      if (!isValidCardId(runId)) return;
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.webSearches[runId];
      if (existing === undefined || existing.lineNumber <= outcome.lineNumber) {
        outcomes.webSearches[runId] = outcome;
      }
      addHandledTargetedLine(outcomes, outcome.lineNumber);
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Atomically records the completion outcome of a targeted prompt run. */
  recordTargetedPromptOutcome(boardFolder: string, runId: string, outcome: TargetedPromptOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      if (!isValidCardId(runId)) return;
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.prompts[runId];
      if (existing === undefined || existing.lineNumber <= outcome.lineNumber) {
        outcomes.prompts[runId] = outcome;
      }
      addHandledTargetedLine(outcomes, outcome.lineNumber);
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Removes persisted paper-suggestion mappings for source files that no longer exist in `sources/`. */
  private pruneMissingSuggestionSources(boardFolder: string): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const sourcesDir = await verifyConfinedPath(boardFolder, SOURCES_FOLDER);
      if (sourcesDir === undefined) return;
      const present = new Set(
        (await readdir(sourcesDir, { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name.normalize("NFC")),
      );
      const current = await readSuggestionSources(boardFolder, this.appDataFolder);
      let changed = false;
      for (const [cardId, names] of Object.entries(current)) {
        const remaining = names.filter((name) => present.has(name.normalize("NFC")));
        if (remaining.length !== names.length) {
          changed = true;
          if (remaining.length === 0) {
            delete current[cardId];
          } else {
            current[cardId] = remaining;
          }
        }
      }
      if (changed) {
        await writeSuggestionSources(boardFolder, current, this.appDataFolder);
      }
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      let outcomesChanged = false;
      for (const [runId, outcome] of Object.entries(outcomes.sourceIngests)) {
        if (!present.has(outcome.sourceName.normalize("NFC"))) {
          delete outcomes.sourceIngests[runId];
          outcomesChanged = true;
        }
      }
      if (outcomesChanged) {
        await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
      }
    });
  }

  /** Atomically records a completed per-source ingestion worker so synthesis does not re-extract that source. */
  recordTargetedSourceIngestOutcome(
    boardFolder: string,
    runId: string,
    outcome: TargetedSourceIngestOutcome,
  ): Promise<void> {
    return this.recordInOrder(async () => {
      if (!isValidCardId(runId)) return;
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      outcomes.sourceIngests[runId] = outcome;
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Appends one sentence to `end-of-run-message.txt` under the store lock so concurrent workers never overwrite each other. */
  appendEndOfRunMessage(boardFolder: string, sentence: string): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      await appendEndOfRunMessage(boardFolder, sentence, this.appDataFolder);
    });
  }

  /** Records an action of the user after the actions sent before it. */
  private recordInOrder(record: () => Promise<void>): Promise<void> {
    const recorded = this.recording.then(record);
    // A refused action has already been reported to its caller and does not hold up the next one.
    this.recording = recorded.catch(() => {});
    return recorded;
  }

  /** Lists the names of the folders in the boards folder that hold a board file. */
  private async listBoardFolders(): Promise<string[]> {
    const folderNames: string[] = [];
    for (const entry of await readdir(this.boardsFolder, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const boardFile = await readConfinedTextFile(path.join(this.boardsFolder, entry.name), [BOARD_FILE], MAX_SMALL_METADATA_BYTES);
      if (boardFile !== undefined) folderNames.push(entry.name);
    }
    return folderNames;
  }

  private async makeBoardFolder(folderName: string): Promise<string> {
    for (let copy = 1; ; copy++) {
      const id = copy === 1 ? folderName : `${folderName} ${copy}`;
      try {
        await mkdir(path.join(this.boardsFolder, id));
        return id;
      } catch (error) {
        if (!hasErrorCode(error, "EEXIST")) throw error;
      }
    }
  }
}

async function validateSourcePaths(sourcePaths: string[]): Promise<void> {
  // The Mac's disk ignores case in file names, so "Data.csv" and "data.csv" would collide in sources/.
  const names = new Set<string>();
  for (const sourcePath of sourcePaths) {
    if (!path.isAbsolute(sourcePath) || !(await isFile(sourcePath))) {
      throw new InvalidBoardRequest(`"${sourcePath}" is not a file.`);
    }
    const name = path.basename(sourcePath);
    if (!isValidSourceFileName(name)) {
      throw new InvalidBoardRequest(`"${name}" is not a valid source file name.`);
    }
    if (names.has(name.toLowerCase())) throw new InvalidBoardRequest(`Two sources are named "${name}".`);
    names.add(name.toLowerCase());
  }
}

async function createStagingFolder(boardFolder: string, appDataFolder?: string): Promise<string> {
  if (appDataFolder !== undefined) {
    const stagingRoot = path.join(appDataFolder, APP_STAGING_FOLDER);
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    return await mkdtemp(path.join(stagingRoot, SOURCES_BEING_COPIED_PREFIX));
  }
  return await mkdtemp(path.join(boardFolder, SOURCES_BEING_COPIED_PREFIX));
}

/**
 * Copies the files into the sources folder. All of them are copied into an app-private staging folder
 * outside the board first, and only when every copy has succeeded are they placed into the verified
 * real `sources/` folder, so that `sources/` never holds a half-copied file and agents cannot swap
 * symlinks into staging to forge hard links.
 */
async function copySources(boardFolder: string, sourcePaths: string[], appDataFolder?: string): Promise<string[]> {
  const sourcesFolder = await ensureConfinedFolder(boardFolder, [SOURCES_FOLDER]);
  const copyFolder = await createStagingFolder(boardFolder, appDataFolder);
  try {
    const copyPaths = sourcePaths.map((_, index) => path.join(copyFolder, String(index)));
    for (const [index, sourcePath] of sourcePaths.entries()) {
      try {
        await copyFile(sourcePath, copyPaths[index]!);
      } catch (error) {
        if (hasErrorCode(error, "EACCES", "EPERM")) throw new InvalidBoardRequest(`"${sourcePath}" cannot be read.`);
        throw error;
      }
    }
    const isPrivateStaging = appDataFolder !== undefined;
    const savedNames: string[] = [];
    for (const [index, sourcePath] of sourcePaths.entries()) {
      savedNames.push(await putIntoSources(copyPaths[index]!, sourcesFolder, path.basename(sourcePath), isPrivateStaging));
    }
    return savedNames;
  } finally {
    await rm(copyFolder, { recursive: true, force: true });
  }
}

/**
 * Puts the copied file into the verified real sources folder under its own name, or with the first number
 * that makes the name free, as "paper 2.pdf"; neither a link nor an exclusive copy replaces an existing
 * file, so no source is overwritten. Uses kernel `dir_fd` operations (`O_DIRECTORY | O_NOFOLLOW` +
 * `F_GETPATH` / `/proc/self/fd`) so a concurrent `renamex_np(RENAME_SWAP)` on `sources/` can NEVER
 * redirect the write outside the board folder. Returns the saved file name.
 */
async function putIntoSources(copyPath: string, sourcesFolder: string, fileName: string, isPrivateStaging: boolean): Promise<string> {
  if (!isValidSourceFileName(fileName)) {
    throw new InvalidBoardRequest(`"${fileName}" is not a valid source file name.`);
  }
  const initialStats = await lstat(sourcesFolder).catch(() => undefined);
  if (initialStats === undefined || initialStats.isSymbolicLink() || !initialStats.isDirectory()) {
    throw new NotARealFolder(`"${sourcesFolder}" is not a real folder.`);
  }
  if ((await realpath(sourcesFolder)) !== sourcesFolder) {
    throw new NotARealFolder(`"${sourcesFolder}" changed while adding sources.`);
  }
  const boardFolder = path.dirname(sourcesFolder);
  const realBoard = await resolveRealDirectory(boardFolder);
  if (realBoard === undefined || path.join(realBoard, SOURCES_FOLDER) !== sourcesFolder) {
    throw new NotARealFolder(`"${sourcesFolder}" changed while adding sources.`);
  }
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    return await placeFileIntoSourcesDirFd(
      pythonBin,
      realBoard,
      copyPath,
      fileName,
      initialStats.dev,
      initialStats.ino,
      isPrivateStaging,
    );
  }
  // Fallback when no working system python3 is present on host.
  for (let copy = 1; ; copy++) {
    const targetName = makeSourceName(fileName, copy);
    const beforeStats = await lstat(sourcesFolder).catch(() => undefined);
    if (
      beforeStats === undefined ||
      beforeStats.isSymbolicLink() ||
      !beforeStats.isDirectory() ||
      beforeStats.dev !== initialStats.dev ||
      beforeStats.ino !== initialStats.ino ||
      (await resolveRealDirectory(sourcesFolder)) !== sourcesFolder
    ) {
      throw new NotARealFolder(`"${sourcesFolder}" changed while adding sources.`);
    }
    const targetPath = path.join(sourcesFolder, targetName);
    try {
      await placeFile(copyPath, targetPath, isPrivateStaging);
      const afterStats = await lstat(sourcesFolder).catch(() => undefined);
      if (
        afterStats === undefined ||
        afterStats.isSymbolicLink() ||
        !afterStats.isDirectory() ||
        afterStats.dev !== initialStats.dev ||
        afterStats.ino !== initialStats.ino ||
        (await resolveRealDirectory(sourcesFolder)) !== sourcesFolder
      ) {
        throw new NotARealFolder(`"${sourcesFolder}" changed while adding sources.`);
      }
      return targetName;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
  }
}

const PYTHON_PROBE_TIMEOUT_MS = 2_000;
let cachedTrustedSystemPython: Promise<string | undefined> | undefined;
let trustedSystemPythonOverride: Promise<string | undefined> | undefined;

/**
 * Probes candidate `python3` binaries in order and returns the first that actually executes `-c ""` with
 * exit code 0 within `timeoutMs`. On macOS, verifies `xcode-select -p` before executing `/usr/bin/python3`
 * so a clean Mac without Xcode Command Line Tools never triggers the CLT stub or install dialog.
 */
export async function probeWorkingPython(
  candidates: readonly string[],
  options: { timeoutMs?: number; skipDarwinStubCheck?: boolean } = {},
): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? PYTHON_PROBE_TIMEOUT_MS;
  let darwinCltReady: boolean | undefined;
  for (const candidate of new Set(candidates)) {
    if (!existsSync(candidate)) continue;
    if (!options.skipDarwinStubCheck && process.platform === "darwin" && candidate === "/usr/bin/python3") {
      darwinCltReady ??= await execFileAsync("/usr/bin/xcode-select", ["-p"], {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024,
      })
        .then(() => true)
        .catch(() => false);
      if (!darwinCltReady) continue;
    }
    const works = await execFileAsync(candidate, ["-c", ""], {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024,
    })
      .then(() => true)
      .catch(() => false);
    if (works) return candidate;
  }
  return undefined;
}

/** Runs `fn` with a custom `python3` candidate list for testing the stub-probe and Node.js fs fallback paths. */
export async function withTrustedSystemPythonCandidatesForTest<T>(
  candidates: readonly string[],
  fn: () => Promise<T>,
  options: { timeoutMs?: number; skipDarwinStubCheck?: boolean } = {},
): Promise<T> {
  const previous = trustedSystemPythonOverride;
  trustedSystemPythonOverride = probeWorkingPython(candidates, { skipDarwinStubCheck: true, ...options });
  try {
    return await fn();
  } finally {
    trustedSystemPythonOverride = previous;
  }
}

function defaultTrustedPythonCandidates(): string[] {
  const fixed =
    process.platform === "darwin"
      ? ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]
      : ["/usr/bin/python3", "/usr/local/bin/python3"];
  const fromPath = findSystemCommand("python3", []);
  return fromPath === undefined ? fixed : [...fixed, fromPath];
}

function findTrustedSystemPython(): Promise<string | undefined> {
  if (trustedSystemPythonOverride !== undefined) return trustedSystemPythonOverride;
  cachedTrustedSystemPython ??= probeWorkingPython(defaultTrustedPythonCandidates());
  return cachedTrustedSystemPython;
}

const DIR_FD_PLACE_SOURCE_SCRIPT = `
import errno, fcntl, os, shutil, stat, sys

real_board = sys.argv[1]
copy_path = sys.argv[2]
file_name = sys.argv[3]
expected_dev = int(sys.argv[4])
expected_ino = int(sys.argv[5])
is_private = sys.argv[6] == "1"

def fd_real_path(fd):
    if sys.platform == "darwin":
        return fcntl.fcntl(fd, 50, bytes(1024)).split(b"\\0", 1)[0].decode("utf-8", "surrogateescape")
    return os.readlink(f"/proc/self/fd/{fd}")

def make_source_name(name, copy):
    number = "" if copy == 1 else f" {copy}"
    base, ext = os.path.splitext(name)
    stem = list(base)
    extension = list(ext)
    while len(("".join(stem) + number + "".join(extension)).encode("utf-8")) > 255:
        if len(stem) > 1:
            stem.pop()
        else:
            extension.pop()
    return "".join(stem) + number + "".join(extension)

flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
board_fd = -1
sources_fd = -1
try:
    board_fd = os.open(real_board, flags)
    if fd_real_path(board_fd) != real_board:
        sys.stderr.write("CONFINEMENT_CHANGED\\n")
        sys.exit(42)
    sources_fd = os.open("sources", flags, dir_fd=board_fd)
    st = os.fstat(sources_fd)
    expected_path = os.path.join(real_board, "sources")
    if not stat.S_ISDIR(st.st_mode) or st.st_dev != expected_dev or st.st_ino != expected_ino or fd_real_path(sources_fd) != expected_path:
        sys.stderr.write("CONFINEMENT_CHANGED\\n")
        sys.exit(42)
    copy = 1
    while True:
        target = make_source_name(file_name, copy)
        if is_private:
            try:
                os.link(copy_path, target, dst_dir_fd=sources_fd)
                sys.stdout.write(target)
                sys.exit(0)
            except OSError as exc:
                if exc.errno == errno.EEXIST:
                    copy += 1
                    continue
                if exc.errno not in (errno.EXDEV, errno.EPERM, errno.EACCES, errno.EOPNOTSUPP, errno.ENOTSUP, errno.EMLINK):
                    raise
        try:
            dst_fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=sources_fd)
        except OSError as exc:
            if exc.errno == errno.EEXIST:
                copy += 1
                continue
            raise
        try:
            with os.fdopen(dst_fd, "wb") as out_f, open(copy_path, "rb") as in_f:
                shutil.copyfileobj(in_f, out_f, 65536)
        except BaseException:
            try:
                os.unlink(target, dir_fd=sources_fd)
            except OSError:
                pass
            raise
        sys.stdout.write(target)
        sys.exit(0)
except OSError as exc:
    if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.ENOENT):
        sys.stderr.write("CONFINEMENT_CHANGED\\n")
        sys.exit(42)
    raise
finally:
    if sources_fd >= 0:
        os.close(sources_fd)
    if board_fd >= 0:
        os.close(board_fd)
`;

async function placeFileIntoSourcesDirFd(
  pythonBin: string,
  realBoard: string,
  copyPath: string,
  fileName: string,
  expectedDev: number,
  expectedIno: number,
  isPrivateStaging: boolean,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      pythonBin,
      [
        "-c",
        DIR_FD_PLACE_SOURCE_SCRIPT,
        realBoard,
        copyPath,
        fileName,
        String(expectedDev),
        String(expectedIno),
        isPrivateStaging && process.env.DEEP_DIVE_DISABLE_SOURCE_HARDLINK !== "1" ? "1" : "0",
      ],
      { maxBuffer: 64 * 1024 },
    );
    return stdout;
  } catch (error) {
    const err = error as { code?: unknown; stderr?: unknown };
    if (err.code === 42 || String(err.stderr ?? "").includes("CONFINEMENT_CHANGED")) {
      throw new NotARealFolder(`"${path.join(realBoard, SOURCES_FOLDER)}" changed while adding sources.`);
    }
    throw error;
  }
}

/**
 * Places a staged file at `newPath` without ever overwriting an existing file or following a symlink.
 * Uses `link()` only when `filePath` lives in an app-private staging folder; otherwise (or across volumes
 * / filesystems without hard links) copies bytes through an exclusive `O_CREAT | O_EXCL | O_NOFOLLOW` handle.
 */
async function placeFile(filePath: string, newPath: string, isPrivateStaging: boolean): Promise<void> {
  if (isPrivateStaging && process.env.DEEP_DIVE_DISABLE_SOURCE_HARDLINK !== "1") {
    try {
      await link(filePath, newPath);
      return;
    } catch (error) {
      if (!hasErrorCode(error, "EXDEV", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EACCES", "EMLINK")) throw error;
    }
  }
  let srcHandle: Awaited<ReturnType<typeof open>> | undefined;
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  let created = false;
  try {
    srcHandle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const srcStats = await srcHandle.stat();
    if (!srcStats.isFile()) throw new NotARealFolder(`"${filePath}" is not a regular file.`);
    dstHandle = await open(newPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    created = true;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      await dstHandle.write(buffer, 0, bytesRead);
    }
  } catch (error) {
    await dstHandle?.close().catch(() => {});
    dstHandle = undefined;
    if (created) await unlink(newPath).catch(() => {});
    throw error;
  } finally {
    await srcHandle?.close().catch(() => {});
    await dstHandle?.close().catch(() => {});
  }
}

/**
 * Makes the name of the given copy of a source, as "paper 2.pdf" for the second. A name that does not fit
 * the Mac's 255 bytes with its number is shortened before the number, keeping its first character, and
 * then at the end of its extension.
 */
function makeSourceName(fileName: string, copy: number): string {
  const { name, ext } = path.parse(fileName);
  const number = copy === 1 ? "" : ` ${copy}`;
  const stem = Array.from(name);
  const extension = Array.from(ext);
  while (Buffer.byteLength(stem.join("") + number + extension.join("")) > MAX_FILE_NAME_BYTES) {
    if (stem.length > 1) stem.pop();
    else extension.pop();
  }
  return stem.join("") + number + extension.join("");
}

/**
 * Returns the cards that are shown: the pinned cards, most recently pinned first, then the regular
 * cards in the card order (with shown cards missing from the card order following by id), then any
 * sent-to-end cards last in their demoted order. Without a list of the cards before the last run,
 * no card is New.
 */
async function readShownCards(
  boardFolder: string,
  analysisStates: ReadonlyMap<string, LiveAnalysisState> = new Map(),
  activeTargetedRemakeCardIds: ReadonlySet<string> = new Set(),
  activeTargetedAnalysisCardIds: ReadonlySet<string> = new Set(),
  appDataFolder?: string,
  migratedCardIds: ReadonlySet<string> = new Set(),
): Promise<{ cards: CardView[]; titles: Map<string, string>; hasStaleSuggestionSources: boolean; promptHistory: PromptHistoryItem[] }> {
  if (appDataFolder !== undefined) {
    await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  }
  const { context, userCardHashes, hasVerifiedSourcesDir } = await readCardContextWithHashes(boardFolder, appDataFolder);
  const cardIds = context.cardIds;
  const order = (await readCardOrder(boardFolder, appDataFolder)) ?? [];
  const cardsBeforeLastRun = await readCardIdList(boardFolder, CARDS_BEFORE_LAST_RUN_FILE);
  const derived = await readInteractionDerivedState(boardFolder, appDataFolder);
  const pinnedCardIds = derived.pinnedCardIds;
  const thumbsUpCardIds = new Set(derived.thumbsUpCardIds);
  const removedCardIds = await readRemovedCards(boardFolder, appDataFolder);
  const demotedCardIds = await readDemotedCards(boardFolder, appDataFolder);
  const cardIdSet = new Set(cardIds);
  const pinnedSet = new Set(pinnedCardIds);
  const activeDemotedIds = demotedCardIds.filter((cardId) => cardIdSet.has(cardId) && !pinnedSet.has(cardId));
  const demotedSet = new Set(activeDemotedIds);
  const normalIds = [...order, ...cardIds].filter((cardId) => cardIdSet.has(cardId) && !pinnedSet.has(cardId) && !demotedSet.has(cardId));
  const orderedIds = new Set([...pinnedCardIds.filter((cardId) => cardIdSet.has(cardId)), ...normalIds, ...activeDemotedIds]);

  const checkedEntries: { cardId: string; card: ShownCard }[] = [];
  for (const cardId of orderedIds) {
    if (migratedCardIds.has(cardId)) continue;
    const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
    if (card !== undefined) checkedEntries.push({ cardId, card });
  }
  const waitingQuestionCardIds = findWaitingQuestionCardIds(checkedEntries, cardsBeforeLastRun);
  const shownEntries = checkedEntries.filter(({ cardId }) => !waitingQuestionCardIds.has(cardId));
  const shownCardIds = new Set(shownEntries.map((entry) => entry.cardId));
  const logPath = await resolveInteractionLogPath(boardFolder, appDataFolder);
  const scanned = await scanInteractionLogFile(logPath, boardFolder, shownCardIds);
  const targetedOutcomes =
    scanned.latestFinishedByCard.size > 0 || scanned.recentPrompts.length > 0
      ? await readTargetedOutcomes(boardFolder, appDataFolder)
      : undefined;
  const answeredQuestions = await readAnsweredQuestions(boardFolder, scanned.latestAnswers);
  const durableStates = await readDurableAnalysisStatesFromScan(
    boardFolder,
    scanned,
    activeTargetedAnalysisCardIds,
    targetedOutcomes,
    appDataFolder,
  );
  const suggestionSources = await readSuggestionSources(boardFolder, appDataFolder);
  const hasStaleSuggestionSources =
    hasVerifiedSourcesDir &&
    Object.values(suggestionSources).some((names) => names.some((name) => !context.sourceNames.has(name.normalize("NFC"))));
  const promptHistory = buildPromptHistory(scanned.recentPrompts, answeredQuestions, targetedOutcomes, shownCardIds);
  const remakingCardIds = activeTargetedRemakeCardIds;

  const cards: CardView[] = [];
  const titles = new Map<string, string>();
  let demotedOrder = 0;
  for (const { cardId, card } of shownEntries) {
    if (card.title !== undefined) titles.set(cardId, card.title);
    const recordedSources = suggestionSources[cardId];
    const existingAddedSources =
      recordedSources === undefined
        ? undefined
        : recordedSources
            .map((name) => context.sourceNames.get(name.normalize("NFC")))
            .filter((name): name is string => name !== undefined);
    const suggestion = readSuggestionInfo(
      card.record,
      analysisStates.get(cardId),
      durableStates.get(cardId),
      existingAddedSources !== undefined && existingAddedSources.length > 0 ? existingAddedSources : undefined,
    );
    const isDemoted = demotedSet.has(cardId);
    cards.push({
      id: cardId,
      width: card.width,
      version: card.version,
      pinned: pinnedSet.has(cardId),
      thumbsUp: thumbsUpCardIds.has(cardId),
      isNew: cardsBeforeLastRun !== undefined && !cardsBeforeLastRun.includes(cardId),
      ...(isDemoted ? { isDemoted: true, demotedOrder: demotedOrder++ } : {}),
      ...(remakingCardIds.has(cardId) ? { isRemaking: true } : {}),
      ...(suggestion === undefined ? {} : { suggestion }),
      ...(card.record.kind === "question" ? { question: readQuestionCardInfo(card.record)! } : {}),
    });
  }
  return { cards, titles, hasStaleSuggestionSources, promptHistory };
}

/**
 * The question cards beyond the first MAX_OPEN_QUESTION_CARDS, which wait, not shown, until the user answers or declines
 * an open one. The question cards shown when the last run started come first, then the start-up questions, which the
 * user saw as the board was made, in their order, so a new one never hides one the user saw.
 */
function findWaitingQuestionCardIds(
  entries: readonly { cardId: string; card: ShownCard }[],
  cardsBeforeLastRun: readonly string[] | undefined,
): Set<string> {
  const questionCardIds = entries.filter(({ card }) => card.record.kind === "question").map(({ cardId }) => cardId);
  const shownCardIds = questionCardIds.filter((cardId) => cardsBeforeLastRun?.includes(cardId));
  const startUpCardIds = questionCardIds.filter((cardId) => !shownCardIds.includes(cardId) && cardId.startsWith(START_UP_QUESTION_CARD_ID_PREFIX)).sort();
  const seenCardIds = [...shownCardIds, ...startUpCardIds];
  const rankedCardIds = [...seenCardIds, ...questionCardIds.filter((cardId) => !seenCardIds.includes(cardId))];
  return new Set(rankedCardIds.slice(MAX_OPEN_QUESTION_CARDS));
}

/** The question and options of a question card's record; undefined when the record is not a question card's or lacks them. */
function readQuestionCardInfo(record: Record<string, unknown>): QuestionCardInfo | undefined {
  const { kind, question, options, recommendedAnswer } = readCardRecordFields(record);
  return kind === "question" && question !== undefined && options !== undefined && recommendedAnswer !== undefined
    ? { text: question, options, recommendedAnswer }
    : undefined;
}

/** A question card the user answered, as the last answer to it in the log gives it, with its options from its card record. */
interface AnsweredQuestionRecord extends ScannedAnswerRecord {
  cardId: string;
  question: QuestionCardInfo | undefined;
}

/** Reads the options of the answered question cards from their card records, which stay in the cards folder. */
async function readAnsweredQuestions(boardFolder: string, latestAnswers: ReadonlyMap<string, ScannedAnswerRecord>): Promise<AnsweredQuestionRecord[]> {
  const newestAnswers = [...latestAnswers].sort(([, a], [, b]) => b.lineNumber - a.lineNumber).slice(0, MAX_PROMPT_HISTORY_ITEMS);
  return Promise.all(
    newestAnswers.map(async ([cardId, answer]) => {
      const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
      const record = recordText === undefined ? undefined : parseJson(recordText);
      return { ...answer, cardId, question: isJsonObject(record) ? readQuestionCardInfo(record) : undefined };
    }),
  );
}

export function buildActiveProcesses(
  run: RunReport | null,
  targetedRuns: readonly TargetedRunReport[],
  cards: readonly CardView[],
  titles: ReadonlyMap<string, string>,
): ActiveProcessReport[] {
  const processes: ActiveProcessReport[] = [];
  if (run !== null) {
    processes.push({
      id: "board-run",
      kind: "run",
      source: "board-run",
      title: cards.length === 0 ? "Initializing board" : "Board update",
      status: run.isNextRunWaiting ? `${run.progress} (next run waiting)` : run.progress,
      startedAt: run.startedAt,
    });
  }
  for (const targeted of targetedRuns) {
    const title = (targeted.targetCardId !== undefined ? titles.get(targeted.targetCardId) : undefined) ?? targeted.label;
    processes.push({
      id: `targeted:${targeted.id}`,
      kind: "run",
      source: "targeted-run",
      runId: targeted.id,
      ...(targeted.targetCardId === undefined ? {} : { cardId: targeted.targetCardId }),
      title,
      status: targeted.isWaiting ? "Waiting" : targeted.progress,
      ...(targeted.isWaiting
        ? { isWaiting: true }
        : targeted.startedAt !== undefined
          ? { startedAt: targeted.startedAt }
          : {}),
    });
  }
  for (const card of cards) {
    if (card.suggestion?.kind !== "analysis") continue;
    const analysis = card.suggestion.analysis;
    if (analysis.status !== "running" && analysis.status !== "waiting") continue;
    processes.push({
      id: `analysis:${card.id}`,
      kind: "analysis",
      source: "analysis",
      cardId: card.id,
      title: titles.get(card.id) ?? card.id,
      status: analysis.status === "running" ? "Running" : "Waiting",
      ...(analysis.status === "running" ? { startedAt: analysis.startedAt } : { isWaiting: true }),
    });
  }
  return processes;
}

function readSuggestionInfo(
  record: Record<string, unknown>,
  liveState?: LiveAnalysisState,
  durableState?: DurableAnalysisState,
  addedSources?: string[],
): SuggestionCardInfo | undefined {
  const fields = readCardRecordFields(record);
  if (fields.kind !== "suggestion") return undefined;
  if (fields.link !== undefined) {
    return {
      kind: "paper",
      link: fields.link,
      ...(addedSources !== undefined && addedSources.length > 0 ? { addedSources } : {}),
    };
  }
  return { kind: "analysis", analysis: resolveAnalysisState(liveState, durableState) };
}

function resolveAnalysisState(liveState?: LiveAnalysisState, durableState?: DurableAnalysisState): AnalysisState {
  if (durableState?.status === "waiting-for-result-card") return { status: "waiting-for-result-card" };
  if (liveState !== undefined && liveState.status !== "dismissed") return liveState;
  if (durableState?.status === "conversion-failed") {
    if (liveState?.status === "dismissed" && liveState.afterLogLine === durableState.lineNumber) return { status: "not-started" };
    return { status: "failed", reason: durableState.reason };
  }
  return { status: "not-started" };
}

/** Lists the card files and the sources of the board, once per board read, verifying both folders are real confined directories. */
async function readCardContextWithHashes(
  boardFolder: string,
  appDataFolder?: string,
): Promise<{ context: CardContext; userCardHashes: UserCardHashMap | undefined; hasVerifiedSourcesDir: boolean }> {
  const cardsDir = await verifyConfinedPath(boardFolder, CARDS_FOLDER);
  const cardIds =
    cardsDir === undefined
      ? []
      : (await readdir(cardsDir, { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isFile() && entry.name.endsWith(CARD_FILE_EXTENSION))
          .map((entry) => entry.name.slice(0, -CARD_FILE_EXTENSION.length))
          .sort();
  const sourcesDir = await verifyConfinedPath(boardFolder, SOURCES_FOLDER);
  const sourcesFolder = sourcesDir ?? path.join(boardFolder, SOURCES_FOLDER);
  // Mac programs write some names with separate accents; an agent program may write them composed.
  const sourceNames = new Map(
    sourcesDir === undefined
      ? []
      : (await readdir(sourcesDir, { withFileTypes: true }).catch(() => []))
          .filter((entry) => entry.isFile())
          .map((entry) => [entry.name.normalize("NFC"), entry.name]),
  );
  const userCardHashes = appDataFolder !== undefined ? await readAppUserCardHashes(boardFolder, appDataFolder) : undefined;
  const userCardIds = new Set(
    userCardHashes !== undefined ? Object.keys(userCardHashes) : await readUserCards(boardFolder),
  );
  return { context: { sourcesFolder, sourceNames, cardIds, userCardIds }, userCardHashes, hasVerifiedSourcesDir: sourcesDir !== undefined };
}

/**
 * The one place that decides whether a card is shown: it needs a card file that ends with </html>, a
 * card record that is a JSON object, and a width of 1, 2, 3 or 4 columns, it must pass the card checker,
 * and it must not be in the list of removed cards. The card file is read again only when its stamp (size,
 * change times and inode) changed, and why a card is not shown is logged only when that changes.
 * Returns undefined for a card that is not shown.
 */
async function readShownCard(
  boardFolder: string,
  cardId: string,
  removedCardIds: string[],
  context: CardContext,
  userCardHashes?: UserCardHashMap,
): Promise<ShownCard | undefined> {
  // Exact match against context.cardIds prevents case-insensitive APFS lookups (e.g. "SLOW-A" matching "slow-a").
  if (!CARD_ID_PATTERN.test(cardId) || !context.cardIds.includes(cardId) || removedCardIds.includes(cardId)) return undefined;
  const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
  if (recordText === undefined) return undefined;
  const expectedHashes = userCardHashes?.[cardId];
  const candidateUserCard =
    userCardHashes !== undefined
      ? expectedHashes !== undefined && sha256Text(recordText) === expectedHashes.jsonSha256
      : context.userCardIds.has(cardId);
  const check = await readCardFileCheck(boardFolder, cardId, candidateUserCard);
  if (check === undefined || !check.isComplete) return undefined;
  const verifiedUserCard =
    userCardHashes !== undefined
      ? candidateUserCard && expectedHashes !== undefined && check.htmlSha256 === expectedHashes.htmlSha256
      : candidateUserCard;
  const finalCheck =
    verifiedUserCard === candidateUserCard ? check : await readCardFileCheck(boardFolder, cardId, false);
  if (finalCheck === undefined || !finalCheck.isComplete) return undefined;
  const record = parseJson(recordText);
  if (!isJsonObject(record)) return undefined;

  const effectiveContext =
    verifiedUserCard === context.userCardIds.has(cardId)
      ? context
      : {
          ...context,
          userCardIds: new Set([...context.userCardIds].filter((id) => id !== cardId)),
        };

  const widthText = finalCheck.htmlCheck.widthText;
  const width = widthText === undefined ? 1 : CARD_WIDTHS.find((width) => String(width) === widthText.trim());
  const problem =
    width === undefined
      ? `it asks for width "${widthText}", not 1, 2, 3 or 4`
      : await findCardProblem(effectiveContext, finalCheck.htmlCheck, record, cardId);
  if (problem !== undefined && problem !== finalCheck.lastProblem) {
    console.warn(`The card "${cardId}" in "${boardFolder}" is not shown: ${problem}.`);
  }
  finalCheck.lastProblem = problem;
  return problem === undefined
    ? {
        width: width!,
        version: finalCheck.version!,
        htmlSha256: finalCheck.htmlSha256,
        ...(finalCheck.htmlCheck.title === undefined ? {} : { title: finalCheck.htmlCheck.title }),
        record,
      }
    : undefined;
}

/** Returns what is known about the card file, reading it safely without following symlinks only when it changed since the last read; undefined when missing or invalid. */
async function readCardFileCheck(boardFolder: string, cardId: string, checkUserCard: boolean): Promise<CardFileCheck | undefined> {
  const verifiedPath = await verifyConfinedPath(boardFolder, `${CARDS_FOLDER}/${cardId}${CARD_FILE_EXTENSION}`, [CARDS_FOLDER]);
  if (verifiedPath === undefined) return undefined;
  const fileStamp = await readFileStamp(verifiedPath);
  if (fileStamp === undefined) return undefined;
  const stamp = `${fileStamp} ${checkUserCard ? "user" : "agent"}`;
  const known = cardFileChecks.get(verifiedPath);
  if (known?.stamp === stamp) return known;
  const html = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
  if (html === undefined) return undefined;
  const isComplete = CARD_FILE_END_PATTERN.test(html);
  const hashDigest = createHash("sha256").update(html);
  const hashBuffer = hashDigest.digest();
  let htmlCheck: CardHtmlCheck = { leadPicture: undefined, widthText: undefined, figureStyleProblem: undefined };
  if (isComplete) {
    try {
      htmlCheck = inspectCardHtml(html, { checkUserCard });
    } catch (error) {
      htmlCheck = describeUninspectedHtml(error);
    }
  }
  const check: CardFileCheck = {
    stamp,
    version: isComplete ? hashBuffer.toString("base64url") : undefined,
    htmlSha256: hashBuffer.toString("hex"),
    isComplete,
    htmlCheck,
    lastProblem: known?.lastProblem,
  };
  cardFileChecks.set(verifiedPath, check);
  return check;
}

/**
 * Returns the stamps of the card order, the interest profile, the findings note, the file of cards to bring back,
 * every file in the cards folder and every file in the jobs folder, as one text.
 */
async function readRunFilesState(boardFolder: string): Promise<string> {
  const cardsFolder = await verifyConfinedPath(boardFolder, CARDS_FOLDER);
  const cardFileNames = cardsFolder === undefined ? [] : (await readdir(cardsFolder).catch(() => [])).sort();
  const jobsFolder = await verifyConfinedPath(boardFolder, JOBS_WORK_FOLDER);
  const specFileNames = jobsFolder === undefined ? [] : (await readdir(jobsFolder).catch(() => [])).sort();
  const filePaths = [
    path.join(boardFolder, CARD_ORDER_FILE),
    path.join(boardFolder, INTEREST_PROFILE_FILE),
    path.join(boardFolder, FINDINGS_FILE),
    path.join(boardFolder, CARDS_TO_BRING_BACK_FILE),
    ...(cardsFolder === undefined ? [] : cardFileNames.map((name) => path.join(cardsFolder, name))),
    ...(jobsFolder === undefined ? [] : specFileNames.map((name) => path.join(jobsFolder, name))),
  ];
  const stamps = await Promise.all(filePaths.map(async (filePath) => `${filePath} ${(await readFileStamp(filePath)) ?? "missing"}`));
  return stamps.join("\n");
}

/**
 * Returns the size, change times and inode of a regular non-symlink file, which change when the file is
 * written or replaced; undefined when missing, symlinked, or not a regular file.
 */
export async function readFileStamp(filePath: string): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    return `${info.size} ${info.mtimeMs} ${info.ctimeMs} ${info.ino}`;
  } catch (error) {
    if (isMissingFileError(error) || hasErrorCode(error, "ENOTDIR", "ELOOP")) return undefined;
    throw error;
  }
}

/** Reads a file that holds a JSON list of card ids; one that is missing, or is not such a list, counts as missing. */
async function readCardIdList(boardFolder: string, fileName: string): Promise<string[] | undefined> {
  const listText = await readConfinedTextFile(boardFolder, [fileName], MAX_CARD_RECORD_BYTES);
  if (listText === undefined) return undefined;
  const cardIds = parseJson(listText);
  if (!isCardIdList(cardIds)) {
    console.warn(`The ${fileName} in "${boardFolder}" is not a JSON list of card ids; it counts as missing.`);
    return undefined;
  }
  return cardIds;
}

/**
 * Reads the list of removed cards from app-private state (falling back to the board folder on first open).
 * A missing, symlinked, or malformed file recovers gracefully to empty instead of bricking the board.
 */
async function readRemovedCards(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  const removedText = await readAppStateText(boardFolder, REMOVED_CARDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  if (removedText === undefined) return [];
  const removed = parseJson(removedText);
  if (!isCardIdList(removed)) {
    console.warn(`The ${REMOVED_CARDS_FILE} in "${boardFolder}" is not a JSON list of card ids; ignoring malformed data.`);
    return [];
  }
  return removed;
}

async function writeRemovedCards(boardFolder: string, cardIds: string[], appDataFolder?: string): Promise<void> {
  await writeAppStateText(boardFolder, REMOVED_CARDS_FILE, JSON.stringify(cardIds, null, 2) + "\n", appDataFolder);
}

/**
 * Reads the ordered list of demoted (sent-to-end) cards without ever following symlinks.
 * A missing, non-regular, symlinked, or malformed file counts as empty.
 */
async function readDemotedCards(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  const text = await readAppStateText(boardFolder, DEMOTED_CARDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  if (text === undefined) return [];
  const parsed = parseJson(text);
  if (!isCardIdList(parsed)) {
    console.warn(`The ${DEMOTED_CARDS_FILE} in "${boardFolder}" is not a JSON list of card ids; it counts as empty.`);
    return [];
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const cardId of parsed) {
    if (!isValidCardId(cardId) || seen.has(cardId)) continue;
    seen.add(cardId);
    unique.push(cardId);
  }
  return unique;
}

async function writeDemotedCards(boardFolder: string, cardIds: string[], appDataFolder?: string): Promise<void> {
  await writeAppStateText(boardFolder, DEMOTED_CARDS_FILE, JSON.stringify(cardIds, null, 2) + "\n", appDataFolder);
}

function emptyTargetedOutcomes(): TargetedOutcomes {
  return { analyses: {}, remakes: {}, webSearches: {}, prompts: {}, sourceIngests: {}, handledLines: [] };
}

function addHandledTargetedLine(outcomes: TargetedOutcomes, lineNumber: number): void {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return;
  if (!outcomes.handledLines.includes(lineNumber)) {
    outcomes.handledLines.push(lineNumber);
    outcomes.handledLines.sort((a, b) => a - b);
  }
}

function applyCardOrderUpdate(existingOrder: readonly string[], update: TargetedCardOrderUpdate): string[] {
  const validOutputs = [...new Set(update.outputCardIds.filter(isValidCardId))];
  const outputSet = new Set(validOutputs);
  const targetId = update.targetCardId;
  if (targetId !== undefined && existingOrder.includes(targetId)) {
    const nextOrder: string[] = [];
    for (const id of existingOrder) {
      if (id === targetId) {
        if (!update.targetRemoved && !outputSet.has(targetId)) nextOrder.push(targetId);
        for (const outId of validOutputs) {
          if (!nextOrder.includes(outId)) nextOrder.push(outId);
        }
      } else if (!outputSet.has(id)) {
        nextOrder.push(id);
      }
    }
    return nextOrder;
  }
  const missingOutputs = validOutputs.filter((id) => !existingOrder.includes(id));
  const rest = existingOrder.filter((id) => !(update.targetRemoved && id === targetId));
  return [...missingOutputs, ...rest];
}

/**
 * Reads app-owned durable outcomes of completed targeted runs without following symlinks.
 * Missing, symlinked, or malformed files fail closed to empty maps.
 */
export async function readTargetedOutcomes(boardFolder: string, appDataFolder?: string): Promise<TargetedOutcomes> {
  const empty = emptyTargetedOutcomes();
  const text = await readAppStateText(boardFolder, TARGETED_OUTCOMES_FILE, MAX_METADATA_BYTES, appDataFolder);
  if (text === undefined) return empty;
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return empty;
  const analyses: Record<string, TargetedAnalysisOutcome> = {};
  const handledSet = new Set<number>();
  if (isJsonObject(parsed.analyses)) {
    for (const [cardId, raw] of Object.entries(parsed.analyses)) {
      if (!isValidCardId(cardId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (typeof raw.succeeded !== "boolean") continue;
      const reason = typeof raw.reason === "string" && raw.reason.trim() !== "" ? raw.reason.trim() : undefined;
      analyses[cardId] = { lineNumber: raw.lineNumber, succeeded: raw.succeeded, ...(reason === undefined ? {} : { reason }) };
      handledSet.add(raw.lineNumber);
    }
  }
  const remakes: Record<string, TargetedRemakeOutcome> = {};
  if (isJsonObject(parsed.remakes)) {
    for (const [cardId, raw] of Object.entries(parsed.remakes)) {
      if (!isValidCardId(cardId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      remakes[cardId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
      handledSet.add(raw.lineNumber);
    }
  }
  const webSearches: Record<string, TargetedWebSearchOutcome> = {};
  if (isJsonObject(parsed.webSearches)) {
    for (const [runId, raw] of Object.entries(parsed.webSearches)) {
      if (!isValidCardId(runId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      webSearches[runId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
      handledSet.add(raw.lineNumber);
    }
  }
  const prompts: Record<string, TargetedPromptOutcome> = {};
  if (isJsonObject(parsed.prompts)) {
    for (const [runId, raw] of Object.entries(parsed.prompts)) {
      if (!isValidCardId(runId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      prompts[runId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
      handledSet.add(raw.lineNumber);
    }
  }
  const sourceIngests: Record<string, TargetedSourceIngestOutcome> = {};
  if (isJsonObject(parsed.sourceIngests)) {
    for (const [runId, raw] of Object.entries(parsed.sourceIngests)) {
      if (!isValidCardId(runId) || !isJsonObject(raw)) continue;
      if (typeof raw.sourceName !== "string" || raw.sourceName.trim() === "") continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      sourceIngests[runId] = { sourceName: raw.sourceName, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
    }
  }
  if (Array.isArray(parsed.handledLines)) {
    for (const line of parsed.handledLines) {
      if (typeof line === "number" && Number.isInteger(line) && line >= 1) handledSet.add(line);
    }
  }
  return { analyses, remakes, webSearches, prompts, sourceIngests, handledLines: [...handledSet].sort((a, b) => a - b) };
}

async function writeTargetedOutcomes(boardFolder: string, outcomes: TargetedOutcomes, appDataFolder?: string): Promise<void> {
  await writeAppStateText(boardFolder, TARGETED_OUTCOMES_FILE, JSON.stringify(outcomes, null, 2) + "\n", appDataFolder);
}

async function readCardOrder(boardFolder: string, appDataFolder?: string): Promise<string[] | undefined> {
  if (appDataFolder !== undefined) {
    const text = await readAppStateText(boardFolder, CARD_ORDER_FILE, MAX_CARD_RECORD_BYTES, appDataFolder);
    if (text === undefined) return undefined;
    const parsed = parseJson(text);
    if (!isCardIdList(parsed)) return undefined;
    return parsed.filter(isValidCardId);
  }
  return readCardIdList(boardFolder, CARD_ORDER_FILE);
}

async function writeCardOrder(
  boardFolder: string,
  cardIds: string[],
  appDataFolder?: string,
  skipBoardMirror = false,
): Promise<void> {
  const content = JSON.stringify(cardIds, null, 2) + "\n";
  if (appDataFolder !== undefined) {
    if (skipBoardMirror) {
      await writeAppStatePrivateOnly(boardFolder, CARD_ORDER_FILE, content, appDataFolder, true);
      return;
    }
    await writeAppStateText(boardFolder, CARD_ORDER_FILE, content, appDataFolder);
    return;
  }
  if (!skipBoardMirror) {
    await writeConfinedFile(boardFolder, [], CARD_ORDER_FILE, content);
  }
}

/**
 * Reads the server-owned list of user-added card ids without ever following symlinks.
 * When `appDataFolder` is provided, only cards recorded in app-private state are returned so agents
 * cannot forge `"Added by you"` panels by rewriting `<board>/user-cards.json`.
 */
async function readUserCards(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  if (appDataFolder !== undefined) {
    await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    return Object.keys(await readAppUserCardHashes(boardFolder, appDataFolder));
  }
  const text = await readConfinedTextFile(boardFolder, [USER_CARDS_FILE], MAX_METADATA_BYTES);
  if (text === undefined) return [];
  const parsed = parseJson(text);
  if (!isCardIdList(parsed)) {
    console.warn(`The ${USER_CARDS_FILE} in "${boardFolder}" is not a JSON list of card ids; ignoring it.`);
    return [];
  }
  return parsed.filter(isValidCardId);
}

const boardStateMigrationLocks = new Map<string, Promise<void>>();

async function readFolderStateIndex(appDataFolder: string): Promise<Record<string, string>> {
  const indexRoot = path.join(appDataFolder, APP_STATE_FOLDER);
  const text = await readConfinedTextFile(indexRoot, [APP_STATE_INDEX_FILE], MAX_METADATA_BYTES);
  if (text === undefined) return {};
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && STATE_ID_PATTERN.test(v)) result[k] = v;
  }
  return result;
}

async function writeFolderStateIndex(appDataFolder: string, index: Record<string, string>): Promise<void> {
  const indexRoot = path.join(appDataFolder, APP_STATE_FOLDER);
  await mkdir(indexRoot, { recursive: true, mode: 0o700 });
  await writeConfinedFile(indexRoot, [], APP_STATE_INDEX_FILE, JSON.stringify(index, null, 2) + "\n", 0o600);
}

async function boardFolderInodeKey(realBoard: string): Promise<string | undefined> {
  const stats = await lstat(realBoard).catch(() => undefined);
  if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
  return `inode:${stats.dev}:${stats.ino}`;
}

async function registerBoardStateId(boardFolder: string, stateId: string, appDataFolder: string): Promise<string> {
  const realBoard = await requireRealDirectory(boardFolder);
  const index = await readFolderStateIndex(appDataFolder);
  index[realBoard] = stateId;
  const inodeKey = await boardFolderInodeKey(realBoard);
  if (inodeKey !== undefined) index[inodeKey] = stateId;
  await writeFolderStateIndex(appDataFolder, index);
  return path.join(appDataFolder, APP_STATE_FOLDER, stateId);
}

const MEMORY_STAGING_FOLDER = "memory-staging";

/**
 * Ensures an app-private per-board staging directory outside `boardFolder` where ONLY authorized memory-writer
 * runs receive OS sandbox write access for their run-specific candidate files.
 */
export async function ensureMemoryStagingFolder(
  boardFolder: string,
  appDataFolder?: string,
  fallbackDataFolder?: string,
): Promise<string> {
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    const stateId = path.basename(stateDir);
    const stagingRoot = path.join(appDataFolder, MEMORY_STAGING_FOLDER);
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    const stagingDir = path.join(stagingRoot, stateId);
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    return realpath(stagingDir);
  }
  const realBoard = await requireRealDirectory(boardFolder);
  const stagingRoot = path.join(fallbackDataFolder ?? tmpdir(), MEMORY_STAGING_FOLDER);
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const boardKey = createHash("sha256").update(realBoard).digest("hex").slice(0, 32);
  const stagingDir = path.join(stagingRoot, boardKey);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  return realpath(stagingDir);
}

/** Removes a deleted board's entries from `folder-index.json` and deletes its confined `<appDataFolder>/board-state/<stateId>` folder. */
async function removeAppBoardState(
  appDataFolder: string,
  realBoard: string,
  inodeKey: string | undefined,
  stateDir: string | undefined,
): Promise<void> {
  const stateRoot = path.join(appDataFolder, APP_STATE_FOLDER);
  const index = await readFolderStateIndex(appDataFolder);
  const stateIdsToRemove = new Set<string>();

  if (stateDir !== undefined) {
    const candidateId = path.basename(stateDir);
    if (STATE_ID_PATTERN.test(candidateId)) stateIdsToRemove.add(candidateId);
  }
  const byPath = index[realBoard];
  if (byPath !== undefined && STATE_ID_PATTERN.test(byPath)) stateIdsToRemove.add(byPath);
  if (inodeKey !== undefined) {
    const byInode = index[inodeKey];
    if (byInode !== undefined && STATE_ID_PATTERN.test(byInode)) stateIdsToRemove.add(byInode);
  }

  let indexChanged = false;
  if (realBoard in index) {
    delete index[realBoard];
    indexChanged = true;
  }
  if (inodeKey !== undefined && inodeKey in index) {
    delete index[inodeKey];
    indexChanged = true;
  }
  const sharedStateIds = new Set<string>();
  for (const [key, value] of Object.entries(index)) {
    if (!stateIdsToRemove.has(value)) continue;
    if (key.startsWith("inode:")) {
      delete index[key];
      indexChanged = true;
      continue;
    }
    const stillExists = await lstat(key).then((s) => !s.isSymbolicLink() && s.isDirectory(), () => false);
    if (stillExists) {
      sharedStateIds.add(value);
    } else {
      delete index[key];
      indexChanged = true;
    }
  }
  if (indexChanged) {
    await writeFolderStateIndex(appDataFolder, index);
  }

  const realStateRoot = await realpath(stateRoot).catch(() => undefined);
  const realStagingRoot = await realpath(path.join(appDataFolder, MEMORY_STAGING_FOLDER)).catch(() => undefined);
  for (const stateId of stateIdsToRemove) {
    if (sharedStateIds.has(stateId) || !STATE_ID_PATTERN.test(stateId)) continue;
    if (realStateRoot !== undefined) {
      const verified = await verifyConfinedPath(realStateRoot, stateId);
      if (verified !== undefined && path.dirname(verified) === realStateRoot && path.basename(verified) === stateId) {
        await removeConfinedTree(realStateRoot, [stateId], appDataFolder);
      }
    }
    if (realStagingRoot !== undefined) {
      const verifiedStaging = await verifyConfinedPath(realStagingRoot, stateId);
      if (verifiedStaging !== undefined && path.dirname(verifiedStaging) === realStagingRoot && path.basename(verifiedStaging) === stateId) {
        await removeConfinedTree(realStagingRoot, [stateId], appDataFolder);
      }
    }
  }
}

async function appBoardStateFolder(boardFolder: string, appDataFolder: string): Promise<string> {
  const realBoard = await requireRealDirectory(boardFolder);
  const index = await readFolderStateIndex(appDataFolder);
  const indexedId = index[realBoard];
  if (indexedId !== undefined) {
    const inodeKey = await boardFolderInodeKey(realBoard);
    if (inodeKey !== undefined && index[inodeKey] !== indexedId) {
      index[inodeKey] = indexedId;
      await writeFolderStateIndex(appDataFolder, index).catch(() => {});
    }
    return path.join(appDataFolder, APP_STATE_FOLDER, indexedId);
  }
  // Recover existing private state by folder (dev, ino) even if an agent stripped stateId from board.json before rename.
  const inodeKey = await boardFolderInodeKey(realBoard);
  if (inodeKey !== undefined) {
    const byInodeId = index[inodeKey];
    if (byInodeId !== undefined) {
      const candidateDir = path.join(appDataFolder, APP_STATE_FOLDER, byInodeId);
      const exists = await lstat(candidateDir).then((s) => !s.isSymbolicLink() && s.isDirectory(), () => false);
      if (exists) {
        index[realBoard] = byInodeId;
        await writeFolderStateIndex(appDataFolder, index).catch(() => {});
        return candidateDir;
      }
    }
  }
  // Support manual folder rename/copy: adopt board.json's stateId ONLY if its private state directory already exists
  // and is not owned by a different still-existing board folder.
  const board = await readBoardFile(boardFolder);
  if (board?.stateId !== undefined && STATE_ID_PATTERN.test(board.stateId)) {
    const candidateDir = path.join(appDataFolder, APP_STATE_FOLDER, board.stateId);
    const exists = await lstat(candidateDir).then((s) => !s.isSymbolicLink() && s.isDirectory(), () => false);
    if (exists) {
      let ownedElsewhere = false;
      for (const [otherPath, otherId] of Object.entries(index)) {
        if (otherPath.startsWith("inode:")) continue;
        if (otherId === board.stateId && otherPath !== realBoard) {
          const otherExists = await lstat(otherPath).then((s) => !s.isSymbolicLink() && s.isDirectory(), () => false);
          if (otherExists) {
            ownedElsewhere = true;
            break;
          }
        }
      }
      if (!ownedElsewhere) {
        index[realBoard] = board.stateId;
        if (inodeKey !== undefined) index[inodeKey] = board.stateId;
        await writeFolderStateIndex(appDataFolder, index).catch(() => {});
        return candidateDir;
      }
    }
  }
  // Fall back to legacy v0.1.1 realpath-hashed directory key if present or for one-time migration.
  const legacyKey = createHash("sha256").update(realBoard).digest("hex").slice(0, 32);
  return path.join(appDataFolder, APP_STATE_FOLDER, legacyKey);
}

async function isAppStateInitialized(stateDir: string): Promise<boolean> {
  const info = await lstat(path.join(stateDir, APP_STATE_INIT_MARKER)).catch(() => undefined);
  return info !== undefined && !info.isSymbolicLink() && info.isFile();
}

/**
 * Ensures app-private authoritative state exists for `boardFolder`, performing a one-time migration
 * for pre-0.1.1 (`168f12b`) or uninitialized boards (hashing existing safe user-added panels and copying
 * board state files into app-private storage). Once `.initialized` is written, board-folder copies are
 * never trusted again.
 */
async function ensureAppBoardStateInitialized(boardFolder: string, appDataFolder: string): Promise<string> {
  const stateDir = await appBoardStateFolder(boardFolder, appDataFolder);
  if (await isAppStateInitialized(stateDir)) return stateDir;
  const lockKey = `${appDataFolder}::${stateDir}`;
  const existing = boardStateMigrationLocks.get(lockKey);
  if (existing !== undefined) {
    await existing;
    return stateDir;
  }
  const migration = (async () => {
    if (await isAppStateInitialized(stateDir)) return;
    if (!(await isExistingBoardFolder(boardFolder))) {
      throw new BoardNotFound(`No board folder at "${boardFolder}".`);
    }
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const ensureFile = async (fileName: string, fallbackContent: string, withBackup: boolean) => {
      const priv = await readConfinedTextFile(stateDir, [fileName], MAX_INTERACTION_LOG_BYTES);
      if (priv !== undefined) return priv;
      const legacy = await readConfinedTextFile(boardFolder, [fileName], MAX_INTERACTION_LOG_BYTES);
      const content = legacy ?? fallbackContent;
      await writePrivateStateFile(stateDir, fileName, content, withBackup);
      return content;
    };

    await ensureFile(REMOVED_CARDS_FILE, "[]\n", true);
    await ensureFile(DEMOTED_CARDS_FILE, "[]\n", true);
    await ensureFile(CARD_ORDER_FILE, "[]\n", true);
    await ensureFile(TARGETED_OUTCOMES_FILE, JSON.stringify(emptyTargetedOutcomes(), null, 2) + "\n", true);
    await ensureFile(LAST_FINISHED_RUN_FILE, "null\n", true);
    const legacyChoice = await readConfinedTextFile(boardFolder, [AGENT_PROGRAM_CHOICE_FILE], MAX_SMALL_METADATA_BYTES);
    if (legacyChoice !== undefined) {
      const privChoice = await readConfinedTextFile(stateDir, [AGENT_PROGRAM_CHOICE_FILE], MAX_SMALL_METADATA_BYTES);
      if (privChoice === undefined) {
        await writePrivateStateFile(stateDir, AGENT_PROGRAM_CHOICE_FILE, legacyChoice, true);
      }
    }
    // Migrate legacy interaction-log.jsonl by streaming so >16 MiB logs are NEVER truncated or wiped to 0 bytes.
    const privateLogPath = path.join(stateDir, INTERACTION_LOG_FILE);
    const privateLogExists = await lstat(privateLogPath).then((s) => !s.isSymbolicLink() && s.isFile(), () => false);
    if (!privateLogExists) {
      const legacyLogPath = await verifyConfinedPath(boardFolder, INTERACTION_LOG_FILE);
      const legacyLogStats = legacyLogPath === undefined ? undefined : await lstat(legacyLogPath).catch(() => undefined);
      if (legacyLogPath !== undefined && legacyLogStats !== undefined && !legacyLogStats.isSymbolicLink() && legacyLogStats.isFile()) {
        await copyFileAtomicConfined(legacyLogPath, stateDir, INTERACTION_LOG_FILE, 0o600);
      } else {
        await writePrivateStateFile(stateDir, INTERACTION_LOG_FILE, "", false);
      }
    }

    // Migrate legacy v0.1.0 user-cards.json (array of card ids) into hashed app-private user-cards.json.
    const existingPrivateUserCards = await readConfinedTextFile(stateDir, [USER_CARDS_FILE], MAX_METADATA_BYTES);
    if (existingPrivateUserCards === undefined) {
      const hashes: UserCardHashMap = {};
      const legacyUserCardsText = await readConfinedTextFile(boardFolder, [USER_CARDS_FILE], MAX_METADATA_BYTES);
      if (legacyUserCardsText !== undefined) {
        const parsedIds = parseJson(legacyUserCardsText);
        if (isCardIdList(parsedIds)) {
          for (const cardId of parsedIds) {
            if (!isValidCardId(cardId)) continue;
            const html = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
            const jsonText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
            if (html === undefined || jsonText === undefined || !CARD_FILE_END_PATTERN.test(html)) continue;
            const parsedRecord = parseJson(jsonText);
            if (!isJsonObject(parsedRecord) || parsedRecord.kind !== "user") continue;
            let safe = false;
            try {
              const check = inspectCardHtml(html, { checkUserCard: true });
              safe = check.figureStyleProblem === undefined && check.userCardProblem === undefined;
            } catch {
              safe = false;
            }
            if (!safe) continue;
            hashes[cardId] = { htmlSha256: sha256Text(html), jsonSha256: sha256Text(jsonText) };
          }
        }
      }
      await writePrivateStateFile(stateDir, USER_CARDS_FILE, JSON.stringify(hashes, null, 2) + "\n", true);
    }

    // Seed durable interaction-derived state via streaming line scan so pins, thumbs-up, and line counts survive >16 MiB logs.
    const existingDerived = await readConfinedTextFile(stateDir, [INTERACTION_STATE_FILE], MAX_METADATA_BYTES);
    if (existingDerived === undefined) {
      const scanned = await scanInteractionLogFile(privateLogPath, boardFolder);
      const derived: InteractionDerivedState = {
        pinnedCardIds: scanned.pinnedCardIds,
        thumbsUpCardIds: [...scanned.thumbsUpCardIds],
        lineCount: scanned.lineCount,
        logByteOffset: scanned.logByteOffset,
      };
      await writePrivateStateFile(stateDir, INTERACTION_STATE_FILE, JSON.stringify(derived, null, 2) + "\n", true);
    }

    // Seed authoritative accepted-memory snapshots from existing board files once on board initialization.
    for (const kind of MEMORY_FILE_KINDS) {
      const versionFile = memoryVersionsFileName(kind);
      const existingVersions = await readConfinedTextFile(stateDir, [versionFile], MAX_MEMORY_VERSIONS_BYTES);
      if (existingVersions === undefined) {
        const initialText = (await readMemoryFile(boardFolder, kind)) ?? "";
        await writePrivateStateFile(
          stateDir,
          versionFile,
          JSON.stringify([makeMemoryVersion(1, initialText, { by: "history-start" })], null, 2) + "\n",
          false,
        );
      }
    }

    // Register folder path + (dev, ino) AND stamp stateId into board.json so renaming the board later never re-migrates.
    const stateId = path.basename(stateDir);
    if (STATE_ID_PATTERN.test(stateId)) {
      await registerBoardStateId(boardFolder, stateId, appDataFolder).catch(() => {});
      const boardFile = await readBoardFile(boardFolder);
      if (boardFile !== undefined && boardFile.stateId !== stateId) {
        await writeConfinedFile(
          boardFolder,
          [],
          BOARD_FILE,
          JSON.stringify({ name: boardFile.name, createdAt: boardFile.createdAt, stateId }, null, 2) + "\n",
        ).catch(() => {});
      }
    }

    await writePrivateStateFile(stateDir, APP_STATE_INIT_MARKER, "1\n", false);
  })();
  boardStateMigrationLocks.set(lockKey, migration);
  try {
    await migration;
  } finally {
    if (boardStateMigrationLocks.get(lockKey) === migration) boardStateMigrationLocks.delete(lockKey);
  }
  return stateDir;
}

async function writePrivateStateFile(stateDir: string, fileName: string, content: string, withBackup: boolean): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeConfinedFile(stateDir, [], fileName, content, 0o600);
  if (withBackup) {
    await writeConfinedFile(stateDir, [], `${fileName}.bak`, content, 0o600).catch(() => {});
  }
}

export async function readAppStateText(
  boardFolder: string,
  fileName: string,
  maxBytes: number,
  appDataFolder?: string,
): Promise<string | undefined> {
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    const privateText = await readConfinedTextFile(stateDir, [fileName], maxBytes);
    if (privateText !== undefined) return privateText;
    // Never fall back to untrusted board-folder files once app-private state is initialized.
    return undefined;
  }
  return await readConfinedTextFile(boardFolder, [fileName], maxBytes);
}

export async function writeAppStatePrivateOnly(
  boardFolder: string,
  fileName: string,
  content: string,
  appDataFolder: string,
  withBackup = true,
): Promise<void> {
  const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  await writePrivateStateFile(stateDir, fileName, content, withBackup);
}

async function writeAppStateText(
  boardFolder: string,
  fileName: string,
  content: string,
  appDataFolder?: string,
): Promise<void> {
  if (appDataFolder !== undefined) {
    await writeAppStatePrivateOnly(boardFolder, fileName, content, appDataFolder, fileName.endsWith(".json"));
    // Keep the board-folder mirror up to date for agents; ignore tampering errors on the mirror so app state never breaks.
    await clearPlantedNonFile(boardFolder, fileName, appDataFolder).catch(() => {});
    await writeConfinedFile(boardFolder, [], fileName, content).catch((error: unknown) => {
      console.warn(`Updating board mirror ${fileName} in "${boardFolder}" failed:`, error);
    });
    return;
  }
  await clearPlantedNonFile(boardFolder, fileName, appDataFolder).catch(() => {});
  await writeConfinedFile(boardFolder, [], fileName, content);
}

function parseUserCardHashMap(text: string): UserCardHashMap | undefined {
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return undefined;
  const result: UserCardHashMap = {};
  for (const [cardId, raw] of Object.entries(parsed)) {
    if (
      !isValidCardId(cardId) ||
      !isJsonObject(raw) ||
      typeof raw.htmlSha256 !== "string" ||
      typeof raw.jsonSha256 !== "string"
    ) {
      continue;
    }
    result[cardId] = { htmlSha256: raw.htmlSha256, jsonSha256: raw.jsonSha256 };
  }
  return result;
}

async function preserveCorruptPrivateFile(stateDir: string, fileName: string, damagedContent: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const corruptName = `${fileName}.corrupt-${stamp}-${randomBytes(3).toString("hex")}`;
  await writeConfinedFile(stateDir, [], corruptName, damagedContent, 0o600).catch(() => {});
}

async function readAppUserCardHashes(boardFolder: string, appDataFolder: string): Promise<UserCardHashMap> {
  const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  const text = await readConfinedTextFile(stateDir, [USER_CARDS_FILE], MAX_METADATA_BYTES);
  const parsed = text === undefined ? undefined : parseUserCardHashMap(text);
  if (parsed !== undefined) return parsed;
  // Primary registry is missing or malformed: try recovering from the known-good .bak copy.
  const backupText = await readConfinedTextFile(stateDir, [`${USER_CARDS_FILE}.bak`], MAX_METADATA_BYTES);
  if (backupText !== undefined) {
    const recovered = parseUserCardHashMap(backupText);
    if (recovered !== undefined) {
      console.warn(`Recovered ${text === undefined ? "missing" : "malformed"} private ${USER_CARDS_FILE} in "${stateDir}" from backup.`);
      if (text !== undefined) await preserveCorruptPrivateFile(stateDir, USER_CARDS_FILE, text);
      await writePrivateStateFile(stateDir, USER_CARDS_FILE, JSON.stringify(recovered, null, 2) + "\n", true).catch(() => {});
      return recovered;
    }
  }
  if (text !== undefined) {
    console.warn(`Private ${USER_CARDS_FILE} in "${stateDir}" is malformed and has no valid backup; existing user panels are hidden until recovered.`);
  }
  return {};
}

async function readAppUserCardHashesForMutation(boardFolder: string, appDataFolder: string): Promise<UserCardHashMap> {
  const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  const text = await readConfinedTextFile(stateDir, [USER_CARDS_FILE], MAX_METADATA_BYTES);
  const parsed = text === undefined ? undefined : parseUserCardHashMap(text);
  if (parsed !== undefined) return parsed;
  const backupText = await readConfinedTextFile(stateDir, [`${USER_CARDS_FILE}.bak`], MAX_METADATA_BYTES);
  if (backupText !== undefined) {
    const recovered = parseUserCardHashMap(backupText);
    if (recovered !== undefined) {
      if (text !== undefined) await preserveCorruptPrivateFile(stateDir, USER_CARDS_FILE, text);
      await writePrivateStateFile(stateDir, USER_CARDS_FILE, JSON.stringify(recovered, null, 2) + "\n", true);
      return recovered;
    }
  }
  if (text === undefined) return {};
  await preserveCorruptPrivateFile(stateDir, USER_CARDS_FILE, text);
  throw new Error(
    `The app-private user-panel registry (${path.join(stateDir, USER_CARDS_FILE)}) is damaged; preserved a copy and refused to overwrite it.`,
  );
}

async function writeAppUserCardHashes(
  boardFolder: string,
  hashes: UserCardHashMap,
  appDataFolder: string,
): Promise<void> {
  await writeAppStatePrivateOnly(boardFolder, USER_CARDS_FILE, JSON.stringify(hashes, null, 2) + "\n", appDataFolder, true);
}

function isValidSourceFileName(name: string): boolean {
  return (
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !name.startsWith(".") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    name === path.basename(name)
  );
}

function parseSuggestionSourcesMap(text: string): SuggestionSourcesMap | undefined {
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return undefined;
  const result: SuggestionSourcesMap = {};
  for (const [cardId, raw] of Object.entries(parsed)) {
    if (!isValidCardId(cardId) || !Array.isArray(raw)) continue;
    const unique: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && isValidSourceFileName(item) && !unique.includes(item)) {
        unique.push(item);
      }
    }
    if (unique.length > 0) result[cardId] = unique;
  }
  return result;
}

async function readSuggestionSources(boardFolder: string, appDataFolder?: string): Promise<SuggestionSourcesMap> {
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    const text = await readConfinedTextFile(stateDir, [SUGGESTION_SOURCES_FILE], MAX_METADATA_BYTES);
    const parsed = text === undefined ? undefined : parseSuggestionSourcesMap(text);
    if (parsed !== undefined) return parsed;
    const backupText = await readConfinedTextFile(stateDir, [`${SUGGESTION_SOURCES_FILE}.bak`], MAX_METADATA_BYTES);
    const recovered = backupText === undefined ? undefined : parseSuggestionSourcesMap(backupText);
    if (recovered !== undefined) return recovered;
    return {};
  }
  const text = await readConfinedTextFile(boardFolder, [SUGGESTION_SOURCES_FILE], MAX_METADATA_BYTES);
  return (text === undefined ? undefined : parseSuggestionSourcesMap(text)) ?? {};
}

async function writeSuggestionSources(
  boardFolder: string,
  map: SuggestionSourcesMap,
  appDataFolder?: string,
): Promise<void> {
  const content = JSON.stringify(map, null, 2) + "\n";
  if (appDataFolder !== undefined) {
    await writeAppStatePrivateOnly(boardFolder, SUGGESTION_SOURCES_FILE, content, appDataFolder, true);
    return;
  }
  await writeConfinedFile(boardFolder, [], SUGGESTION_SOURCES_FILE, content);
}

function parseInteractionDerivedState(text: string): InteractionDerivedState | undefined {
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return undefined;
  if (!Array.isArray(parsed.pinnedCardIds) || !parsed.pinnedCardIds.every((id) => typeof id === "string")) return undefined;
  if (!Array.isArray(parsed.thumbsUpCardIds) || !parsed.thumbsUpCardIds.every((id) => typeof id === "string")) return undefined;
  if (typeof parsed.lineCount !== "number" || !Number.isInteger(parsed.lineCount) || parsed.lineCount < 0) return undefined;
  if (
    parsed.logByteOffset !== undefined &&
    (typeof parsed.logByteOffset !== "number" || !Number.isInteger(parsed.logByteOffset) || parsed.logByteOffset < 0)
  ) {
    return undefined;
  }
  return {
    pinnedCardIds: parsed.pinnedCardIds,
    thumbsUpCardIds: parsed.thumbsUpCardIds,
    lineCount: parsed.lineCount,
    ...(parsed.logByteOffset === undefined ? {} : { logByteOffset: parsed.logByteOffset }),
  };
}

/**
 * Replays any lines appended to `privateLogPath` past `checkpoint.logByteOffset` (e.g. after a crash between
 * appending the interaction and writing the derived checkpoint), or performs a full streaming rebuild when the
 * checkpoint has no offset or the log shrank.
 */
async function reconcileInteractionDerivedState(
  privateLogPath: string,
  boardFolder: string,
  checkpoint: InteractionDerivedState | undefined,
): Promise<{ state: InteractionDerivedState; changed: boolean }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(privateLogPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new NotARealFolder(`"${privateLogPath}" is not a single-link regular file.`);
    }
    if (checkpoint !== undefined && checkpoint.logByteOffset !== undefined) {
      if (stats.size === checkpoint.logByteOffset) {
        return { state: checkpoint, changed: false };
      }
      if (stats.size > checkpoint.logByteOffset) {
        let current: InteractionDerivedState = {
          pinnedCardIds: [...checkpoint.pinnedCardIds],
          thumbsUpCardIds: [...checkpoint.thumbsUpCardIds],
          lineCount: checkpoint.lineCount,
          logByteOffset: checkpoint.logByteOffset,
        };
        const stream = createReadStream("", { fd: handle.fd, start: checkpoint.logByteOffset, autoClose: false, encoding: "utf8" });
        const rl = createInterface({ input: stream, crlfDelay: Infinity });
        for await (const rawLine of rl) {
          if (rawLine === "") continue;
          const interaction = parseJson(rawLine);
          if (isJsonObject(interaction) && typeof interaction.action === "string") {
            current = applyRawInteractionToDerivedState(current, interaction);
          } else {
            current = { ...current, lineCount: current.lineCount + 1 };
          }
        }
        return { state: { ...current, logByteOffset: stats.size }, changed: true };
      }
    }
  } catch (error) {
    if (isMissingFileError(error)) {
      if (checkpoint !== undefined && checkpoint.logByteOffset === 0 && checkpoint.lineCount === 0) {
        return { state: checkpoint, changed: false };
      }
      const empty: InteractionDerivedState = { pinnedCardIds: [], thumbsUpCardIds: [], lineCount: 0, logByteOffset: 0 };
      return { state: empty, changed: true };
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
  const scanned = await scanInteractionLogFile(privateLogPath, boardFolder);
  return {
    state: {
      pinnedCardIds: scanned.pinnedCardIds,
      thumbsUpCardIds: [...scanned.thumbsUpCardIds],
      lineCount: scanned.lineCount,
      logByteOffset: scanned.logByteOffset,
    },
    changed: true,
  };
}

function applyRawInteractionToDerivedState(
  current: InteractionDerivedState,
  interaction: Record<string, unknown>,
): InteractionDerivedState {
  let pinnedCardIds = [...current.pinnedCardIds];
  const thumbsUpSet = new Set(current.thumbsUpCardIds);
  const action = interaction.action;
  const cardId = interaction.cardId;
  if (typeof cardId === "string" && isValidCardId(cardId)) {
    if (action === "pin") pinnedCardIds = [cardId, ...pinnedCardIds.filter((id) => id !== cardId)];
    if (action === "unpin" || action === "thumbs-down" || action === "send-to-end") {
      pinnedCardIds = pinnedCardIds.filter((id) => id !== cardId);
    }
    if (action === "thumbs-up") thumbsUpSet.add(cardId);
    if (action === "withdraw-thumbs-up" || action === "thumbs-down") thumbsUpSet.delete(cardId);
  }
  return {
    pinnedCardIds,
    thumbsUpCardIds: [...thumbsUpSet],
    lineCount: current.lineCount + 1,
  };
}

async function readInteractionDerivedState(boardFolder: string, appDataFolder?: string): Promise<InteractionDerivedState> {
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    const privateLogPath = path.join(stateDir, INTERACTION_LOG_FILE);
    const text = await readConfinedTextFile(stateDir, [INTERACTION_STATE_FILE], MAX_METADATA_BYTES);
    let checkpoint = text === undefined ? undefined : parseInteractionDerivedState(text);
    if (checkpoint === undefined) {
      const backupText = await readConfinedTextFile(stateDir, [`${INTERACTION_STATE_FILE}.bak`], MAX_METADATA_BYTES);
      checkpoint = backupText === undefined ? undefined : parseInteractionDerivedState(backupText);
    }
    const { state, changed } = await reconcileInteractionDerivedState(privateLogPath, boardFolder, checkpoint);
    if (changed) {
      await writePrivateStateFile(stateDir, INTERACTION_STATE_FILE, JSON.stringify(state, null, 2) + "\n", true);
    }
    return state;
  }
  const scanned = await scanInteractionLogFile(await verifyConfinedPath(boardFolder, INTERACTION_LOG_FILE), boardFolder);
  return {
    pinnedCardIds: scanned.pinnedCardIds,
    thumbsUpCardIds: [...scanned.thumbsUpCardIds],
    lineCount: scanned.lineCount,
    logByteOffset: scanned.logByteOffset,
  };
}

function applyInteractionToDerivedState(
  current: InteractionDerivedState,
  interaction:
    | CardInteraction
    | SendToEndInteraction
    | RemakeCardInteraction
    | WebSearchInteraction
    | PromptInteraction
    | AnswerQuestionInteraction
    | AnalysisFinishedInteraction
    | SpecInteraction
    | MemoryEditInteraction,
): InteractionDerivedState {
  let pinnedCardIds = [...current.pinnedCardIds];
  const thumbsUpSet = new Set(current.thumbsUpCardIds);
  const action = interaction.action;
  const cardId = "cardId" in interaction ? interaction.cardId : undefined;
  if (typeof cardId === "string") {
    if (action === "pin") pinnedCardIds = [cardId, ...pinnedCardIds.filter((id) => id !== cardId)];
    if (action === "unpin" || action === "thumbs-down" || action === "send-to-end") {
      pinnedCardIds = pinnedCardIds.filter((id) => id !== cardId);
    }
    if (action === "thumbs-up") thumbsUpSet.add(cardId);
    if (action === "withdraw-thumbs-up" || action === "thumbs-down") thumbsUpSet.delete(cardId);
  }
  return {
    pinnedCardIds,
    thumbsUpCardIds: [...thumbsUpSet],
    lineCount: current.lineCount + 1,
  };
}

async function needsLeadingNewline(rootFolder: string, fileName: string): Promise<boolean> {
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return false;
  const targetPath = path.join(realRoot, fileName);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1 || stats.size === 0) return false;
    const buf = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(buf, 0, 1, stats.size - 1);
    return bytesRead === 1 && buf[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function appendInteractionAndState(
  boardFolder: string,
  interaction:
    | CardInteraction
    | SendToEndInteraction
    | RemakeCardInteraction
    | WebSearchInteraction
    | PromptInteraction
    | AnswerQuestionInteraction
    | AnalysisFinishedInteraction
    | SpecInteraction
    | MemoryEditInteraction,
  appDataFolder?: string,
): Promise<number> {
  const derived = await readInteractionDerivedState(boardFolder, appDataFolder);
  const line = JSON.stringify(interaction) + "\n";
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    const endOffset = await appendConfinedLine(stateDir, INTERACTION_LOG_FILE, line, 0o600, { ensureLeadingNewline: true });
    const nextDerived: InteractionDerivedState = {
      ...applyInteractionToDerivedState(derived, interaction),
      logByteOffset: endOffset,
    };
    await writePrivateStateFile(stateDir, INTERACTION_STATE_FILE, JSON.stringify(nextDerived, null, 2) + "\n", true);
    // Mirror safely into the board folder for agents without ever following symlinks or hardlinks.
    await appendConfinedLine(boardFolder, INTERACTION_LOG_FILE, line, 0o644, { ensureLeadingNewline: true }).catch(() => {});
    return nextDerived.lineCount;
  }
  await appendConfinedLine(boardFolder, INTERACTION_LOG_FILE, line, 0o644, { ensureLeadingNewline: true });
  return derived.lineCount + 1;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Resolves `dirPath` only if `dirPath` itself is a real non-symlinked directory (not a symlink or file),
 * verifying `lstat`, parent-joined realpath, and `(dev, ino)` consistency while allowing ancestor symlinks
 * such as macOS `/var` -> `/private/var`.
 */
async function resolveRealDirectory(dirPath: string): Promise<string | undefined> {
  const normalized = path.resolve(dirPath);
  const stats = await lstat(normalized).catch(() => undefined);
  if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
  const realDir = await realpath(normalized).catch(() => undefined);
  if (realDir === undefined) return undefined;
  const parent = path.dirname(normalized);
  const base = path.basename(normalized);
  if (base !== "") {
    const realParent = await realpath(parent).catch(() => undefined);
    if (realParent === undefined || path.join(realParent, base) !== realDir) return undefined;
  }
  const realStats = await lstat(realDir).catch(() => undefined);
  if (
    realStats === undefined ||
    realStats.isSymbolicLink() ||
    !realStats.isDirectory() ||
    realStats.dev !== stats.dev ||
    realStats.ino !== stats.ino
  ) {
    return undefined;
  }
  return realDir;
}

async function requireRealDirectory(dirPath: string): Promise<string> {
  const realDir = await resolveRealDirectory(dirPath);
  if (realDir === undefined) {
    throw new NotARealFolder(`"${dirPath}" is not a real folder, so it is not used.`);
  }
  return realDir;
}

async function isExistingBoardFolder(boardFolder: string): Promise<boolean> {
  const realBoard = await resolveRealDirectory(boardFolder);
  if (realBoard === undefined) return false;
  return (await readConfinedTextFile(realBoard, [BOARD_FILE], MAX_SMALL_METADATA_BYTES)) !== undefined;
}

export type { ConfinedDirectoryEntry, ConfinedReadResult };

/**
 * Reads a confined regular file inside `rootFolder` anchored to a root directory descriptor (opening each
 * ancestor directory relative to its verified parent with O_DIRECTORY | O_NOFOLLOW) so a concurrent ancestor
 * swap can never redirect the read outside `rootFolder`. Falls back to Node.js fs only when no system python3 exists.
 */
export async function readConfinedFileResult(
  rootFolder: string,
  segments: readonly string[],
  maxBytes: number,
): Promise<ConfinedReadResult> {
  if (segments.length === 0 || !segments.every(isSafePathSegment)) return { status: "confinement" };
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return { status: "confinement" };
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "read_file",
      root: realRoot,
      segments,
      maxBytes,
    });
    if (res.status === "ok" && typeof res.dataBase64 === "string") {
      return { status: "ok", data: Buffer.from(res.dataBase64, "base64") };
    }
    if (res.status === "missing" || res.status === "not_regular" || res.status === "hardlink" || res.status === "too_large" || res.status === "confinement") {
      return { status: res.status };
    }
    throw new Error(res.message ?? `Confined read failed for "${segments.join("/")}".`);
  }
  let current = realRoot;
  for (let index = 0; index < segments.length - 1; index++) {
    const next = path.join(current, segments[index]!);
    const stats = await lstat(next).catch(() => undefined);
    if (stats === undefined) return { status: "missing" };
    if (stats.isSymbolicLink() || !stats.isDirectory()) return { status: "not_regular" };
    const resolved = await realpath(next).catch(() => undefined);
    if (resolved !== next) return { status: "confinement" };
    current = resolved;
  }
  const targetPath = path.join(current, segments.at(-1)!);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile()) return { status: "not_regular" };
    if (stats.nlink !== 1) return { status: "hardlink" };
    if (stats.size > maxBytes) return { status: "too_large" };
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, stats.size + 1));
    for (;;) {
      const buffer = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return { status: "too_large" };
      chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    return { status: "ok", data: Buffer.concat(chunks, totalBytes) };
  } catch (error) {
    if (isMissingFileError(error)) return { status: "missing" };
    if (hasErrorCode(error, "ELOOP", "EISDIR", "ENOTDIR", "ENXIO", "EAGAIN", "EACCES", "EPERM")) {
      return { status: "not_regular" };
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Safely reads a confined regular file inside `rootFolder` without following symlinks, blocking on FIFOs,
 * crashing on directories, or loading unbounded files into memory. Returns undefined on missing, symlinked,
 * non-regular, or oversized files.
 */
export async function readConfinedTextFile(
  rootFolder: string,
  segments: readonly string[],
  maxBytes: number,
): Promise<string | undefined> {
  const result = await readConfinedFileResult(rootFolder, segments, maxBytes);
  return result.status === "ok" ? result.data.toString("utf8") : undefined;
}

/**
 * Writes the file whole under the app's own temporary name and then renames it into place, so that no read
 * and no interrupted write meets half a file, and the temporary name never meets a temporary file of the
 * agent program. A link that an agent program left at the file's name or at the temporary name is removed
 * or replaced, never followed.
 */
export async function writeFileWhole(filePath: string, text: string, mode = 0o644): Promise<void> {
  const temporaryPath = filePath + APP_TEMPORARY_EXTENSION;
  await rm(temporaryPath, { force: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ERR_FS_EISDIR") throw new Error(`"${temporaryPath}" is a folder in the place of a file the app writes, so "${filePath}" is not written.`);
    throw error;
  });
  await writeFile(temporaryPath, text, { flag: "wx", mode });
  await rename(temporaryPath, filePath);
}

export class NotARealFolder extends Error {}

/**
 * Makes the folder `name` in `parentFolder` unless it exists, and returns its path. Throws NotARealFolder
 * when something else than a folder, such as a link that an agent program left, has that name.
 */
export async function makeRealFolder(parentFolder: string, name: string): Promise<string> {
  const folder = path.join(parentFolder, name);
  await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(folder)).isDirectory()) throw new NotARealFolder(`"${folder}" is not a folder but a link or a file, so it is not used.`);
  return folder;
}

/**
 * Ensures each directory segment in `segments` exists as a real directory (never a symlink) strictly inside
 * `realpath(rootFolder)`, anchored to a root directory descriptor so ancestor swaps cannot redirect creation.
 */
export async function ensureConfinedFolder(rootFolder: string, segments: readonly string[]): Promise<string> {
  if (!segments.every(isSafePathSegment)) {
    throw new NotARealFolder(`"${segments.find((segment) => !isSafePathSegment(segment))}" is not a valid folder name.`);
  }
  const realRoot = await requireRealDirectory(rootFolder);
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "ensure_dir",
      root: realRoot,
      segments,
    });
    if (res.status === "ok" && typeof res.path === "string") return res.path;
    if (res.status === "not_dir" || res.status === "confinement") {
      throw new NotARealFolder(`"${path.join(realRoot, ...segments)}" is not a real folder, so it is not used.`);
    }
    throw new Error(res.message ?? `Could not create confined folder "${segments.join("/")}".`);
  }
  let current = realRoot;
  for (const segment of segments) {
    const next = path.join(current, segment);
    await mkdir(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stats = await lstat(next);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new NotARealFolder(`"${next}" is not a real folder, so it is not used.`);
    }
    const resolved = await realpath(next);
    if (resolved !== next) {
      throw new NotARealFolder(`"${next}" resolves outside "${current}", so it is not used.`);
    }
    current = resolved;
  }
  return current;
}

/** Stats a confined path anchored to a root directory descriptor; returns undefined when missing, symlinked, or outside confinement. */
export async function statConfinedPath(
  rootFolder: string,
  segments: readonly string[],
): Promise<{ kind: "file" | "dir" | "other"; size: number; nlink: number; stamp: string | null; path: string; dev: string; ino: string } | undefined> {
  if (segments.length === 0 || !segments.every(isSafePathSegment)) return undefined;
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return undefined;
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "stat_confined",
      root: realRoot,
      segments,
    });
    if (
      res.status === "ok" &&
      (res.kind === "file" || res.kind === "dir" || res.kind === "other") &&
      typeof res.size === "number" &&
      typeof res.nlink === "number" &&
      typeof res.path === "string" &&
      typeof res.dev === "string" &&
      typeof res.ino === "string"
    ) {
      return { kind: res.kind, size: res.size, nlink: res.nlink, stamp: res.stamp ?? null, path: res.path, dev: res.dev, ino: res.ino };
    }
    return undefined;
  }
  let current = realRoot;
  for (let index = 0; index < segments.length; index++) {
    const next = path.join(current, segments[index]!);
    const stats = await lstat(next).catch(() => undefined);
    if (stats === undefined || stats.isSymbolicLink()) return undefined;
    if (index < segments.length - 1 && !stats.isDirectory()) return undefined;
    const resolved = await realpath(next).catch(() => undefined);
    if (resolved !== next) return undefined;
    current = resolved;
    if (index === segments.length - 1) {
      const kind = stats.isDirectory() ? "dir" : stats.isFile() ? "file" : "other";
      const stamp = kind === "file" ? `${stats.size} ${stats.mtimeMs} ${stats.ctimeMs} ${stats.ino}` : null;
      return { kind, size: stats.size, nlink: stats.nlink, stamp, path: current, dev: String(stats.dev), ino: String(stats.ino) };
    }
  }
  return undefined;
}

/**
 * Verifies that `relativePath` exists under `rootFolder` with zero symlinks in any path component and
 * resolves strictly inside `realpath(rootFolder)` (and under `expectedPrefixSegments` when given).
 * Returns the verified resolved path, or undefined if missing, invalid, or escaping confinement.
 */
export async function verifyConfinedPath(
  rootFolder: string,
  relativePath: string,
  expectedPrefixSegments: readonly string[] = [],
): Promise<string | undefined> {
  if (!isCleanRelativePathInside(relativePath, expectedPrefixSegments)) return undefined;
  return (await statConfinedPath(rootFolder, relativePath.split("/")))?.path;
}

/**
 * Atomically writes `fileName` inside `folderSegments` under `rootFolder`, anchored to a root directory descriptor
 * so directory creation, temp-file creation (O_CREAT | O_EXCL | O_NOFOLLOW), publish rename, and error cleanup
 * all operate relative to verified directory descriptors.
 */
export async function writeConfinedFile(
  rootFolder: string,
  folderSegments: readonly string[],
  fileName: string,
  text: string,
  mode = 0o644,
): Promise<string> {
  if (!isSafePathSegment(fileName)) throw new NotARealFolder(`"${fileName}" is not a valid file name.`);
  if (!folderSegments.every(isSafePathSegment)) {
    throw new NotARealFolder(`"${folderSegments.find((segment) => !isSafePathSegment(segment))}" is not a valid folder name.`);
  }
  const realRoot = await requireRealDirectory(rootFolder);
  const tmpName = `${fileName}.${process.pid}.${randomBytes(6).toString("hex")}${APP_TEMPORARY_EXTENSION}`;
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "write_file",
      root: realRoot,
      folderSegments,
      fileName,
      tmpName,
      dataBase64: Buffer.from(text, "utf8").toString("base64"),
      mode,
    });
    if (res.status === "ok" && typeof res.path === "string") return res.path;
    if (res.status === "not_dir" || res.status === "confinement") {
      throw new NotARealFolder(`"${path.join(realRoot, ...folderSegments, fileName)}" is not a valid confined target: ${res.message ?? res.status}`);
    }
    throw new Error(res.message ?? `Could not write confined file "${fileName}".`);
  }
  const dir = await ensureConfinedFolder(realRoot, folderSegments);
  const tmpPath = path.join(dir, tmpName);
  const targetPath = path.join(dir, fileName);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    if ((await realpath(dir)) !== dir) throw new NotARealFolder(`"${dir}" changed while writing "${fileName}".`);
    await handle.writeFile(text, "utf8");
    await handle.close();
    handle = undefined;
    // Re-verify the whole ancestor chain immediately before publishing.
    const verifiedDir = await ensureConfinedFolder(realRoot, folderSegments);
    if (verifiedDir !== dir) throw new NotARealFolder(`"${dir}" changed before publishing "${fileName}".`);
    const existing = await lstat(targetPath).catch(() => undefined);
    if (existing !== undefined && existing.isDirectory()) {
      throw new NotARealFolder(`"${targetPath}" is a folder in the place of "${fileName}".`);
    }
    await rename(tmpPath, targetPath);
    return targetPath;
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

const SANDBOXED_DIR_FD_REMOVE_SCRIPT = `
import errno, fcntl, os, stat, sys

real_root = sys.argv[1]
mode = sys.argv[2]  # "remove-tree" or "clear-contents"
segments = sys.argv[3:]

def fd_real_path(fd):
    if sys.platform == "darwin":
        return fcntl.fcntl(fd, 50, bytes(1024)).split(b"\\0", 1)[0].decode("utf-8", "surrogateescape")
    return os.readlink(f"/proc/self/fd/{fd}")

def assert_inside_root(fd, allow_root=False):
    p = fd_real_path(fd)
    if p == real_root:
        if allow_root:
            return
        sys.stderr.write("CONFINEMENT_CHANGED\\n")
        sys.exit(42)
    if not p.startswith(real_root + os.sep):
        sys.stderr.write("CONFINEMENT_CHANGED\\n")
        sys.exit(42)

def clear_dir_fd(dfd):
    assert_inside_root(dfd, allow_root=False)
    try:
        names = os.listdir(dfd)
    except PermissionError:
        try:
            os.fchmod(dfd, 0o700)
        except OSError:
            pass
        names = os.listdir(dfd)
    for name in names:
        try:
            st = os.lstat(name, dir_fd=dfd)
        except FileNotFoundError:
            continue
        if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
            sub_fd = -1
            try:
                try:
                    sub_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
                except PermissionError:
                    os.chmod(name, 0o700, dir_fd=dfd)
                    sub_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
                clear_dir_fd(sub_fd)
            except FileNotFoundError:
                continue
            except OSError as exc:
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    try:
                        os.unlink(name, dir_fd=dfd)
                    except FileNotFoundError:
                        pass
                    continue
                raise
            finally:
                if sub_fd >= 0:
                    os.close(sub_fd)
            try:
                os.rmdir(name, dir_fd=dfd)
            except FileNotFoundError:
                pass
        else:
            try:
                os.unlink(name, dir_fd=dfd)
            except FileNotFoundError:
                pass

if not segments:
    sys.exit(0)

dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
cur_fd = -1
try:
    cur_fd = os.open(real_root, dir_flags)
    assert_inside_root(cur_fd, allow_root=True)
    for seg in segments[:-1]:
        next_fd = os.open(seg, dir_flags, dir_fd=cur_fd)
        os.close(cur_fd)
        cur_fd = next_fd
        assert_inside_root(cur_fd, allow_root=False)
    leaf = segments[-1]
    try:
        leaf_st = os.lstat(leaf, dir_fd=cur_fd)
    except FileNotFoundError:
        sys.exit(0)
    if stat.S_ISLNK(leaf_st.st_mode) or not stat.S_ISDIR(leaf_st.st_mode):
        if mode == "clear-contents":
            sys.stderr.write("NOT_A_REAL_FOLDER\\n")
            sys.exit(43)
        try:
            os.unlink(leaf, dir_fd=cur_fd)
        except FileNotFoundError:
            pass
        sys.exit(0)
    target_fd = -1
    try:
        try:
            target_fd = os.open(leaf, dir_flags, dir_fd=cur_fd)
        except PermissionError:
            os.chmod(leaf, 0o700, dir_fd=cur_fd)
            target_fd = os.open(leaf, dir_flags, dir_fd=cur_fd)
        clear_dir_fd(target_fd)
    finally:
        if target_fd >= 0:
            os.close(target_fd)
    if mode == "remove-tree":
        try:
            os.rmdir(leaf, dir_fd=cur_fd)
        except FileNotFoundError:
            pass
except OSError as exc:
    if exc.errno in (errno.ELOOP, errno.ENOTDIR):
        sys.stderr.write("CONFINEMENT_CHANGED\\n")
        sys.exit(42)
    if exc.errno == errno.ENOENT:
        sys.exit(0)
    raise
finally:
    if cur_fd >= 0:
        os.close(cur_fd)
`;

async function runSandboxedDirFdRemoval(
  rootFolder: string,
  folderSegments: readonly string[],
  mode: "remove-tree" | "clear-contents",
): Promise<boolean> {
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin === undefined) return false;
  const realRoot = await requireRealDirectory(rootFolder);
  let cmd;
  try {
    cmd = buildSandboxedCommand("write", realRoot, realRoot, pythonBin, [
      "-c",
      SANDBOXED_DIR_FD_REMOVE_SCRIPT,
      realRoot,
      mode,
      ...folderSegments,
    ]);
  } catch {
    return false;
  }
  try {
    await execFileAsync(cmd.command, cmd.args, { cwd: realRoot, maxBuffer: 64 * 1024 });
    return true;
  } catch (error) {
    const err = error as { code?: unknown; stderr?: unknown };
    const stderr = String(err.stderr ?? "");
    if (err.code === 42 || err.code === 43 || stderr.includes("CONFINEMENT_CHANGED") || stderr.includes("NOT_A_REAL_FOLDER")) {
      throw new NotARealFolder(
        `"${path.join(realRoot, ...folderSegments)}" is not a real folder, so it is not used.`,
      );
    }
    throw error;
  }
}

/**
 * Safely removes a directory tree (or file/symlink) inside `rootFolder` using kernel `dir_fd` operations
 * (`O_DIRECTORY | O_NOFOLLOW` + `unlink`/`rmdir` with `dir_fd`) executed inside the OS write sandbox
 * (macOS Seatbelt / Linux bubblewrap) so a concurrent `renamex_np(RENAME_SWAP)` race can NEVER move or
 * delete any file or directory outside `rootFolder`.
 */
export async function removeConfinedTree(
  rootFolder: string,
  folderSegments: readonly string[],
  _appDataFolder?: string,
): Promise<void> {
  if (folderSegments.length === 0 || !folderSegments.every(isSafePathSegment)) return;
  const rootStats = await lstat(path.resolve(rootFolder)).catch(() => undefined);
  if (rootStats === undefined) return;
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new NotARealFolder(`"${rootFolder}" is not a real folder, so it is not used.`);
  }
  const targetPath = await verifyConfinedPath(rootFolder, folderSegments.join("/"));
  if (targetPath === undefined) return;
  const stats = await lstat(targetPath).catch(() => undefined);
  if (stats === undefined) return;
  if (await runSandboxedDirFdRemoval(rootFolder, folderSegments, "remove-tree")) {
    return;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await unlink(targetPath).catch(() => {});
    return;
  }
  await clearDirectoryNoFollow(targetPath);
  await rmdir(targetPath).catch(() => {});
}

/** Safely removes all entries inside a confined folder without ever following symlinks or racing recursive deletes. */
export async function clearConfinedFolder(
  rootFolder: string,
  folderSegments: readonly string[],
  _appDataFolder?: string,
): Promise<void> {
  if (folderSegments.length === 0) {
    const dir = await ensureConfinedFolder(rootFolder, folderSegments);
    await clearDirectoryNoFollow(dir);
    return;
  }
  if (!folderSegments.every(isSafePathSegment)) {
    throw new NotARealFolder(`"${folderSegments.join("/")}" is not a valid folder name.`);
  }
  // Ensure parent + target exist as real confined directories first, then clear strictly via sandboxed dir_fd.
  await ensureConfinedFolder(rootFolder, folderSegments);
  if (await runSandboxedDirFdRemoval(rootFolder, folderSegments, "clear-contents")) {
    await ensureConfinedFolder(rootFolder, folderSegments);
    return;
  }
  const dir = await ensureConfinedFolder(rootFolder, folderSegments);
  await clearDirectoryNoFollow(dir);
}

async function resolveInteractionLogPath(boardFolder: string, appDataFolder?: string): Promise<string | undefined> {
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    return path.join(stateDir, INTERACTION_LOG_FILE);
  }
  return await verifyConfinedPath(boardFolder, INTERACTION_LOG_FILE);
}

interface ScannedPromptRecord {
  lineNumber: number;
  text: string;
  time: string;
  cardId?: string;
}

/** The last answer to one question card in the log of interactions. */
interface ScannedAnswerRecord {
  lineNumber: number;
  time: string;
  /** The question as the user saw it when answering. */
  questionText: string;
  answer: string;
}

interface ScannedInteractionLog {
  pinnedCardIds: string[];
  thumbsUpCardIds: Set<string>;
  lineCount: number;
  logByteOffset: number;
  latestFinishedByCard: Map<string, FinishedAnalysisRecord>;
  recentPrompts: ScannedPromptRecord[];
  /** The last answer to each answered question card, by card id. */
  latestAnswers: Map<string, ScannedAnswerRecord>;
}

/**
 * Streams `interaction-log.jsonl` line-by-line (no 16 MiB string cap) to derive pins, thumbs-up, line count,
 * latest `analysis-finished` records for shown cards, the last `MAX_PROMPT_HISTORY_ITEMS` prompt entries, and the last
 * answer to each question card.
 */
async function scanInteractionLogFile(
  filePath: string | undefined,
  boardFolder: string,
  shownCardIds?: ReadonlySet<string>,
): Promise<ScannedInteractionLog> {
  const pinnedCardIds: string[] = [];
  const thumbsUpCardIds = new Set<string>();
  const latestFinishedByCard = new Map<string, FinishedAnalysisRecord>();
  const recentPrompts: ScannedPromptRecord[] = [];
  const latestAnswers = new Map<string, ScannedAnswerRecord>();
  let lineCount = 0;
  let logByteOffset = 0;
  if (filePath === undefined) {
    return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, latestFinishedByCard, recentPrompts, latestAnswers };
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) {
      return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, latestFinishedByCard, recentPrompts, latestAnswers };
    }
    logByteOffset = stats.size;
    const stream = createReadStream("", { fd: handle.fd, autoClose: false, encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      if (rawLine === "") continue;
      lineCount++;
      const interaction = parseJson(rawLine);
      if (!isJsonObject(interaction) || typeof interaction.action !== "string") {
        if (shownCardIds === undefined) {
          console.error(`A line of the interaction log in "${boardFolder}" could not be read: ${rawLine.slice(0, 200)}`);
        }
        continue;
      }
      if (interaction.action === "prompt" && typeof interaction.text === "string") {
        const text = interaction.text.trim();
        if (text !== "") {
          const cardId = typeof interaction.cardId === "string" && isValidCardId(interaction.cardId) ? interaction.cardId : undefined;
          if (recentPrompts.length >= MAX_PROMPT_HISTORY_ITEMS) recentPrompts.shift();
          recentPrompts.push({
            lineNumber: lineCount,
            text,
            time: typeof interaction.time === "string" ? interaction.time : "",
            ...(cardId === undefined ? {} : { cardId }),
          });
        }
        continue;
      }
      if (
        interaction.action === "answer-question" &&
        typeof interaction.cardId === "string" &&
        isValidCardId(interaction.cardId) &&
        typeof interaction.question === "string" &&
        typeof interaction.answer === "string"
      ) {
        latestAnswers.set(interaction.cardId, {
          lineNumber: lineCount,
          time: typeof interaction.time === "string" ? interaction.time : "",
          questionText: interaction.question,
          answer: interaction.answer,
        });
        continue;
      }
      if (typeof interaction.cardId === "string" && isValidCardId(interaction.cardId)) {
        const cardId = interaction.cardId;
        if (interaction.action === "pin") {
          const i = pinnedCardIds.indexOf(cardId);
          if (i !== -1) pinnedCardIds.splice(i, 1);
          pinnedCardIds.unshift(cardId);
        } else if (interaction.action === "unpin" || interaction.action === "send-to-end" || interaction.action === "thumbs-down") {
          const i = pinnedCardIds.indexOf(cardId);
          if (i !== -1) pinnedCardIds.splice(i, 1);
          if (interaction.action === "thumbs-down") thumbsUpCardIds.delete(cardId);
        } else if (interaction.action === "thumbs-up") {
          thumbsUpCardIds.add(cardId);
        } else if (interaction.action === "withdraw-thumbs-up") {
          thumbsUpCardIds.delete(cardId);
        } else if (
          interaction.action === "analysis-finished" &&
          typeof interaction.resultFile === "string" &&
          (shownCardIds === undefined || shownCardIds.has(cardId)) &&
          isCleanRelativePathInside(interaction.resultFile, [WORK_FOLDER, "analyses", cardId])
        ) {
          latestFinishedByCard.set(cardId, {
            cardId,
            resultFile: interaction.resultFile,
            lineNumber: lineCount,
            time: typeof interaction.time === "string" ? interaction.time : "",
          });
        }
      }
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      console.error(`Reading interaction log "${filePath}" failed:`, error);
    }
  } finally {
    await handle?.close().catch(() => {});
  }
  return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, latestFinishedByCard, recentPrompts, latestAnswers };
}

/**
 * Streams `interaction-log.jsonl` up to 1-based non-empty line `targetLineNumber` and returns its prompt text,
 * or undefined when missing, unreadable, or not a valid prompt entry.
 */
async function readPromptTextAtLogLine(filePath: string | undefined, targetLineNumber: number): Promise<string | undefined> {
  if (filePath === undefined || targetLineNumber < 1) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) return undefined;
    // Transfer ownership of the handle to the ReadStream so early exit never double-closes the fd.
    const stream = handle.createReadStream({ encoding: "utf8", autoClose: true });
    handle = undefined;
    stream.on("error", () => {});
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let lineCount = 0;
    try {
      for await (const rawLine of rl) {
        if (rawLine === "") continue;
        lineCount++;
        if (lineCount < targetLineNumber) continue;
        const interaction = parseJson(rawLine);
        if (isJsonObject(interaction) && interaction.action === "prompt" && typeof interaction.text === "string") {
          const text = interaction.text.trim();
          return text === "" ? undefined : text;
        }
        return undefined;
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      console.error(`Reading interaction log "${filePath}" failed:`, error);
    }
  } finally {
    await handle?.close().catch(() => {});
  }
  return undefined;
}

/**
 * Atomically stream-copies a verified single-link regular file into `destDir/destFileName` without loading
 * the file into memory (works for >16 MiB interaction logs), anchored to `destDir`'s descriptor.
 */
async function copyFileAtomicConfined(
  srcPath: string,
  destDir: string,
  destFileName: string,
  mode = 0o644,
): Promise<void> {
  if (!isSafePathSegment(destFileName)) throw new NotARealFolder(`"${destFileName}" is not a valid file name.`);
  const realDestDir = await requireRealDirectory(destDir);
  const tmpName = `${destFileName}.${process.pid}.${randomBytes(6).toString("hex")}.app-tmp`;
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "copy_to_confined",
      srcPath,
      destRoot: realDestDir,
      destSegments: [],
      fileName: destFileName,
      tmpName,
      mode,
    });
    if (res.status === "ok") return;
    if (res.status === "not_regular" || res.status === "not_dir" || res.status === "confinement") {
      throw new NotARealFolder(res.message ?? `"${srcPath}" could not be copied safely to "${destDir}/${destFileName}".`);
    }
    throw new Error(res.message ?? `Could not copy "${srcPath}" to "${destDir}/${destFileName}".`);
  }
  const tmpPath = path.join(realDestDir, tmpName);
  let srcHandle: Awaited<ReturnType<typeof open>> | undefined;
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    srcHandle = await open(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const srcStats = await srcHandle.stat();
    if (!srcStats.isFile() || srcStats.nlink !== 1) {
      throw new NotARealFolder(`"${srcPath}" is not a regular single-link file.`);
    }
    dstHandle = await open(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      await dstHandle.write(chunk, 0, bytesRead);
    }
    await dstHandle.close();
    dstHandle = undefined;
    await srcHandle.close();
    srcHandle = undefined;
    if ((await resolveRealDirectory(destDir)) !== realDestDir) {
      throw new NotARealFolder(`"${destDir}" changed while copying "${destFileName}".`);
    }
    await rename(tmpPath, path.join(realDestDir, destFileName));
  } catch (error) {
    await srcHandle?.close().catch(() => {});
    await dstHandle?.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/**
 * Copies a confined regular file inside `srcRoot` (anchored via `dir_fd` chain) to an exclusive new file at `dstPath`.
 * Returns `"ok"` or a specific confinement/size failure status.
 */
export async function copyConfinedFileToPath(
  srcRoot: string,
  srcSegments: readonly string[],
  dstPath: string,
  maxBytes: number,
  mode = 0o600,
): Promise<"ok" | "missing" | "not_regular" | "hardlink" | "too_large" | "confinement"> {
  if (srcSegments.length === 0 || !srcSegments.every(isSafePathSegment)) return "confinement";
  const realRoot = await resolveRealDirectory(srcRoot);
  if (realRoot === undefined) return "confinement";
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "copy_from_confined",
      srcRoot: realRoot,
      srcSegments,
      dstPath,
      maxBytes,
      mode,
    });
    if (
      res.status === "ok" ||
      res.status === "missing" ||
      res.status === "not_regular" ||
      res.status === "hardlink" ||
      res.status === "too_large" ||
      res.status === "confinement"
    ) {
      return res.status;
    }
    throw new Error(res.message ?? `Could not copy confined file "${srcSegments.join("/")}".`);
  }
  const read = await readConfinedFileResult(realRoot, srcSegments, maxBytes);
  if (read.status !== "ok") return read.status;
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    dstHandle = await open(dstPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    await dstHandle.writeFile(read.data);
    return "ok";
  } finally {
    await dstHandle?.close().catch(() => {});
  }
}

/**
 * Lists direct entries of a confined directory inside `rootFolder` anchored to a verified root directory descriptor.
 * Returns undefined when the directory is missing, symlinked, or outside confinement.
 */
export async function listConfinedDirectoryEntries(
  rootFolder: string,
  folderSegments: readonly string[],
): Promise<ConfinedDirectoryEntry[] | undefined> {
  if (!folderSegments.every(isSafePathSegment)) return undefined;
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return undefined;
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "list_dir_entries",
      root: realRoot,
      folderSegments,
    });
    if (res.status === "ok" && Array.isArray(res.entries)) return res.entries;
    if (res.status === "missing" || res.status === "confinement") return undefined;
    throw new Error(res.message ?? `Could not list confined folder "${folderSegments.join("/")}".`);
  }
  const targetDir = folderSegments.length === 0 ? realRoot : await verifyConfinedPath(realRoot, folderSegments.join("/"));
  if (targetDir === undefined) return undefined;
  const dirEntries = await readdir(targetDir, { withFileTypes: true }).catch(() => undefined);
  if (dirEntries === undefined) return undefined;
  const entries: ConfinedDirectoryEntry[] = [];
  for (const entry of dirEntries) {
    const stats = await lstat(path.join(targetDir, entry.name)).catch(() => undefined);
    if (stats === undefined) continue;
    const kind = stats.isSymbolicLink() ? "symlink" : stats.isDirectory() ? "dir" : stats.isFile() ? "file" : "other";
    const stamp = kind === "file" ? `${stats.size} ${stats.mtimeMs} ${stats.ctimeMs} ${stats.ino}` : null;
    entries.push({ name: entry.name, kind, stamp });
  }
  return entries;
}

async function clearDirectoryNoFollow(dir: string): Promise<void> {
  if ((await resolveRealDirectory(dir)) !== dir) {
    throw new NotARealFolder(`"${dir}" changed while clearing.`);
  }
  const dirStats = await lstat(dir);
  if ((dirStats.mode & 0o700) !== 0o700) {
    await chmod(dir, 0o700);
    if ((await resolveRealDirectory(dir)) !== dir) {
      throw new NotARealFolder(`"${dir}" changed while clearing.`);
    }
  }
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    const stats = await lstat(entryPath).catch(() => undefined);
    if (stats === undefined) continue;
    if ((await resolveRealDirectory(dir)) !== dir) {
      throw new NotARealFolder(`"${dir}" changed while clearing.`);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      await unlink(entryPath).catch((error: unknown) => {
        if (!isMissingFileError(error)) throw error;
      });
    } else {
      await clearDirectoryNoFollow(entryPath);
      await rmdir(entryPath).catch((error: unknown) => {
        if (!isMissingFileError(error)) throw error;
      });
    }
  }
}

/** Lists all regular files inside a confined folder (relative to `rootFolder`), anchored to directory descriptors so ancestor swaps never escape confinement. */
export async function listConfinedFiles(
  rootFolder: string,
  folderSegments: readonly string[],
  excludeRootNames: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  if (!folderSegments.every(isSafePathSegment)) {
    throw new NotARealFolder(`"${folderSegments.find((segment) => !isSafePathSegment(segment))}" is not a valid folder name.`);
  }
  const realRoot = await requireRealDirectory(rootFolder);
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "list_files",
      root: realRoot,
      folderSegments,
      excludeRootNames: [...excludeRootNames],
      ensureDir: true,
    });
    if (res.status === "ok" && Array.isArray(res.files)) return res.files;
    if (res.status === "not_dir" || res.status === "confinement") {
      throw new NotARealFolder(`"${path.join(realRoot, ...folderSegments)}" is not a real confined folder.`);
    }
    throw new Error(res.message ?? `Could not list confined files in "${folderSegments.join("/")}".`);
  }
  const dir = await ensureConfinedFolder(realRoot, folderSegments);
  const files: string[] = [];
  async function walk(currentDir: string, isRoot: boolean): Promise<void> {
    if ((await resolveRealDirectory(currentDir)) !== currentDir) {
      throw new NotARealFolder(`"${currentDir}" changed while listing outputs.`);
    }
    for (const entry of await readdir(currentDir, { withFileTypes: true })) {
      if (isRoot && excludeRootNames.has(entry.name)) continue;
      const entryPath = path.join(currentDir, entry.name);
      const stats = await lstat(entryPath).catch(() => undefined);
      if (stats === undefined || stats.isSymbolicLink()) continue;
      const resolved = await realpath(entryPath).catch(() => undefined);
      if (resolved !== entryPath || !resolved.startsWith(dir + path.sep)) continue;
      if (stats.isDirectory()) {
        await walk(resolved, false);
      } else if (stats.isFile()) {
        files.push(path.relative(realRoot, resolved));
      }
    }
  }
  await walk(dir, true);
  return files.sort();
}

function isSafePathSegment(segment: string): boolean {
  return segment !== "" && segment !== "." && segment !== ".." && !/[/\\]/.test(segment) && !segment.includes("\0");
}

function isCleanRelativePathInside(relativePath: string, expectedPrefixSegments: readonly string[]): boolean {
  if (relativePath === "" || relativePath.startsWith("/") || relativePath.includes("\\")) return false;
  const segments = relativePath.split("/");
  if (segments.length <= expectedPrefixSegments.length || !segments.every(isSafePathSegment)) return false;
  return expectedPrefixSegments.every((prefix, index) => segments[index] === prefix);
}

function splitLogLines(text: string): string[] {
  const raw = text.split("\n");
  return raw.at(-1) === "" ? raw.slice(0, -1) : raw;
}

/** Reads the latest `failedAnalysis` error logged for `cardId` in a single confined run log file, if any. */
export async function readFailedAnalysisReasonFromLog(
  boardFolder: string,
  runLogRelativePath: string,
  cardId: string,
): Promise<string | undefined> {
  if (!isCleanRelativePathInside(runLogRelativePath, [RUN_LOGS_FOLDER])) return undefined;
  const text = await readConfinedTextFile(boardFolder, runLogRelativePath.split("/"), MAX_RUN_LOG_BYTES);
  if (text === undefined) return undefined;
  const lines = splitLogLines(text);
  for (let index = lines.length - 1; index >= 0; index--) {
    const parsed = parseJson(lines[index]!);
    if (!isJsonObject(parsed) || parsed.failedAnalysis !== cardId || typeof parsed.error !== "string") continue;
    const trimmed = parsed.error.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

/** Reads `failedAnalysis` entries from board run logs (excluding standalone background-analysis failure logs) for candidates whose run finished without replacing their suggestion card. */
async function readRunConversionFailureReasons(
  boardFolder: string,
  candidates: ReadonlyMap<string, FinishedAnalysisRecord>,
): Promise<Map<string, string>> {
  const reasons = new Map<string, string>();
  const runLogsFolder = await verifyConfinedPath(boardFolder, RUN_LOGS_FOLDER);
  if (runLogsFolder === undefined) return reasons;
  const names = (await readdir(runLogsFolder).catch(() => []))
    .filter((name) => name.endsWith(".jsonl") && !name.includes("-analysis-"))
    .sort();
  for (let index = names.length - 1; index >= 0 && reasons.size < candidates.size; index--) {
    const fileName = names[index]!;
    const text = await readConfinedTextFile(boardFolder, [RUN_LOGS_FOLDER, fileName], MAX_RUN_LOG_BYTES);
    if (text === undefined) continue;
    const lines = splitLogLines(text);
    for (let lineIdx = lines.length - 1; lineIdx >= 0; lineIdx--) {
      const parsed = parseJson(lines[lineIdx]!);
      if (!isJsonObject(parsed) || typeof parsed.failedAnalysis !== "string" || typeof parsed.error !== "string") continue;
      const candidate = candidates.get(parsed.failedAnalysis);
      if (candidate === undefined || reasons.has(parsed.failedAnalysis)) continue;
      const minLogPrefix = candidate.time.replace(/[:.]/g, "-");
      if (minLogPrefix !== "" && fileName < minLogPrefix) continue;
      reasons.set(parsed.failedAnalysis, parsed.error);
    }
  }
  return reasons;
}

/**
 * Streams non-empty lines in the 0-based interval `[afterLine, upToLine)` of the board's interaction log
 * without any whole-file size cap. Missing files yield an empty interval; non-regular files, symlinks,
 * hardlinks, and read errors throw so callers distinguish I/O failures from an empty interval.
 */
async function streamInteractionLogSlice(
  boardFolder: string,
  afterLine: number,
  upToLine: number | undefined,
  appDataFolder: string | undefined,
  onLine: (rawLine: string, lineIndex: number) => void,
): Promise<void> {
  if (upToLine !== undefined && upToLine <= afterLine) return;
  let filePath: string;
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    filePath = path.join(stateDir, INTERACTION_LOG_FILE);
  } else {
    const realBoard = await requireRealDirectory(boardFolder);
    filePath = path.join(realBoard, INTERACTION_LOG_FILE);
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new NotARealFolder(`"${filePath}" is not a single-link regular file.`);
    }
    const stream = handle.createReadStream({ encoding: "utf8", autoClose: false });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let lineIndex = 0;
    try {
      for await (const rawLine of rl) {
        if (rawLine === "") continue;
        if (upToLine !== undefined && lineIndex >= upToLine) break;
        if (lineIndex >= afterLine) onLine(rawLine, lineIndex);
        lineIndex++;
      }
    } finally {
      rl.close();
      if (!stream.destroyed) {
        stream.destroy();
        await new Promise<void>((resolve) => stream.once("close", resolve));
      }
    }
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readInteractionLog(boardFolder: string, appDataFolder?: string): Promise<string> {
  return (await readAppStateText(boardFolder, INTERACTION_LOG_FILE, MAX_INTERACTION_LOG_BYTES, appDataFolder)) ?? "";
}

/** Appends one line safely anchored to `dirPath`'s directory descriptor (never following planted symlinks or hardlinks). Returns the resulting file size in bytes. */
async function appendConfinedLine(
  dirPath: string,
  fileName: string,
  chunk: string,
  mode = 0o644,
  options: { ensureLeadingNewline?: boolean } = {},
): Promise<number> {
  if (!isSafePathSegment(fileName)) throw new NotARealFolder(`"${fileName}" is not a valid file name.`);
  const realDir = await requireRealDirectory(dirPath);
  const pythonBin = await findTrustedSystemPython();
  if (pythonBin !== undefined) {
    const res = await runConfinedFsOp(pythonBin, {
      op: "append_file",
      root: realDir,
      folderSegments: [],
      fileName,
      dataBase64: Buffer.from(chunk, "utf8").toString("base64"),
      mode,
      ensureLeadingNewline: options.ensureLeadingNewline === true,
    });
    if (res.status === "ok" && typeof res.endOffset === "number") return res.endOffset;
    if (res.status === "not_regular" || res.status === "confinement") {
      throw new NotARealFolder(`"${path.join(realDir, fileName)}" is not a single-link regular file inside "${dirPath}".`);
    }
    throw new Error(res.message ?? `Could not append to "${fileName}".`);
  }
  const targetPath = path.join(realDir, fileName);
  const prefix = options.ensureLeadingNewline && (await needsLeadingNewline(realDir, fileName)) ? "\n" : "";
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      targetPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      mode,
    );
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1 || (await resolveRealDirectory(dirPath)) !== realDir) {
      throw new NotARealFolder(`"${targetPath}" is not a single-link regular file inside "${dirPath}".`);
    }
    await handle.writeFile(prefix + chunk, "utf8");
    return (await handle.stat()).size;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Replays the log of interactions into the pinned cards, most recently pinned first, and the cards
 * with a thumbs up. A thumbs down takes away the card's pin and thumbs up, so a card brought back
 * starts without them. Sending a card to the end also takes away its pin.
 */
function findPinnedAndThumbsUpCards(logText: string, boardFolder: string): { pinnedCardIds: string[]; thumbsUpCardIds: Set<string> } {
  let pinnedCardIds: string[] = [];
  const thumbsUpCardIds = new Set<string>();
  for (const line of logText.split("\n").filter((line) => line !== "")) {
    const interaction = parseJson(line);
    if (!isJsonObject(interaction)) {
      console.warn(`A line of the ${INTERACTION_LOG_FILE} in "${boardFolder}" is not a JSON object and is left out: ${line}`);
      continue;
    }
    const action = interaction.action;
    const cardId = interaction.cardId;
    // A line about no card changes no pin and no thumbs up.
    if (typeof cardId !== "string") continue;
    if (action === "pin") pinnedCardIds = [cardId, ...pinnedCardIds.filter((pinnedId) => pinnedId !== cardId)];
    if (action === "unpin" || action === "thumbs-down" || action === "send-to-end") {
      pinnedCardIds = pinnedCardIds.filter((pinnedId) => pinnedId !== cardId);
    }
    if (action === "thumbs-up") thumbsUpCardIds.add(cardId);
    if (action === "withdraw-thumbs-up" || action === "thumbs-down") thumbsUpCardIds.delete(cardId);
  }
  return { pinnedCardIds, thumbsUpCardIds };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCardIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((cardId) => typeof cardId === "string");
}

/** Reads the board file safely, or returns undefined when it is not a JSON object with a name and a creation time. */
async function readBoardFile(boardFolder: string): Promise<BoardFile | undefined> {
  const text = await readConfinedTextFile(boardFolder, [BOARD_FILE], MAX_SMALL_METADATA_BYTES);
  if (text === undefined) return undefined;
  const board = parseJson(text);
  if (!isJsonObject(board) || typeof board.name !== "string" || typeof board.createdAt !== "string") return undefined;
  const stateId = typeof board.stateId === "string" && STATE_ID_PATTERN.test(board.stateId) ? board.stateId : undefined;
  return {
    name: board.name,
    createdAt: board.createdAt,
    ...(stateId === undefined ? {} : { stateId }),
  };
}

/** Parses JSON written by an agent program or the user, returning undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    // A path through a file, or through a loop of links, leads to no file.
    if (hasErrorCode(error, "ENOENT", "ENOTDIR", "ELOOP")) return false;
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT");
}

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(error.code as string);
}
