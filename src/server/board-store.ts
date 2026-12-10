// The board folder format. A board is one folder; everything the app knows about a board is read
// from that folder, so a board survives a restart and can be copied without the app.

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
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
  type RunReport,
  type SuggestionCardInfo,
  type TargetedRunReport,
} from "../shared/api.ts";
import { findSourcePage, isPdfFileName, parseHttpUrl, readCardRecordFields } from "../shared/card-record.ts";
import { findCardProblem, inspectCardHtml, type CardContext, type CardHtmlCheck } from "./card-checker.ts";
import { validateAnalysisPackages } from "./python-environment.ts";
import { prepareUserCard } from "./user-card.ts";

export const BOARD_FILE = "board.json";
export const SOURCES_FOLDER = "sources";
export const CARDS_FOLDER = "cards";
export const CARD_ORDER_FILE = "card-order.json";
export const INTEREST_PROFILE_FILE = "interest-profile.md";
export const INTERACTION_LOG_FILE = "interaction-log.jsonl";
export const REMOVED_CARDS_FILE = "removed-cards.json";
/** The ids of custom panels added directly by the user; written only by the server. */
export const USER_CARDS_FILE = "user-cards.json";
/** App-owned ordered list of card ids the user sent to the end of the board without deleting them. */
export const DEMOTED_CARDS_FILE = "demoted-cards.json";
/** App-owned record of completed targeted subagent runs (analysis conversions and card remakes) per board. */
export const TARGETED_OUTCOMES_FILE = "targeted-outcomes.json";
/** The cards shown when the last run started; the cards shown now that it does not list are New. */
export const CARDS_BEFORE_LAST_RUN_FILE = "cards-before-last-run.json";
/** What the last run reported at its end, as plain text, one sentence per line; missing when it reported nothing. */
export const END_OF_RUN_MESSAGE_FILE = "end-of-run-message.txt";
/**
 * How many lines the log of interactions had, and which sources the board had, when the last run that
 * finished, neither stopped nor failed, took the board, as {"interactionLogLines": 12, "sources": ["paper.pdf"]};
 * the lines and sources after them are new to the next run.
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
const APP_STAGING_FOLDER = "staging";
const APP_QUARANTINE_FOLDER = "quarantine";
const MAX_SMALL_METADATA_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_CARD_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_INTERACTION_LOG_BYTES = 16 * 1024 * 1024;
/** User cards may embed a 20 MiB image as base64 (~27 MiB HTML); 32 MiB accommodates it while bounding OOM risk. */
const MAX_CARD_HTML_BYTES = 32 * 1024 * 1024;
const MAX_RUN_LOG_BYTES = 32 * 1024 * 1024;

interface UserCardHashEntry {
  htmlSha256: string;
  jsonSha256: string;
}

type UserCardHashMap = Record<string, UserCardHashEntry>;

interface BoardFile {
  name: string;
  createdAt: string;
}

/** What the board held when a run took it, kept for the next run once the run has finished. */
export interface BoardAtRunStart {
  interactionLogLines: number;
  /** The file names in the sources folder. */
  sources: string[];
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

/** App-owned durable outcomes of completed targeted runs on a board. */
export interface TargetedOutcomes {
  analyses: Record<string, TargetedAnalysisOutcome>;
  remakes: Record<string, TargetedRemakeOutcome>;
  webSearches: Record<string, TargetedWebSearchOutcome>;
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
  await writeFileWhole(path.join(boardFolder, CARDS_BEFORE_LAST_RUN_FILE), JSON.stringify(cardIds, null, 2) + "\n");
}

export async function writeEndOfRunMessage(boardFolder: string, message: string): Promise<void> {
  await writeConfinedFile(boardFolder, [], END_OF_RUN_MESSAGE_FILE, message + "\n");
}

export async function removeEndOfRunMessage(boardFolder: string): Promise<void> {
  await rm(path.join(boardFolder, END_OF_RUN_MESSAGE_FILE), { force: true });
}

export async function removeUnreadSources(boardFolder: string): Promise<void> {
  await rm(path.join(boardFolder, UNREAD_SOURCES_FILE), { force: true });
}

export async function removeCardsToBringBack(boardFolder: string): Promise<void> {
  await rm(path.join(boardFolder, CARDS_TO_BRING_BACK_FILE), { force: true });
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
      if ((await realpath(runLogsFolder)) !== runLogsFolder || !(await handle.stat()).isFile()) {
        await handle.close();
        await unlink(candidate).catch(() => {});
        throw new NotARealFolder(`"${runLogsFolder}" could not be verified inside "${boardFolder}".`);
      }
      await handle.close();
      // Return a path rooted at the caller's `boardFolder` so `path.relative(boardFolder, runLogFile)` always
      // yields `run-logs/<fileName>` even when `boardFolder` traverses a symlink (e.g. macOS `/var` -> `/private/var`).
      return path.join(boardFolder, RUN_LOGS_FOLDER, fileName);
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
  const lines = (await readInteractionLog(boardFolder, appDataFolder)).split("\n");
  const interactionLogLines = lines.at(-1) === "" ? lines.length - 1 : lines.length;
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
  return { interactionLogLines: lastRun.interactionLogLines as number, sources: lastRun.sources as string[] };
}

/** Records what the board held when the run that has just finished took it. */
export async function writeLastFinishedRun(boardFolder: string, lastRun: BoardAtRunStart, appDataFolder?: string): Promise<void> {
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

/** Returns every prompt in the board's log of interactions, oldest first; lines that are not JSON objects are left out. */
export async function readPrompts(boardFolder: string, appDataFolder?: string): Promise<Prompt[]> {
  return (await readInteractionLog(boardFolder, appDataFolder))
    .split("\n")
    .map(parseJson)
    .flatMap((interaction) =>
      isJsonObject(interaction) && interaction.action === "prompt" && typeof interaction.text === "string"
        ? [{ text: interaction.text, cardId: typeof interaction.cardId === "string" ? interaction.cardId : undefined }]
        : [],
    );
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
  const lines = splitLogLines(await readInteractionLog(boardFolder, appDataFolder));
  const latestByCard = new Map<string, FinishedAnalysisRecord>();
  for (let index = 0; index < lines.length; index++) {
    const interaction = parseJson(lines[index]!);
    if (
      !isJsonObject(interaction) ||
      interaction.action !== "analysis-finished" ||
      typeof interaction.cardId !== "string" ||
      typeof interaction.resultFile !== "string" ||
      !shownCardIds.has(interaction.cardId) ||
      !isValidCardId(interaction.cardId) ||
      !isCleanRelativePathInside(interaction.resultFile, [WORK_FOLDER, "analyses", interaction.cardId])
    ) {
      continue;
    }
    latestByCard.set(interaction.cardId, {
      cardId: interaction.cardId,
      resultFile: interaction.resultFile,
      lineNumber: index + 1,
      time: typeof interaction.time === "string" ? interaction.time : "",
    });
  }
  const states = new Map<string, DurableAnalysisState>();
  if (latestByCard.size === 0) return states;

  const lastFinishedRun = await readLastFinishedRun(boardFolder, appDataFolder);
  const lastFinishedLines =
    lastFinishedRun === undefined || lastFinishedRun.interactionLogLines > lines.length ? 0 : lastFinishedRun.interactionLogLines;
  const targetedOutcomes = await readTargetedOutcomes(boardFolder, appDataFolder);
  const conversionFailedCandidates = new Map<string, FinishedAnalysisRecord>();
  for (const [cardId, record] of latestByCard) {
    // An actively running targeted analysis-result conversion always remains waiting-for-result-card even if a general run finished first.
    if (activeTargetedAnalysisCardIds.has(cardId)) {
      states.set(cardId, { status: "waiting-for-result-card", lineNumber: record.lineNumber, resultFile: record.resultFile });
      continue;
    }
    const targetedOutcome = targetedOutcomes.analyses[cardId];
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

/** Reads the card ids currently listed in `removed-cards.json`. */
export async function readRemovedCardIds(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  return readRemovedCards(boardFolder, appDataFolder);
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
      for (const folder of [APP_STAGING_FOLDER, APP_QUARANTINE_FOLDER, "export-synthesis"]) {
        const dir = path.join(this.appDataFolder, folder);
        for (const name of await readdir(dir).catch(() => [])) {
          await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }

  /** Creates the board folder, copies the dropped or chosen files into it as sources and returns the board id. */
  async createBoard(request: CreateBoardRequest): Promise<string> {
    const name = request.name.trim();
    // Codex 0.172.0 cannot build its sandbox for a folder whose name holds a double quote.
    const folderName = name.replace(/[/\\:"]/g, "-").replace(/^[.\s]+/, "");
    if (folderName === "") throw new InvalidBoardRequest("A board needs a name.");
    if (Buffer.byteLength(folderName) > MAX_FOLDER_NAME_BYTES) throw new InvalidBoardRequest("The board name is too long.");
    if (request.sourcePaths.length === 0) throw new InvalidBoardRequest("A board needs at least one source.");
    await validateSourcePaths(request.sourcePaths);

    const id = await this.makeBoardFolder(folderName);
    const boardFolder = path.join(this.boardsFolder, id);
    try {
      await mkdir(path.join(boardFolder, SOURCES_FOLDER));
      await mkdir(path.join(boardFolder, CARDS_FOLDER));
      await copySources(boardFolder, request.sourcePaths, this.appDataFolder);
      const interestLine = request.interestLine.trim();
      await writeFile(path.join(boardFolder, INTEREST_PROFILE_FILE), interestLine === "" ? "" : interestLine + "\n");
      const board: BoardFile = { name, createdAt: new Date().toISOString() };
      await writeFile(path.join(boardFolder, BOARD_FILE), JSON.stringify(board, null, 2) + "\n");
      // Initialize authoritative app-private state so a freshly created board never trusts tampered board files.
      await this.initializeAuthoritativeState(boardFolder);
    } catch (error) {
      await rm(boardFolder, { recursive: true, force: true });
      throw error;
    }
    return id;
  }

  /**
   * Copies the dropped or chosen files into the board folder as sources. A source never overwrites
   * another: a name already taken gets a number, as "paper 2.pdf" next to "paper.pdf".
   */
  async addSources(boardId: string, sourcePaths: string[]): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    if (sourcePaths.length === 0) throw new InvalidBoardRequest("No sources to add.");
    await validateSourcePaths(sourcePaths);
    await copySources(boardFolder, sourcePaths, this.appDataFolder);
  }

  /**
   * Saves downloaded bytes into the board's sources folder without overwriting an existing source,
   * and returns the saved file name. Writes outside sources/ first so a half-written file never appears.
   */
  async addDownloadedSource(boardId: string, fileName: string, bytes: Buffer): Promise<string> {
    const boardFolder = await this.boardFolder(boardId);
    if (fileName === "" || fileName !== path.basename(fileName) || fileName.startsWith(".") || fileName.includes("\\")) {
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

  /** Returns the folder of an existing board, refusing any id that is not a real board folder in the boards folder. */
  async boardFolder(boardId: string): Promise<string> {
    const isFolderName = boardId !== "" && !boardId.startsWith(".") && !/[/\\]/.test(boardId);
    if (!isFolderName) throw new BoardNotFound(`No board "${boardId}".`);
    const boardFolder = path.join(this.boardsFolder, boardId);
    const dirStats = await lstat(boardFolder).catch(() => undefined);
    if (dirStats === undefined || dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new BoardNotFound(`No board "${boardId}".`);
    }
    const boardFileText = await readConfinedTextFile(boardFolder, [BOARD_FILE], MAX_SMALL_METADATA_BYTES);
    if (boardFileText === undefined) {
      throw new BoardNotFound(`No board "${boardId}".`);
    }
    return boardFolder;
  }

  async readBoard(
    boardId: string,
    run: RunReport | null,
    analysisStates: ReadonlyMap<string, LiveAnalysisState> = new Map(),
    targetedRuns: TargetedRunReport[] = [],
  ): Promise<BoardReport> {
    const boardFolder = await this.boardFolder(boardId);
    const board = await readBoardFile(boardFolder);
    if (board === undefined) throw new BoardNotFound(`The ${BOARD_FILE} of board "${boardId}" cannot be read.`);
    // An agent program may delete the interest profile before it writes it again; until then it is empty.
    const interestProfile = (await readConfinedTextFile(boardFolder, [INTEREST_PROFILE_FILE], MAX_CARD_RECORD_BYTES)) ?? "";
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
    const { cards, titles } = await readShownCards(
      boardFolder,
      analysisStates,
      activeTargetedRemakeCardIds,
      activeTargetedAnalysisCardIds,
      this.appDataFolder,
    );
    const activeProcesses = buildActiveProcesses(run, targetedRuns, cards, titles);
    return {
      id: boardId,
      name: board.name,
      interestProfile,
      agentProgramChoice,
      run,
      targetedRuns,
      activeProcesses,
      endOfRunMessage,
      cards,
    };
  }

  /** Returns the title (or undefined) of a currently shown card, throwing BoardNotFound if it is not shown. */
  async readShownCardTitle(boardId: string, cardId: string): Promise<string | undefined> {
    return (await this.readShownCardOfBoard(boardId, cardId)).title;
  }

  /** Returns the HTML of a card that is shown; a card that is not shown is not served. */
  async readCardHtml(boardId: string, cardId: string): Promise<string> {
    await this.readShownCardOfBoard(boardId, cardId);
    const boardFolder = await this.boardFolder(boardId);
    const html = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
    if (html === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    return html;
  }

  /** Returns the card record of a card that is shown, as it is in the board folder. */
  async readCardRecord(boardId: string, cardId: string): Promise<Record<string, unknown>> {
    return (await this.readShownCardOfBoard(boardId, cardId)).record;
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
    const filePath = path.join(await realpath(await this.boardFolder(boardId)), SOURCES_FOLDER, source);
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
    const boardFolder = await this.boardFolder(boardId);
    const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
    const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
    const codes = new Map<string, string>();
    for (const cardId of context.cardIds) {
      const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
      if (card === undefined) continue;
      const fields = readCardRecordFields(card.record);
      if (fields.kind === "suggestion" && fields.link === undefined && fields.code !== undefined) {
        codes.set(cardId, fields.code);
      }
    }
    return codes;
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
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const card = await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder, this.appDataFolder), context, userCardHashes);
      if (card === undefined) return;
      const fields = readCardRecordFields(card.record);
      if (fields.kind !== "suggestion" || fields.link !== undefined || fields.code !== expectedCode) return;
      const logText = await readInteractionLog(boardFolder, this.appDataFolder);
      const interaction: AnalysisFinishedInteraction = { time: new Date().toISOString(), action: "analysis-finished", cardId, resultFile };
      await appendToInteractionLog(boardFolder, logText, interaction, this.appDataFolder);
      lineNumber = splitLogLines(logText).length + 1;
    });
    return lineNumber;
  }

  /**
   * Writes the action on a shown card to the board's log of interactions at once, unless it changes
   * nothing, such as a pin on a pinned card. A thumbs down also adds the card to the list of removed
   * cards; the files of a removed card are kept. Pinning or thumbs-upping a demoted card clears its
   * demoted status.
   */
  async recordCardAction(boardId: string, cardId: string, action: CardAction): Promise<void> {
    if (action === "thumbs-down") return this.recordThumbsDown(boardId, cardId);
    const boardFolder = await this.boardFolder(boardId);
    return this.recordInOrder(async () => {
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      if ((await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const logText = await readInteractionLog(boardFolder, this.appDataFolder);
      const { pinnedCardIds, thumbsUpCardIds } = findPinnedAndThumbsUpCards(logText, boardFolder);
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      const isDemoted = demotedCardIds.includes(cardId);
      const changesNothing =
        (action === "thumbs-up" && thumbsUpCardIds.has(cardId) && !isDemoted) ||
        (action === "withdraw-thumbs-up" && !thumbsUpCardIds.has(cardId)) ||
        (action === "pin" && pinnedCardIds.includes(cardId) && !isDemoted) ||
        (action === "unpin" && !pinnedCardIds.includes(cardId));
      if (changesNothing) return;

      const interaction: CardInteraction = { time: new Date().toISOString(), action, cardId };
      await appendToInteractionLog(boardFolder, logText, interaction, this.appDataFolder);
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
    const boardFolder = await this.boardFolder(boardId);
    const trimmedReason = reason?.trim();
    return this.recordInOrder(async () => {
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      if ((await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const logText = await readInteractionLog(boardFolder, this.appDataFolder);
      const interaction: CardInteraction = {
        time: new Date().toISOString(),
        action: "thumbs-down",
        cardId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      };
      await appendToInteractionLog(boardFolder, logText, interaction, this.appDataFolder);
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
    const boardFolder = await this.boardFolder(boardId);
    const trimmedReason = reason?.trim();
    return this.recordInOrder(async () => {
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      if ((await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const logText = await readInteractionLog(boardFolder, this.appDataFolder);
      const interaction: SendToEndInteraction = {
        time: new Date().toISOString(),
        action: "send-to-end",
        cardId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      };
      await appendToInteractionLog(boardFolder, logText, interaction, this.appDataFolder);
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
    const boardFolder = await this.boardFolder(boardId);
    let result: { lineNumber: number; title?: string } = { lineNumber: 0 };
    await this.recordInOrder(async () => {
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
      const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
      if (card === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const logText = await readInteractionLog(boardFolder, this.appDataFolder);
      const interaction: RemakeCardInteraction = {
        time: new Date().toISOString(),
        action: "remake-card",
        cardId,
        feedback: trimmedFeedback,
      };
      await appendToInteractionLog(boardFolder, logText, interaction, this.appDataFolder);
      result = { lineNumber: splitLogLines(logText).length + 1, ...(card.title === undefined ? {} : { title: card.title }) };
    });
    return result;
  }

  /**
   * Records a user request to search the web for related external papers and online resources in
   * `interaction-log.jsonl`. Returns the 1-based log line number and trimmed query (if provided).
   */
  async recordWebSearch(boardId: string, query?: string): Promise<{ lineNumber: number; query?: string }> {
    const trimmedQuery = query?.trim() || undefined;
    const boardFolder = await this.boardFolder(boardId);
    let lineNumber = 0;
    await this.recordInOrder(async () => {
      const logText = await readInteractionLog(boardFolder, this.appDataFolder);
      const interaction: WebSearchInteraction = {
        time: new Date().toISOString(),
        action: "web-search",
        ...(trimmedQuery === undefined ? {} : { query: trimmedQuery }),
      };
      await appendToInteractionLog(boardFolder, logText, interaction, this.appDataFolder);
      lineNumber = splitLogLines(logText).length + 1;
    });
    return { lineNumber, ...(trimmedQuery === undefined ? {} : { query: trimmedQuery }) };
  }

  /** Writes a prompt to the board's log of interactions at once: for the whole board, or about a shown card. */
  async recordPrompt(boardId: string, text: string, cardId: string | undefined): Promise<void> {
    const promptText = text.trim();
    if (promptText === "") throw new InvalidBoardRequest("A prompt needs text.");
    const boardFolder = await this.boardFolder(boardId);
    return this.recordInOrder(async () => {
      if (cardId !== undefined) {
        const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
        if ((await readShownCard(boardFolder, cardId, await readRemovedCards(boardFolder, this.appDataFolder), context, userCardHashes)) === undefined) {
          throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
        }
      }
      const interaction: PromptInteraction = { time: new Date().toISOString(), action: "prompt", text: promptText, cardId };
      await appendToInteractionLog(boardFolder, await readInteractionLog(boardFolder, this.appDataFolder), interaction, this.appDataFolder);
    });
  }

  /** Replaces the interest profile with the user's edit, after the actions sent before it. */
  async writeInterestProfile(boardId: string, text: string): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    return this.recordInOrder(() => writeConfinedFile(boardFolder, [], INTEREST_PROFILE_FILE, text).then(() => {}));
  }

  /** Keeps the agent program, model and effort level the user chose in the picker for the board's next runs. */
  async writeAgentProgramChoice(boardId: string, choice: AgentProgramChoice): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    const choiceText = JSON.stringify(copyAgentProgramChoice(choice), null, 2) + "\n";
    return this.recordInOrder(() => writeAppStateText(boardFolder, AGENT_PROGRAM_CHOICE_FILE, choiceText, this.appDataFolder));
  }

  /**
   * Creates a user-authored custom panel inside the board's confined `cards/` folder, atomically writing
   * `<id>.html` then `<id>.json`, recording their content hashes in app-private state, and prepending `<id>`
   * to `card-order.json`. Returns the new card id.
   */
  async createUserCard(boardId: string, request: CreateUserCardRequest): Promise<string> {
    const prepared = prepareUserCard(request);
    const boardFolder = await this.boardFolder(boardId);
    let createdCardId = "";
    await this.recordInOrder(async () => {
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
          const hashes = await readAppUserCardHashes(boardFolder, this.appDataFolder);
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
      const currentOrder = (await readCardIdList(boardFolder, CARD_ORDER_FILE)) ?? [];
      const nextOrder = [cardId, ...currentOrder.filter((id) => id !== cardId)];
      await writeConfinedFile(boardFolder, [], CARD_ORDER_FILE, JSON.stringify(nextOrder, null, 2) + "\n");
      createdCardId = cardId;
    });
    return createdCardId;
  }

  /** Refreshes agent-readable board-folder mirrors from app-private authoritative state before a run starts. */
  async syncMirrorsBeforeRun(boardFolder: string): Promise<void> {
    const appDataFolder = this.appDataFolder;
    if (appDataFolder === undefined) return;
    await this.recordInOrder(async () => {
      const removed = await readRemovedCards(boardFolder, appDataFolder);
      if (removed.length > 0 || (await hasAppStateFile(boardFolder, REMOVED_CARDS_FILE, appDataFolder))) {
        await writeConfinedFile(boardFolder, [], REMOVED_CARDS_FILE, JSON.stringify(removed, null, 2) + "\n").catch(() => {});
      }
      const demoted = await readDemotedCards(boardFolder, appDataFolder);
      if (demoted.length > 0 || (await hasAppStateFile(boardFolder, DEMOTED_CARDS_FILE, appDataFolder))) {
        await writeConfinedFile(boardFolder, [], DEMOTED_CARDS_FILE, JSON.stringify(demoted, null, 2) + "\n").catch(() => {});
      }
      const hashes = await readAppUserCardHashes(boardFolder, appDataFolder);
      if (Object.keys(hashes).length > 0 || (await hasAppStateFile(boardFolder, USER_CARDS_FILE, appDataFolder))) {
        await writeConfinedFile(boardFolder, [], USER_CARDS_FILE, JSON.stringify(Object.keys(hashes), null, 2) + "\n").catch(() => {});
      }
      if (await hasAppStateFile(boardFolder, INTERACTION_LOG_FILE, appDataFolder)) {
        const logText = await readInteractionLog(boardFolder, appDataFolder);
        if (logText !== "") {
          await writeConfinedFile(boardFolder, [], INTERACTION_LOG_FILE, logText).catch(() => {});
        }
      }
    });
  }

  private async initializeAuthoritativeState(boardFolder: string): Promise<void> {
    if (this.appDataFolder === undefined) return;
    await writeAppStatePrivateOnly(boardFolder, REMOVED_CARDS_FILE, "[]\n", this.appDataFolder);
    await writeAppStatePrivateOnly(boardFolder, DEMOTED_CARDS_FILE, "[]\n", this.appDataFolder);
    await writeAppStatePrivateOnly(boardFolder, USER_CARDS_FILE, "{}\n", this.appDataFolder);
    await writeAppStatePrivateOnly(boardFolder, INTERACTION_LOG_FILE, "", this.appDataFolder);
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
  updateCardOrderForTargetedRun(boardFolder: string, update: TargetedCardOrderUpdate): Promise<void> {
    return this.recordInOrder(async () => {
      const validOutputs = [...new Set(update.outputCardIds.filter(isValidCardId))];
      if (validOutputs.length === 0 && !update.targetRemoved) return;
      const existingOrder =
        (await readCardIdList(boardFolder, CARD_ORDER_FILE)) ?? (await readCardContextWithHashes(boardFolder, this.appDataFolder)).context.cardIds;
      const outputSet = new Set(validOutputs);
      const targetId = update.targetCardId;
      let nextOrder: string[];
      if (targetId !== undefined && existingOrder.includes(targetId)) {
        nextOrder = [];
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
      } else {
        const missingOutputs = validOutputs.filter((id) => !existingOrder.includes(id));
        const rest = existingOrder.filter((id) => !(update.targetRemoved && id === targetId));
        nextOrder = [...missingOutputs, ...rest];
      }
      await writeConfinedFile(boardFolder, [], CARD_ORDER_FILE, JSON.stringify(nextOrder, null, 2) + "\n");
    });
  }

  /** Atomically records the completion outcome of a targeted analysis-result run. */
  recordTargetedAnalysisOutcome(boardFolder: string, cardId: string, outcome: TargetedAnalysisOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.analyses[cardId];
      if (existing !== undefined && existing.lineNumber > outcome.lineNumber) return;
      outcomes.analyses[cardId] = outcome;
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Atomically records the completion outcome of a targeted remake-card run. */
  recordTargetedRemakeOutcome(boardFolder: string, cardId: string, outcome: TargetedRemakeOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.remakes[cardId];
      if (existing !== undefined && existing.lineNumber > outcome.lineNumber) return;
      outcomes.remakes[cardId] = outcome;
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
    });
  }

  /** Atomically records the completion outcome of a targeted web-search run. */
  recordTargetedWebSearchOutcome(boardFolder: string, runId: string, outcome: TargetedWebSearchOutcome): Promise<void> {
    return this.recordInOrder(async () => {
      if (!isValidCardId(runId)) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      const existing = outcomes.webSearches[runId];
      if (existing !== undefined && existing.lineNumber > outcome.lineNumber) return;
      outcomes.webSearches[runId] = outcome;
      await writeTargetedOutcomes(boardFolder, outcomes, this.appDataFolder);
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
async function copySources(boardFolder: string, sourcePaths: string[], appDataFolder?: string): Promise<void> {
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
    for (const [index, sourcePath] of sourcePaths.entries()) {
      await putIntoSources(copyPaths[index]!, sourcesFolder, path.basename(sourcePath), isPrivateStaging);
    }
  } finally {
    await rm(copyFolder, { recursive: true, force: true });
  }
}

/**
 * Puts the copied file into the verified real sources folder under its own name, or with the first number
 * that makes the name free, as "paper 2.pdf"; neither a link nor an exclusive copy replaces an existing
 * file, so no source is overwritten. Returns the saved file name.
 */
async function putIntoSources(copyPath: string, sourcesFolder: string, fileName: string, isPrivateStaging: boolean): Promise<string> {
  for (let copy = 1; ; copy++) {
    const targetName = makeSourceName(fileName, copy);
    if ((await realpath(sourcesFolder)) !== sourcesFolder) {
      throw new NotARealFolder(`"${sourcesFolder}" changed while adding sources.`);
    }
    try {
      await placeFile(copyPath, path.join(sourcesFolder, targetName), isPrivateStaging);
      return targetName;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
  }
}

/**
 * Places a staged file at `newPath` without ever overwriting an existing file or following a symlink.
 * Uses `link()` only when `filePath` lives in an app-private staging folder; otherwise (or across volumes
 * / filesystems without hard links) copies bytes through an exclusive `O_CREAT | O_EXCL | O_NOFOLLOW` handle.
 */
async function placeFile(filePath: string, newPath: string, isPrivateStaging: boolean): Promise<void> {
  if (isPrivateStaging) {
    try {
      await link(filePath, newPath);
      return;
    } catch (error) {
      if (!hasErrorCode(error, "EXDEV", "ENOTSUP", "EPERM")) throw error;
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
): Promise<{ cards: CardView[]; titles: Map<string, string> }> {
  const { context, userCardHashes } = await readCardContextWithHashes(boardFolder, appDataFolder);
  const cardIds = context.cardIds;
  const order = (await readCardIdList(boardFolder, CARD_ORDER_FILE)) ?? [];
  const cardsBeforeLastRun = await readCardIdList(boardFolder, CARDS_BEFORE_LAST_RUN_FILE);
  const logText = await readInteractionLog(boardFolder, appDataFolder);
  const { pinnedCardIds, thumbsUpCardIds } = findPinnedAndThumbsUpCards(logText, boardFolder);
  const removedCardIds = await readRemovedCards(boardFolder, appDataFolder);
  const demotedCardIds = await readDemotedCards(boardFolder, appDataFolder);
  const cardIdSet = new Set(cardIds);
  const pinnedSet = new Set(pinnedCardIds);
  const activeDemotedIds = demotedCardIds.filter((cardId) => cardIdSet.has(cardId) && !pinnedSet.has(cardId));
  const demotedSet = new Set(activeDemotedIds);
  const normalIds = [...order, ...cardIds].filter((cardId) => cardIdSet.has(cardId) && !pinnedSet.has(cardId) && !demotedSet.has(cardId));
  const orderedIds = new Set([...pinnedCardIds.filter((cardId) => cardIdSet.has(cardId)), ...normalIds, ...activeDemotedIds]);

  const shownEntries: { cardId: string; card: ShownCard }[] = [];
  for (const cardId of orderedIds) {
    const card = await readShownCard(boardFolder, cardId, removedCardIds, context, userCardHashes);
    if (card !== undefined) shownEntries.push({ cardId, card });
  }
  const durableStates = await readDurableAnalysisStates(
    boardFolder,
    new Set(shownEntries.map((entry) => entry.cardId)),
    activeTargetedAnalysisCardIds,
    appDataFolder,
  );
  const remakingCardIds = activeTargetedRemakeCardIds;

  const cards: CardView[] = [];
  const titles = new Map<string, string>();
  let demotedOrder = 0;
  for (const { cardId, card } of shownEntries) {
    if (card.title !== undefined) titles.set(cardId, card.title);
    const suggestion = readSuggestionInfo(card.record, analysisStates.get(cardId), durableStates.get(cardId));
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
    });
  }
  return { cards, titles };
}

function buildActiveProcesses(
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
      title: "Board update",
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
      status: targeted.progress,
      startedAt: targeted.startedAt,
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
): SuggestionCardInfo | undefined {
  const fields = readCardRecordFields(record);
  if (fields.kind !== "suggestion") return undefined;
  if (fields.link !== undefined) return { kind: "paper", link: fields.link };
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
): Promise<{ context: CardContext; userCardHashes: UserCardHashMap | undefined }> {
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
  return { context: { sourcesFolder, sourceNames, cardIds, userCardIds }, userCardHashes };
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
    ? { width: width!, version: finalCheck.version!, ...(finalCheck.htmlCheck.title === undefined ? {} : { title: finalCheck.htmlCheck.title }), record }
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
  const check: CardFileCheck = {
    stamp,
    version: isComplete ? hashBuffer.toString("base64url") : undefined,
    htmlSha256: hashBuffer.toString("hex"),
    isComplete,
    htmlCheck: isComplete
      ? inspectCardHtml(html, { checkUserCard })
      : { leadPicture: undefined, widthText: undefined, figureStyleProblem: undefined },
    lastProblem: known?.lastProblem,
  };
  cardFileChecks.set(verifiedPath, check);
  return check;
}

/**
 * Returns the stamps of the card order, the interest profile, the file of cards to bring back and every
 * file in the cards folder, as one text.
 */
async function readRunFilesState(boardFolder: string): Promise<string> {
  const cardsFolder = await verifyConfinedPath(boardFolder, CARDS_FOLDER);
  const cardFileNames = cardsFolder === undefined ? [] : (await readdir(cardsFolder).catch(() => [])).sort();
  const filePaths = [
    path.join(boardFolder, CARD_ORDER_FILE),
    path.join(boardFolder, INTEREST_PROFILE_FILE),
    path.join(boardFolder, CARDS_TO_BRING_BACK_FILE),
    ...(cardsFolder === undefined ? [] : cardFileNames.map((name) => path.join(cardsFolder, name))),
  ];
  const stamps = await Promise.all(filePaths.map(async (filePath) => `${filePath} ${(await readFileStamp(filePath)) ?? "missing"}`));
  return stamps.join("\n");
}

/**
 * Returns the size, change times and inode of a regular non-symlink file, which change when the file is
 * written or replaced; undefined when missing, symlinked, or not a regular file.
 */
async function readFileStamp(filePath: string): Promise<string | undefined> {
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

/**
 * Reads app-owned durable outcomes of completed targeted runs without following symlinks.
 * Missing, symlinked, or malformed files fail closed to empty maps.
 */
export async function readTargetedOutcomes(boardFolder: string, appDataFolder?: string): Promise<TargetedOutcomes> {
  const empty: TargetedOutcomes = { analyses: {}, remakes: {}, webSearches: {} };
  const text = await readAppStateText(boardFolder, TARGETED_OUTCOMES_FILE, MAX_METADATA_BYTES, appDataFolder);
  if (text === undefined) return empty;
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return empty;
  const analyses: Record<string, TargetedAnalysisOutcome> = {};
  if (isJsonObject(parsed.analyses)) {
    for (const [cardId, raw] of Object.entries(parsed.analyses)) {
      if (!isValidCardId(cardId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (typeof raw.succeeded !== "boolean") continue;
      const reason = typeof raw.reason === "string" && raw.reason.trim() !== "" ? raw.reason.trim() : undefined;
      analyses[cardId] = { lineNumber: raw.lineNumber, succeeded: raw.succeeded, ...(reason === undefined ? {} : { reason }) };
    }
  }
  const remakes: Record<string, TargetedRemakeOutcome> = {};
  if (isJsonObject(parsed.remakes)) {
    for (const [cardId, raw] of Object.entries(parsed.remakes)) {
      if (!isValidCardId(cardId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      remakes[cardId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
    }
  }
  const webSearches: Record<string, TargetedWebSearchOutcome> = {};
  if (isJsonObject(parsed.webSearches)) {
    for (const [runId, raw] of Object.entries(parsed.webSearches)) {
      if (!isValidCardId(runId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      webSearches[runId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
    }
  }
  return { analyses, remakes, webSearches };
}

async function writeTargetedOutcomes(boardFolder: string, outcomes: TargetedOutcomes, appDataFolder?: string): Promise<void> {
  await writeAppStateText(boardFolder, TARGETED_OUTCOMES_FILE, JSON.stringify(outcomes, null, 2) + "\n", appDataFolder);
}

/**
 * Reads the server-owned list of user-added card ids without ever following symlinks.
 * When `appDataFolder` is provided, only cards recorded in app-private state are returned so agents
 * cannot forge `"Added by you"` panels by rewriting `<board>/user-cards.json`.
 */
async function readUserCards(boardFolder: string, appDataFolder?: string): Promise<string[]> {
  if (appDataFolder !== undefined) {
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

async function appBoardStateFolder(boardFolder: string, appDataFolder: string): Promise<string> {
  const realBoard = await realpath(boardFolder).catch(() => path.resolve(boardFolder));
  const boardKey = createHash("sha256").update(realBoard).digest("hex").slice(0, 32);
  return path.join(appDataFolder, APP_STATE_FOLDER, boardKey);
}

async function hasAppStateFile(boardFolder: string, fileName: string, appDataFolder: string): Promise<boolean> {
  const stateDir = await appBoardStateFolder(boardFolder, appDataFolder);
  const info = await lstat(path.join(stateDir, fileName)).catch(() => undefined);
  return info !== undefined && !info.isSymbolicLink() && info.isFile();
}

async function readAppStateText(
  boardFolder: string,
  fileName: string,
  maxBytes: number,
  appDataFolder?: string,
): Promise<string | undefined> {
  if (appDataFolder !== undefined) {
    const stateDir = await appBoardStateFolder(boardFolder, appDataFolder);
    const privateText = await readConfinedTextFile(stateDir, [fileName], maxBytes);
    if (privateText !== undefined) return privateText;
  }
  return await readConfinedTextFile(boardFolder, [fileName], maxBytes);
}

async function writeAppStatePrivateOnly(
  boardFolder: string,
  fileName: string,
  content: string,
  appDataFolder: string,
): Promise<void> {
  const stateDir = await appBoardStateFolder(boardFolder, appDataFolder);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeConfinedFile(stateDir, [], fileName, content, 0o600);
}

async function writeAppStateText(
  boardFolder: string,
  fileName: string,
  content: string,
  appDataFolder?: string,
): Promise<void> {
  if (appDataFolder !== undefined) {
    await writeAppStatePrivateOnly(boardFolder, fileName, content, appDataFolder);
    // Keep the board-folder mirror up to date for agents; ignore tampering errors on the mirror so app state never breaks.
    await writeConfinedFile(boardFolder, [], fileName, content).catch((error: unknown) => {
      console.warn(`Updating board mirror ${fileName} in "${boardFolder}" failed:`, error);
    });
    return;
  }
  await writeConfinedFile(boardFolder, [], fileName, content);
}

async function readAppUserCardHashes(boardFolder: string, appDataFolder: string): Promise<UserCardHashMap> {
  const stateDir = await appBoardStateFolder(boardFolder, appDataFolder);
  const text = await readConfinedTextFile(stateDir, [USER_CARDS_FILE], MAX_METADATA_BYTES);
  if (text === undefined) return {};
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) return {};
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

async function writeAppUserCardHashes(
  boardFolder: string,
  hashes: UserCardHashMap,
  appDataFolder: string,
): Promise<void> {
  await writeAppStatePrivateOnly(boardFolder, USER_CARDS_FILE, JSON.stringify(hashes, null, 2) + "\n", appDataFolder);
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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
  if (segments.length === 0 || !segments.every(isSafePathSegment)) return undefined;
  const realRoot = await realpath(rootFolder).catch(() => undefined);
  if (realRoot === undefined) return undefined;
  let current = realRoot;
  for (let index = 0; index < segments.length - 1; index++) {
    const next = path.join(current, segments[index]!);
    const stats = await lstat(next).catch(() => undefined);
    if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
    const resolved = await realpath(next).catch(() => undefined);
    if (resolved !== next) return undefined;
    current = resolved;
  }
  const targetPath = path.join(current, segments.at(-1)!);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) return undefined;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, stats.size + 1));
    for (;;) {
      const buffer = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return undefined;
      chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } catch (error) {
    if (isMissingFileError(error) || hasErrorCode(error, "ELOOP", "EISDIR", "ENOTDIR", "ENXIO", "EAGAIN", "EACCES", "EPERM")) {
      return undefined;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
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
 * `realpath(rootFolder)`, verifying every ancestor after creation and returning the resolved directory path.
 */
export async function ensureConfinedFolder(rootFolder: string, segments: readonly string[]): Promise<string> {
  let current = await realpath(rootFolder);
  const rootStats = await lstat(current);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new NotARealFolder(`"${rootFolder}" is not a real folder, so it is not used.`);
  }
  for (const segment of segments) {
    if (!isSafePathSegment(segment)) throw new NotARealFolder(`"${segment}" is not a valid folder name.`);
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
  const realRoot = await realpath(rootFolder).catch(() => undefined);
  if (realRoot === undefined) return undefined;
  const segments = relativePath.split("/");
  let current = realRoot;
  for (let index = 0; index < segments.length; index++) {
    const next = path.join(current, segments[index]!);
    const stats = await lstat(next).catch(() => undefined);
    if (stats === undefined || stats.isSymbolicLink()) return undefined;
    if (index < segments.length - 1 && !stats.isDirectory()) return undefined;
    const resolved = await realpath(next).catch(() => undefined);
    if (resolved !== next) return undefined;
    current = resolved;
  }
  return current;
}

/**
 * Atomically writes `fileName` inside `folderSegments` under `rootFolder`, re-verifying every ancestor
 * folder at write and publish time and opening the temporary file with O_CREAT | O_EXCL | O_NOFOLLOW.
 */
export async function writeConfinedFile(
  rootFolder: string,
  folderSegments: readonly string[],
  fileName: string,
  text: string,
  mode = 0o644,
): Promise<string> {
  if (!isSafePathSegment(fileName)) throw new NotARealFolder(`"${fileName}" is not a valid file name.`);
  const dir = await ensureConfinedFolder(rootFolder, folderSegments);
  const tmpName = `${fileName}.${process.pid}.${randomBytes(6).toString("hex")}${APP_TEMPORARY_EXTENSION}`;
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
    const verifiedDir = await ensureConfinedFolder(rootFolder, folderSegments);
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

/**
 * Safely removes a directory tree inside `rootFolder`: when `appDataFolder` is given on the same volume,
 * atomically renames the target into an app-private `0o700` quarantine folder before recursive deletion so a
 * concurrent agent cannot swap a subdirectory for a symlink during traversal.
 */
export async function removeConfinedTree(
  rootFolder: string,
  folderSegments: readonly string[],
  appDataFolder?: string,
): Promise<void> {
  if (folderSegments.length === 0 || !folderSegments.every(isSafePathSegment)) return;
  const targetPath = await verifyConfinedPath(rootFolder, folderSegments.join("/"));
  if (targetPath === undefined) return;
  const stats = await lstat(targetPath).catch(() => undefined);
  if (stats === undefined) return;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await unlink(targetPath).catch(() => {});
    return;
  }
  if (appDataFolder !== undefined) {
    const quarantined = await moveToQuarantine(targetPath, appDataFolder);
    if (quarantined !== undefined) {
      await rm(quarantined, { recursive: true, force: true }).catch(() => {});
      return;
    }
  }
  await clearDirectoryNoFollow(targetPath);
  await rmdir(targetPath).catch(() => {});
}

/** Safely removes all entries inside a confined folder without ever following symlinks or racing recursive deletes. */
export async function clearConfinedFolder(
  rootFolder: string,
  folderSegments: readonly string[],
  appDataFolder?: string,
): Promise<void> {
  if (folderSegments.length > 0 && appDataFolder !== undefined) {
    const parentDir = await ensureConfinedFolder(rootFolder, folderSegments.slice(0, -1));
    const leaf = folderSegments.at(-1)!;
    if (!isSafePathSegment(leaf)) throw new NotARealFolder(`"${leaf}" is not a valid folder name.`);
    const targetPath = path.join(parentDir, leaf);
    const existing = await lstat(targetPath).catch(() => undefined);
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new NotARealFolder(`"${targetPath}" is not a real folder, so it is not used.`);
      }
      if ((await realpath(targetPath)) !== targetPath) {
        throw new NotARealFolder(`"${targetPath}" resolves outside "${parentDir}", so it is not used.`);
      }
      const quarantined = await moveToQuarantine(targetPath, appDataFolder);
      if (quarantined !== undefined) {
        await mkdir(targetPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        await rm(quarantined, { recursive: true, force: true }).catch(() => {});
        await ensureConfinedFolder(rootFolder, folderSegments);
        return;
      }
    }
  }
  const dir = await ensureConfinedFolder(rootFolder, folderSegments);
  await clearDirectoryNoFollow(dir);
}

async function moveToQuarantine(targetPath: string, appDataFolder: string): Promise<string | undefined> {
  const quarantineRoot = path.join(appDataFolder, APP_QUARANTINE_FOLDER);
  await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
  const quarantinedPath = path.join(quarantineRoot, `q-${process.pid}-${randomBytes(8).toString("hex")}`);
  try {
    await rename(targetPath, quarantinedPath);
    return quarantinedPath;
  } catch (error) {
    if (hasErrorCode(error, "EXDEV", "ENOENT")) return undefined;
    throw error;
  }
}

async function clearDirectoryNoFollow(dir: string): Promise<void> {
  if ((await realpath(dir)) !== dir) {
    throw new NotARealFolder(`"${dir}" changed while clearing.`);
  }
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    const stats = await lstat(entryPath).catch(() => undefined);
    if (stats === undefined) continue;
    if ((await realpath(dir)) !== dir) {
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

/** Lists all regular files inside a confined folder (relative to `rootFolder`), skipping any symlinks and verifying confinement at every step. */
export async function listConfinedFiles(
  rootFolder: string,
  folderSegments: readonly string[],
  excludeRootNames: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const realRoot = await realpath(rootFolder);
  const dir = await ensureConfinedFolder(rootFolder, folderSegments);
  const files: string[] = [];
  async function walk(currentDir: string, isRoot: boolean): Promise<void> {
    if ((await realpath(currentDir)) !== currentDir) {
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
  return segment !== "" && segment !== "." && segment !== ".." && !/[/\\]/.test(segment);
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

async function readInteractionLog(boardFolder: string, appDataFolder?: string): Promise<string> {
  return (await readAppStateText(boardFolder, INTERACTION_LOG_FILE, MAX_INTERACTION_LOG_BYTES, appDataFolder)) ?? "";
}

/** Appends one line safely using O_NOFOLLOW + regular-file verification (never following planted symlinks). */
async function appendConfinedLine(dirPath: string, fileName: string, chunk: string, mode = 0o644): Promise<void> {
  const realDir = await realpath(dirPath);
  const targetPath = path.join(realDir, fileName);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      targetPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      mode,
    );
    const stats = await handle.stat();
    if (!stats.isFile() || (await realpath(realDir)) !== realDir) {
      throw new NotARealFolder(`"${targetPath}" is not a real file inside "${dirPath}".`);
    }
    await handle.writeFile(chunk, "utf8");
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Appends one line to the log of interactions, whose text now is `logText`. */
async function appendToInteractionLog(
  boardFolder: string,
  logText: string,
  interaction:
    | CardInteraction
    | SendToEndInteraction
    | RemakeCardInteraction
    | WebSearchInteraction
    | PromptInteraction
    | AnalysisFinishedInteraction,
  appDataFolder?: string,
): Promise<void> {
  // A last line without a line break, from an interrupted write or an edit by hand, keeps its own line.
  const lineBreak = logText === "" || logText.endsWith("\n") ? "" : "\n";
  const line = lineBreak + JSON.stringify(interaction) + "\n";
  if (appDataFolder !== undefined) {
    const stateDir = await appBoardStateFolder(boardFolder, appDataFolder);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const hasPrivate = await hasAppStateFile(boardFolder, INTERACTION_LOG_FILE, appDataFolder);
    if (!hasPrivate && logText !== "") {
      await writeConfinedFile(stateDir, [], INTERACTION_LOG_FILE, logText + line, 0o600);
    } else {
      await appendConfinedLine(stateDir, INTERACTION_LOG_FILE, line, 0o600);
    }
    // Mirror safely into the board folder for agents without ever following a planted symlink.
    await appendConfinedLine(boardFolder, INTERACTION_LOG_FILE, line, 0o644).catch(async () => {
      await writeConfinedFile(boardFolder, [], INTERACTION_LOG_FILE, logText + line).catch((error: unknown) => {
        console.warn(`Updating board mirror ${INTERACTION_LOG_FILE} in "${boardFolder}" failed:`, error);
      });
    });
    return;
  }
  await appendConfinedLine(boardFolder, INTERACTION_LOG_FILE, line, 0o644);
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
  if (typeof board !== "object" || board === null || !("name" in board) || !("createdAt" in board)) return undefined;
  if (typeof board.name !== "string" || typeof board.createdAt !== "string") return undefined;
  return { name: board.name, createdAt: board.createdAt };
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
