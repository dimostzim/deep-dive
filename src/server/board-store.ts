// The board folder format. A board is one folder; everything the app knows about a board is read
// from that folder, so a board survives a restart and can be copied without the app.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { registerVerifiedRunLog } from "../agent-programs/warm-session.ts";
import {
  CARD_WIDTHS,
  type ActiveProcessReport,
  type AgentProgramChoice,
  type BoardReport,
  type BoardSummary,
  type CardAction,
  type CardOfEarlierAnswer,
  type FindingOnRemadeCards,
  type CardView,
  type CardWidth,
  type CreateBoardRequest,
  type CreateUserCardRequest,
  type DirectionCardInfo,
  type ExportJobOutcome,
  type HiddenPinnedCard,
  type MemoryFileRequest,
  type MemoryVersion,
  type MemoryVersionCause,
  type NamedCard,
  type PromptHistoryItem,
  type QuestionCardInfo,
  type QueuedJobReport,
  type RedoResult,
  type RemadeCard,
  type RunReport,
  type SuggestionCardInfo,
  type TargetedRunReport,
} from "../shared/api.ts";
import {
  findLongQuestionProblem,
  findSourcePage,
  isCardKind,
  isPdfFileName,
  listCardSources,
  parseHttpUrl,
  readCardRecordFields,
  SOURCES_FOLDER,
  type CardKind,
  type CardRecordFields,
} from "../shared/card-record.ts";
import {
  FINDINGS_ARCHIVE_FILE,
  formatMemoryLine,
  markUserEdit,
  matchFindings,
  MEMORY_FILE_KINDS,
  MEMORY_FILE_NAMES,
  parseMemoryFile,
  type ClosedOpenQuestion,
  type MemoryFileKind,
  type MemoryLine,
  type StatedLineProposal,
} from "../shared/board-memory.ts";
import {
  describeUninspectedHtml,
  findCardProblem,
  hashCardRecord,
  inspectCardHtml,
  isStartUpQuestionCard,
  readDirectionResultLinks,
  type CardContext,
  type CardHtmlCheck,
} from "./card-checker.ts";
import {
  requireWorkerPython,
  runConfinedFsOp,
  runIsolatedProcess,
  runWrappedConfinedFsOp,
  WORKER_PYTHON_FLAGS,
  type ConfinedDirectoryEntry,
  type ConfinedReadResult,
} from "./confined-fs.ts";
import { applyStatedLineProposalWithinCaps, MemoryRewriteRejected, type MemoryCheckCards, type StatedLineProposalChange, type UserStatements } from "./memory-check.ts";
import { buildSandboxedCommand, SandboxUnavailableError } from "./python-environment.ts";
import {
  makeStartUpQuestionCards,
  nameStartUpQuestionCard,
  START_UP_QUESTION_CARD_ID_PREFIX,
  type StartUpAnswer,
  type StartUpQuestion,
} from "./start-up-questions.ts";
import { prepareUserCard } from "./user-card.ts";


export const BOARD_FILE = "board.json";
export { SOURCES_FOLDER };
export const CARDS_FOLDER = "cards";
export const CARD_ORDER_FILE = "card-order.json";
export const INTEREST_PROFILE_FILE = "interest-profile.md";
/** The findings note: what the board has established. Only board runs, rebuilds of the note from the cards and the user write it. */
export const FINDINGS_FILE = "findings.md";
/** The file of each kind of the board's memory. */
export const MEMORY_FILES: Record<MemoryFileKind, string> = { "interest-profile": INTEREST_PROFILE_FILE, findings: FINDINGS_FILE };
/** The action of the line of the log that records the user's edit of each file of the board's memory. */
const MEMORY_EDIT_ACTIONS = { "interest-profile": "edit-interest-profile", findings: "edit-findings" } as const satisfies Record<MemoryFileKind, string>;
export const INTERACTION_LOG_FILE = "interaction-log.jsonl";
export const REMOVED_CARDS_FILE = "removed-cards.json";
/**
 * App-private: the cards of runs of analysis plans that are not shown, as {"prefixes": [...], "cardIds": [...]}; an
 * older board's JSON list holds prefixes only. A run's card id prefix is added when it starts and taken out only when
 * it reports that it succeeded, so the cards of a run that failed, was stopped or never reported how it ended stay off
 * the board, out of More results and out of the export. A run that did not succeed adds by id the new cards it wrote
 * under other ids, and a board folder brought into the app adds those of the failed and stopped runs it carries.
 */
const WITHHELD_ANALYSIS_CARDS_FILE = "withheld-analysis-cards.json";
/** App-private: the kind of each removed card, by card id, as its card record gave it when the card was removed. */
const REMOVED_CARD_KINDS_FILE = "removed-card-kinds.json";
/** The ids of custom panels added directly by the user; written only by the server. */
export const USER_CARDS_FILE = "user-cards.json";
/** App-owned ordered list of card ids the user set aside, which the window shows under Set aside, without deleting them. */
export const DEMOTED_CARDS_FILE = "demoted-cards.json";
/**
 * App-owned: the candidate cards, new extracted, computed and insight cards that runs made, as
 * {"waiting": [card ids], "notChosen": [card ids], "shownOnBoard": [card ids]} (see CandidateCards). Cards made before
 * the app kept it are in none of the lists.
 */
export const CANDIDATE_CARDS_FILE = "candidate-cards.json";
/**
 * Written by the agent program: its choice of the prominent cards among the candidates, as {"prominent": [card ids]}; a
 * prompt run may add "promptParts" and "namedCards". A board run writes it in the board folder, a prompt run in its own
 * work folder.
 */
export const PROMINENT_CARDS_FILE = "prominent-cards.json";
/** The most candidates one choice makes prominent; a prompt that asks for several things may get one per part. */
export const MAX_PROMINENT_CARDS = 3;
/** The kinds of cards that are candidates: the cards that hold a result. */
const CANDIDATE_CARD_KINDS: readonly CardKind[] = ["extracted", "computed", "insight"];
/** App-owned record of completed targeted subagent runs (analysis conversions and card remakes) per board. */
export const TARGETED_OUTCOMES_FILE = "targeted-outcomes.json";
/** App-private mapping from paper suggestion card id to the source file names added from it. */
export const SUGGESTION_SOURCES_FILE = "suggestion-sources.json";
/** App-private digests of the sources' contents and of the sources each card was made from; see SourceDigests. */
export const SOURCE_DIGESTS_FILE = "source-digests.json";
/** App-private: the direction and question cards on the board before the card checker asked for their evidence; see CardContext.cardsBeforeEvidenceRules. */
export const CARDS_BEFORE_EVIDENCE_RULES_FILE = "cards-before-evidence-rules.json";
/** App-private: the insight, direction and question cards on the board before the card checker followed their cards to results; see CardContext.cardsBeforeResultRules. */
export const CARDS_BEFORE_RESULT_RULES_FILE = "cards-before-result-rules.json";
/** App-private: the question cards on the board before the card checker asked for short questions; see CardContext.cardsBeforeShortQuestionRules. */
export const CARDS_BEFORE_SHORT_QUESTION_RULES_FILE = "cards-before-short-question-rules.json";
/**
 * App-private: the direction cards the board has shown, as {"current": card id or null, "versions": {card id: hash of
 * its card record}}; the current one is the one whose card record the board showed last.
 */
const DIRECTION_CARDS_FILE = "direction-cards.json";
/** App-private: when the user last left the board or dismissed what changed since the last visit, as {"time": "<ISO date>"}; missing until then. */
const LAST_VISIT_FILE = "last-visit.json";
/** App-private: the start-up question cards the app wrote; see CardContext.startUpQuestionCards. */
export const START_UP_QUESTION_CARDS_FILE = "start-up-question-cards.json";
/** The cards shown when the last run started; the cards shown now that it does not list are New. */
export const CARDS_BEFORE_LAST_RUN_FILE = "cards-before-last-run.json";
/** What the last run reported at its end, as plain text, one sentence per line; missing when it reported nothing. */
export const END_OF_RUN_MESSAGE_FILE = "end-of-run-message.txt";
/**
 * The board runs, web searches and prompts that ended well without a new card since the last one started, as plain text,
 * one sentence per line, such as "Update board: nothing new qualified."; missing when there were none.
 */
export const NOTHING_QUALIFIED_FILE = "nothing-qualified.txt";
/**
 * The cards that prompts named as answers since the last board run, web search or prompt started, as a JSON list of
 * {"prompt", "cardId", "sentence"}; missing when there were none.
 */
export const NAMED_CARDS_FILE = "named-cards.json";
/** App-owned: what the runs of Redo these did since the last board run started, as a JSON list of StoredRedoResult. */
const REDO_RESULTS_FILE = "redo-results.json";
/**
 * How many lines the log of interactions had, and which sources the board had, when the last run that
 * finished, neither stopped nor failed, took the board, as {"interactionLogLines": 12, "sources": ["paper.pdf"]};
 * the lines and sources after them are new to the next run. An interest profile update that finished after
 * that run, or a rewrite of the interest profile that the app discarded, adds "interestProfileLines"; a rewrite of the
 * findings note that the app discarded adds "findingsLines".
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
/**
 * In a board's app-private state: how many lines the log of interactions had when the first analysis run of the new
 * board took it, as {"startUpAnswersLines": 4}; the start-up answers on those lines are the ones the run was given.
 */
const FIRST_ANALYSIS_RUN_FILE = "first-analysis-run.json";
/**
 * In a board's app-private state: the start-up questions of a new board from when they appear until they are made into
 * question cards, and, while its window waits for answers, what its first analysis run starts with, so that the wait
 * goes on, or the questions become question cards, after the app starts again; null once they are question cards.
 */
const START_UP_WAIT_FILE = "start-up-wait.json";
/**
 * In a board's app-private state: while the app puts a remade card in the place of its card, after Remake or Redo
 * these, the card file, card record and source versions of the card before, so that a replacement the app did not
 * finish is put back; null once the replacement is checked and recorded, or put back.
 */
const CARD_REPLACEMENT_FILE = "card-replacement.json";
/**
 * In a board's app-private state: the user's choices of Redo these or Keep them about the cards made with the earlier
 * answer, as a JSON list of EarlierAnswerChoiceRecord.
 */
const EARLIER_ANSWER_CHOICES_FILE = "earlier-answer-choices.json";
/**
 * In a board's app-private state: the shown insight and direction cards, and the findings, that rest on a card that
 * Remake or Redo these remade since they were written, as {"cards": {<card id>: [RemadeCardRecord]}, "findings":
 * {<finding>: [RemadeCardRecord]}}.
 */
const REMADE_CARD_MARKS_FILE = "remade-card-marks.json";
/** The agent program, model and effort level that the user chose in the picker; missing until the user chooses. */
export const AGENT_PROGRAM_CHOICE_FILE = "agent-program-choice.json";
/** One file per run, holding what the agent program printed during the run. */
export const RUN_LOGS_FOLDER = "run-logs";
/** The agent program's working files, such as rendered pages. */
export const WORK_FOLDER = "work";
/** Working folder of the analyses: one subfolder per spec with its runs, and the analyses index; earlier versions kept the outputs of an analysis suggestion card in a subfolder named after its card id. */
export const ANALYSES_WORK_FOLDER = `${WORK_FOLDER}/analyses`;
/** In the folder of an analysis plan under ANALYSES_WORK_FOLDER: one folder per run of it. */
export const SPEC_RUNS_FOLDER_NAME = "runs";
/** In a run folder: a copy of the app's private record of the run, written when the run ends. */
export const SPEC_RUN_MANIFEST_FILE = "manifest.json";
/** Folder of the specs that wait in the Jobs queue, one `<spec-id>.md` file per spec. */
export const JOBS_WORK_FOLDER = `${WORK_FOLDER}/jobs`;
const CARD_FILE_EXTENSION = ".html";
/** Added to the name of a file the app writes whole, while it is written. */
const APP_TEMPORARY_EXTENSION = ".app-tmp";
const CARD_RECORD_EXTENSION = ".json";
const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A card file is complete when it ends with its closing html tag; one still being written does not. */
const CARD_FILE_END_PATTERN = /<\/html>\s*$/i;
// This leaves room in the Mac's 255 bytes for the number added to a repeated name.
const MAX_FOLDER_NAME_BYTES = 200;
const APP_STATE_FOLDER = "board-state";
const APP_STATE_INDEX_FILE = "folder-index.json";
const APP_STATE_INIT_MARKER = ".initialized";
/** In a board's app-private state: one record per ended run of a spec, `<spec-id>.<run-id>.json`, owned by the job store. */
export const SPEC_RUNS_STATE_FOLDER = "spec-runs";
/** In a board's app-private state: present once the board's spec runs are recorded only privately, so board-folder manifests are never imported again. */
export const SPEC_RUNS_MIGRATED_MARKER = "spec-runs-migrated";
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

interface UserCardHashEntry {
  htmlSha256: string;
  jsonSha256: string;
}

type UserCardHashMap = Record<string, UserCardHashEntry>;
type SuggestionSourcesMap = Record<string, string[]>;

/**
 * The digests (SHA-256 of the contents, in hex) that tie each card to the version of the sources it was made from. A
 * board made by an earlier version has none: its first read takes the digests of the sources and of the cards then.
 */
interface SourceDigests {
  /**
   * By file name in Unicode form NFC, every source the board has had, with the stamp of the file when its digest was
   * taken. A removed source keeps its entry, so that a file with other contents added later gets a fresh name.
   */
  sources: Record<string, { digest: string; stamp?: string }>;
  /**
   * By card id, the sources of each card when the card was first read, or when a run that made it again started, and
   * the answers that run was given. A later version keeps them: an edit of the card file or the card record is no new
   * analysis of its sources.
   */
  cards: Record<string, CardSourceDigests>;
}

/**
 * The version of a card, as `hashCardVersion` gives it, and the digest of each source it names when the card was made
 * from it: null for a source that was missing then.
 */
export interface CardSourceDigests {
  version: string;
  sources: Record<string, string | null>;
  /**
   * The answers that the run that made the card was given, as `SourceVersionsAtRunStart.answers` holds them; left out
   * when the run was given none, and on a card made before the app kept them.
   */
  answers?: Record<string, number>;
}

/** The SHA-256 of a card's record and of its card file together: a card made again with any change has a new version. */
export function hashCardVersion(recordText: string, htmlSha256: string): string {
  return sha256Text(`${htmlSha256}\n${recordText}`);
}

/** What a board read knows of the board around a card: what the card checker needs, and the versions of the sources. */
interface BoardCardContext extends CardContext {
  /** The digest of each file in the sources folder, by its name in Unicode form NFC; a file whose digest could not be taken is left out. */
  sourceDigests: ReadonlyMap<string, string>;
  /** The sources of each card as the board keeps them. */
  cardSourceDigests: Readonly<Record<string, CardSourceDigests>>;
  /** The cards read for the first time, or in a new version, in this read, with their sources; the read keeps them. */
  newCardSourceDigests: Map<string, CardSourceDigests>;
  /** Filled as the cards pass the check. */
  shownCardRecords: Map<string, CardRecordFields>;
}

/** The check of one card: the card when it is shown, or why it is not. */
type CardCheck =
  | { card: ShownCard; fileCheck: CardFileCheck }
  | {
      problem: string;
      /** Absent when the card file could not be read. */
      fileCheck?: CardFileCheck;
      /** The card is an insight, direction or question card, which may be shown once the cards it rests on are. */
      restsOnCards: boolean;
      /** Set when a source this version of the card was made from was removed, or is not that version any more. */
      isMadeFromChangedSource?: true;
      /** The cards its card record rests on; absent when the card record could not be read. */
      restsOn?: string[];
    };

/** What the check of every card of a board found. */
interface BoardCardChecks {
  context: BoardCardContext;
  hasVerifiedSourcesDir: boolean;
  removedCardIds: string[];
  shownCards: Map<string, ShownCard>;
  /** Each card file that the user did not remove and that is not shown, with why, and its title when its card file has one. */
  notShownCards: Map<string, { problem: string; title?: string }>;
  /** The cards not shown because a source they were made from was removed or replaced by another version, or because they rest on such a card. */
  sourceChangedCardIds: Set<string>;
}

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

/** What the app records with the first analysis run of a new board (see FIRST_ANALYSIS_RUN_FILE). */
export interface FirstAnalysisRun {
  startUpAnswersLines: number;
}

/**
 * What the app records from when the start-up questions of a new board appear until they are made into question cards
 * (see START_UP_WAIT_FILE).
 */
export interface StartUpWait {
  questions: StartUpQuestion[];
  /** The agent program, model and effort level of the start-up questions run, which the question cards name. */
  choice: AgentProgramChoice;
  /** What the source ingests could not read, which the first analysis run reports; missing until the source ingests have ended and the window waits for answers. */
  errorSentences?: string[];
  /** Missing, as `errorSentences` is, until the window waits for answers. */
  preserveCardsBeforeRun?: boolean;
  /** When the questions were asked, in milliseconds since 1970; missing in a record written before the app kept it. */
  askedAt?: number;
  /**
   * How many questions the app refused as too long and did not get again within the limits, counting those of a second
   * try of the start-up questions run that was going; missing in a record written before the app kept it, or when none.
   */
  leftOutQuestionCount?: number;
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
  /** How many lines of the log the findings note has learned from, when fewer than `interactionLogLines`: the app discarded the run's rewrite of the findings note. */
  findingsLines?: number;
}

/** A source the agent program could not read, with the reason, as the agent program writes it. */
export interface UnreadSource {
  source: string;
  reason: string;
}

/** What the agent program appends to the run's log, as one JSON line, for a question card that the answers, the findings or the interest profile have settled. */
export interface WithdrawnQuestion {
  /** The card id of the question card. */
  withdrawnQuestion: string;
  /** What settled it, in one line. */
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
  /** Why a shown direction card was shown without a link at the last board read; a warning is logged only when this changes. */
  lastLinkProblem: string | undefined;
}

/** By card file path; an entry is replaced when its card file changes. */
const cardFileChecks = new Map<string, CardFileCheck>();

/** A line of the log of interactions about one card. */
interface CardInteraction {
  time: string;
  action: CardAction;
  cardId: string;
  /** On a thumbs down of a question card, which declines it: its question, so that the board never shows it again. */
  question?: string;
  reason?: string;
  /** The user applied the reason across the board; see `AcrossBoardRequest`. */
  acrossBoard?: true;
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
  /** The user applied the reason across the board; see `AcrossBoardRequest`. */
  acrossBoard?: true;
}

/** A line of the log of interactions recording that the user asked to remake a card with feedback. */
interface RemakeCardInteraction {
  time: string;
  action: "remake-card";
  cardId: string;
  feedback: string;
  /** The user applied the feedback across the board; see `AcrossBoardRequest`. */
  acrossBoard?: true;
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
  /** The user applied the reason across the board. */
  acrossBoard: boolean;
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

/** An analysis suggestion card written by an earlier version, as its card file and card record give it; the app turns it into a spec. */
export interface AnalysisSuggestion {
  cardId: string;
  code: string;
  title?: string;
  reason?: string;
  packages?: string[];
}

/** A prompt in the log of interactions; `cardId` is the card it is about, if any. */
export interface Prompt {
  text: string;
  cardId: string | undefined;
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
  /** The cards that already existed and that the prompt named as answers, kept apart from the cards it made. */
  namedCards?: Pick<NamedCard, "cardId" | "sentence">[];
}

/** Outcome recorded when a targeted per-source ingestion worker succeeds for a source file. */
export interface TargetedSourceIngestOutcome {
  sourceName: string;
  outputCardIds: string[];
}

/** App-owned durable outcomes of completed targeted runs on a board. */
export interface TargetedOutcomes {
  remakes: Record<string, TargetedRemakeOutcome>;
  webSearches: Record<string, TargetedWebSearchOutcome>;
  prompts: Record<string, TargetedPromptOutcome>;
  sourceIngests: Record<string, TargetedSourceIngestOutcome>;
  /** All interaction-log line numbers handled (succeeded, failed, or stopped) by any targeted run. */
  handledLines: number[];
  /** The interaction-log line numbers of requests the app refused to start after logging them; no run acts on them and the interest profile does not learn from them. */
  refusedLines: number[];
}

/** The card file and card record of a card before a remake. */
export interface RemakeOriginal {
  cardId: string;
  html: string;
  recordText: string;
}

/** The card that a card replacement puts a remade card in the place of, as CARD_REPLACEMENT_FILE keeps it. */
interface CardReplacement extends RemakeOriginal {
  /** The card's sources as SOURCE_DIGESTS_FILE held them before the replacement; null when it held none. */
  sourceDigests: CardSourceDigests | null;
}

/** What the app kept after a remake. */
export interface RemakeSettlement {
  /** The cards the run reported that are shown, the original first when it was remade in its place. */
  shownCardIds: string[];
  /** The original left the board for the new cards and joined the removed cards. */
  isOriginalRetired: boolean;
  /** The original stays beside the new cards because a card shown or pinned rests on it. */
  isOriginalRestedOn: boolean;
}

/** Atomic card-order splice performed by the server when a targeted run finishes. */
export interface TargetedCardOrderUpdate {
  targetCardId?: string;
  outputCardIds: readonly string[];
  targetRemoved: boolean;
}

interface ShownCard {
  width: CardWidth;
  /** Hashes of the card file's content and of the card record. */
  version: string;
  /** Hex SHA-256 of the validated HTML bytes so served HTML cannot diverge from the checked content. */
  htmlSha256: string;
  title?: string;
  record: Record<string, unknown>;
}

export class InvalidBoardRequest extends Error {}
export class BoardNotFound extends Error {}
/** A request about a version of a card that is no longer the one on the board. */
export class CardChanged extends Error {
  constructor() {
    super("This card changed since you opened it. Reload it and try again.");
  }
}
/** A board folder whose folder number, path and board.json lead to the private records of different boards. */
export class BoardRecordsConflict extends Error {}

export function isValidCardId(cardId: string): boolean {
  return CARD_ID_PATTERN.test(cardId);
}

export function cardFilePath(boardFolder: string, cardId: string): string {
  return path.join(boardFolder, CARDS_FOLDER, cardId + CARD_FILE_EXTENSION);
}

export function cardRecordPath(boardFolder: string, cardId: string): string {
  return path.join(boardFolder, CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION);
}

/** Reads the text of a card's card record; undefined when it has none that can be read. */
export async function readCardRecordText(boardFolder: string, cardId: string): Promise<string | undefined> {
  return readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
}

/** Returns the cards shown now, in the order they are shown. */
export async function readShownCardViews(boardFolder: string, appDataFolder?: string): Promise<CardView[]> {
  return (await readShownCards(boardFolder, new Set(), appDataFolder)).cards;
}

/**
 * Records the cards shown now as the cards before the run that is starting, so that the cards this run makes are New,
 * and returns those cards.
 */
export async function writeCardsBeforeRun(boardFolder: string, appDataFolder?: string): Promise<CardView[]> {
  const cards = await readShownCardViews(boardFolder, appDataFolder);
  await clearPlantedNonFile(boardFolder, CARDS_BEFORE_LAST_RUN_FILE, appDataFolder);
  await writeConfinedFile(boardFolder, [], CARDS_BEFORE_LAST_RUN_FILE, JSON.stringify(cards.map((card) => card.id), null, 2) + "\n");
  return cards;
}

export async function writeEndOfRunMessage(boardFolder: string, message: string, appDataFolder?: string): Promise<void> {
  await writeMessageFile(boardFolder, END_OF_RUN_MESSAGE_FILE, message, appDataFolder);
}

export async function appendEndOfRunMessage(boardFolder: string, sentence: string, appDataFolder?: string): Promise<void> {
  await appendMessageSentence(boardFolder, END_OF_RUN_MESSAGE_FILE, sentence, appDataFolder);
}

export async function removeEndOfRunMessage(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, END_OF_RUN_MESSAGE_FILE, appDataFolder);
}

export async function appendNothingQualifiedMessage(boardFolder: string, sentence: string, appDataFolder?: string): Promise<void> {
  await appendMessageSentence(boardFolder, NOTHING_QUALIFIED_FILE, sentence, appDataFolder);
}

export async function removeNothingQualifiedMessage(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, NOTHING_QUALIFIED_FILE, appDataFolder);
}

export async function removeNamedCards(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, NAMED_CARDS_FILE, appDataFolder);
}

export async function removeRedoResults(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, REDO_RESULTS_FILE, appDataFolder);
}

/** A RedoResult as REDO_RESULTS_FILE holds it: the remade cards by card id, whose titles the board reads when it is shown. */
type StoredRedoResult = Omit<RedoResult, "remadeCards"> & { remadeCardIds: string[] };

/** Reads what the runs of Redo these did; a file that is not such a list holds none. */
async function readRedoResults(boardFolder: string): Promise<StoredRedoResult[]> {
  const text = await readConfinedTextFile(boardFolder, [REDO_RESULTS_FILE], MAX_METADATA_BYTES);
  const parsed = text === undefined ? undefined : parseJson(text);
  const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
  const isStoredRedoResult = (value: unknown): value is StoredRedoResult =>
    isJsonObject(value) &&
    typeof value.question === "string" &&
    isCount(value.listedCount) &&
    Array.isArray(value.remadeCardIds) &&
    value.remadeCardIds.every((cardId) => typeof cardId === "string") &&
    isCount(value.leftCount) &&
    (value.sentence === undefined || typeof value.sentence === "string") &&
    (value.isLeftListedAgain === undefined || value.isLeftListedAgain === true);
  if (!Array.isArray(parsed) || !parsed.every(isStoredRedoResult)) return [];
  return parsed.map(({ question, listedCount, remadeCardIds, leftCount, sentence, isLeftListedAgain }) => ({
    question,
    listedCount,
    remadeCardIds,
    leftCount,
    ...(sentence === undefined ? {} : { sentence }),
    ...(isLeftListedAgain === true ? { isLeftListedAgain } : {}),
  }));
}

/** Reads the cards that prompts named as answers; a file that is not such a list holds none. */
async function readNamedCards(boardFolder: string): Promise<Omit<NamedCard, "title">[]> {
  const text = await readConfinedTextFile(boardFolder, [NAMED_CARDS_FILE], MAX_METADATA_BYTES);
  const parsed = text === undefined ? undefined : parseJson(text);
  const isNamedCard = (value: unknown): value is Omit<NamedCard, "title"> =>
    isJsonObject(value) && typeof value.prompt === "string" && typeof value.cardId === "string" && typeof value.sentence === "string";
  if (!Array.isArray(parsed) || !parsed.every(isNamedCard)) return [];
  return parsed.map(({ prompt, cardId, sentence }) => ({ prompt, cardId, sentence }));
}

async function writeMessageFile(boardFolder: string, fileName: string, message: string, appDataFolder?: string): Promise<void> {
  await clearPlantedNonFile(boardFolder, fileName, appDataFolder);
  await writeConfinedFile(boardFolder, [], fileName, message + "\n");
}

/** Adds a sentence as the last line of a message file of the board, unless the file holds it already. */
async function appendMessageSentence(boardFolder: string, fileName: string, sentence: string, appDataFolder?: string): Promise<void> {
  const trimmed = sentence.trim();
  if (trimmed === "") return;
  const existing = (await readConfinedTextFile(boardFolder, [fileName], MAX_METADATA_BYTES))?.trimEnd() ?? "";
  const lines = existing === "" ? [] : existing.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (!lines.includes(trimmed)) lines.push(trimmed);
  await writeMessageFile(boardFolder, fileName, lines.join("\n"), appDataFolder);
}

export async function removeUnreadSources(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, UNREAD_SOURCES_FILE, appDataFolder);
}

export async function removeCardsToBringBack(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, CARDS_TO_BRING_BACK_FILE, appDataFolder);
}

/** Removes the choice of prominent cards that an earlier board run wrote, so that a board run that writes none is not given it. */
export async function removeProminentCardsChoice(boardFolder: string, appDataFolder?: string): Promise<void> {
  await removeBoardMetadataFile(boardFolder, PROMINENT_CARDS_FILE, appDataFolder);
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
  const readLearnedLines = (learnedLines: unknown) =>
    Number.isInteger(learnedLines) && (learnedLines as number) >= 0 && learnedLines !== lastRun.interactionLogLines ? (learnedLines as number) : undefined;
  const interestProfileLines = readLearnedLines(lastRun.interestProfileLines);
  const findingsLines = readLearnedLines(lastRun.findingsLines);
  return {
    interactionLogLines: lastRun.interactionLogLines as number,
    sources: lastRun.sources as string[],
    ...(unsettledTargetedLines !== undefined && unsettledTargetedLines.length > 0 ? { unsettledTargetedLines } : {}),
    ...(interestProfileLines === undefined ? {} : { interestProfileLines }),
    ...(findingsLines === undefined ? {} : { findingsLines }),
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
  return countLearnedLines(lastFinishedRun, lastFinishedRun?.interestProfileLines, lines);
}

/**
 * How many of the first `lines` lines of the log the findings note has learned from: those the last finished run took,
 * or fewer when the app discarded the run's rewrite of the findings note. A log shorter than they took was changed by
 * hand, so the findings note learns from every line of it again.
 */
export function countFindingsLines(lastFinishedRun: BoardAtRunStart | undefined, lines: number): number {
  return countLearnedLines(lastFinishedRun, lastFinishedRun?.findingsLines, lines);
}

function countLearnedLines(lastFinishedRun: BoardAtRunStart | undefined, learnedLines: number | undefined, lines: number): number {
  if (lastFinishedRun === undefined || lastFinishedRun.interactionLogLines > lines) return 0;
  const learned = learnedLines ?? lastFinishedRun.interactionLogLines;
  return learned > lines ? 0 : learned;
}

/**
 * Reads the user's statements in the 0-based slice `[afterLine, upToLine)` of the log: how many lines can state
 * something for the board (a prompt, an answer to a question card, or remake feedback or the reason of a thumbs down or
 * of a send to end that the user applied across the board), and which question cards the user answered. A request
 * about one card or one search, such as a web search query or a reason the user did not apply across the board, is not
 * a statement, and neither is a request the app refused.
 */
export async function readUserStatements(boardFolder: string, afterLine: number, upToLine: number, appDataFolder?: string): Promise<UserStatements> {
  const start = Math.max(0, afterLine);
  let statements = 0;
  const answeredQuestionIds = new Set<string>();
  if (upToLine <= start) return { statements, answeredQuestionIds };
  const refusedLines = new Set((await readTargetedOutcomes(boardFolder, appDataFolder)).refusedLines);
  await streamInteractionLogSlice(boardFolder, start, upToLine, appDataFolder, (rawLine, lineIndex) => {
    const interaction = parseJson(rawLine);
    if (refusedLines.has(lineIndex + 1) || !isUserStatement(interaction)) return;
    statements++;
    if (isJsonObject(interaction) && interaction.action === "answer-question" && typeof interaction.cardId === "string") answeredQuestionIds.add(interaction.cardId);
  });
  return { statements, answeredQuestionIds };
}

function isUserStatement(interaction: unknown): boolean {
  if (!isJsonObject(interaction)) return false;
  const words =
    interaction.action === "prompt"
      ? interaction.text
      : interaction.action === "answer-question"
        ? interaction.answer
        : interaction.acrossBoard !== true
          ? undefined
          : interaction.action === "remake-card"
            ? interaction.feedback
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

/** App-private: the runs' proposals to change stated lines of the interest profile, as StatedLineProposalRecords. */
const STATED_LINE_PROPOSAL_RECORDS_FILE = "stated-line-proposal-records.json";
/** Proposals the user kept the line against that are remembered, the newest. */
const MAX_KEPT_STATED_LINE_PROPOSALS = 20;

/** The runs' proposals to change stated lines: those that wait for the user, and those the user kept the line against, oldest first. */
export interface StatedLineProposalRecords {
  open: StatedLineProposal[];
  kept: StatedLineProposal[];
}

export async function readStatedLineProposalRecords(boardFolder: string, appDataFolder?: string): Promise<StatedLineProposalRecords> {
  const text = await readAppStateText(boardFolder, STATED_LINE_PROPOSAL_RECORDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  const records = text === undefined ? undefined : parseJson(text);
  return isJsonObject(records) && Array.isArray(records.open) && Array.isArray(records.kept)
    ? (records as unknown as StatedLineProposalRecords)
    : { open: [], kept: [] };
}

async function writeStatedLineProposalRecords(boardFolder: string, records: StatedLineProposalRecords, appDataFolder: string | undefined): Promise<void> {
  const text = JSON.stringify(records, null, 2) + "\n";
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], STATED_LINE_PROPOSAL_RECORDS_FILE, text);
  else await writeAppStatePrivateOnly(boardFolder, STATED_LINE_PROPOSAL_RECORDS_FILE, text, appDataFolder);
}

/** The texts of the stated lines of the interest profile `profileText`. */
function readStatedTexts(profileText: string): Set<string> {
  return new Set(parseMemoryFile("interest-profile", profileText).lines.filter((line) => line.isStated).map((line) => line.text));
}

/** Drops the open proposals about a line that is no longer a stated line of the interest profile `profileText`, which the user edited or removed. */
async function pruneStatedLineProposalsInQueue(boardFolder: string, profileText: string, appDataFolder: string | undefined): Promise<StatedLineProposalRecords> {
  const records = await readStatedLineProposalRecords(boardFolder, appDataFolder);
  const statedTexts = readStatedTexts(profileText);
  const open = records.open.filter((proposal) => statedTexts.has(proposal.statedLine));
  if (open.length === records.open.length) return records;
  const pruned = { ...records, open };
  await writeStatedLineProposalRecords(boardFolder, pruned, appDataFolder);
  return pruned;
}

/**
 * Adds a run's proposals to change stated lines of the accepted interest profile to those that wait for the user,
 * after dropping the open proposals that a change of the profile made stale. The run learned from the lines of the log
 * after the first `afterLine`, up to line `upToLine`. A proposal is left out when its line is no longer stated, and
 * when a proposal about the same line waits, or the user kept the line against the same change, unless the user made a
 * statement after the lines that proposal came from: a later statement is a decision of its own.
 */
export async function recordStatedLineProposals(
  boardFolder: string,
  changes: readonly StatedLineProposalChange[],
  { afterLine, upToLine }: { afterLine: number; upToLine: number },
  appDataFolder?: string,
): Promise<void> {
  await queueBoardWork(boardFolder, appDataFolder, "interest-profile", async () => {
    const profileText = await readAcceptedMemoryFileInQueue(boardFolder, "interest-profile", appDataFolder);
    const { open, kept } = await pruneStatedLineProposalsInQueue(boardFolder, profileText, appDataFolder);
    const statedTexts = readStatedTexts(profileText);
    const isSameChange = (proposal: StatedLineProposal, change: StatedLineProposalChange) =>
      proposal.statedLine === change.statedLine && proposal.newText === change.newText && JSON.stringify(proposal.waitingLine) === JSON.stringify(change.waitingLine);
    // A proposal received before the app kept the lines it came from counts as coming from before every line.
    const hasLaterStatement = async (proposal: StatedLineProposal) =>
      (await readUserStatements(boardFolder, Math.max(afterLine, proposal.learnedUpToLine ?? 0), upToLine, appDataFolder)).statements > 0;
    const added: StatedLineProposal[] = [];
    for (const change of changes) {
      const sameLine = [...open, ...added].filter((proposal) => proposal.statedLine === change.statedLine);
      const sameChange = kept.filter((proposal) => isSameChange(proposal, change));
      if (!statedTexts.has(change.statedLine)) {
        console.warn(`Board folder "${boardFolder}": "${change.statedLine}" is no longer a stated line; the run's proposal about it was left out.`);
      } else if (!(await everyAsync(sameLine, hasLaterStatement))) {
        console.warn(`Board folder "${boardFolder}": a proposal about "${change.statedLine}" waits already, and the user made no statement since; the run's proposal was left out.`);
      } else if (await everyAsync(sameChange, hasLaterStatement)) {
        added.push({ id: randomUUID(), ...change, time: new Date().toISOString(), learnedUpToLine: upToLine });
      }
    }
    if (added.length > 0) await writeStatedLineProposalRecords(boardFolder, { open: [...open, ...added], kept }, appDataFolder);
  });
}

/** Whether `predicate` holds for every item, asked one at a time. */
async function everyAsync<T>(items: readonly T[], predicate: (item: T) => Promise<boolean>): Promise<boolean> {
  for (const item of items) if (!(await predicate(item))) return false;
  return true;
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
  /** The entries the findings archive gains: the dropped findings and the earlier wording of the reworded ones. */
  droppedEntries: string[];
  /** See `MemoryVersion`; absent in a journal written before the app counted them. */
  droppedWithSourceChangedCards?: number;
}

async function readMemoryVersionsRaw(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<MemoryVersion[]> {
  const text = await readAppStateText(boardFolder, memoryVersionsFileName(kind), MAX_MEMORY_VERSIONS_BYTES, appDataFolder);
  const versions = text === undefined ? undefined : parseJson(text);
  return Array.isArray(versions) ? (versions as MemoryVersion[]) : [];
}

/**
 * The versions of the file that the app accepted, oldest first; the last one is what the file must hold. Empty until
 * the first is kept. Every read and write of a file's history, its journal and the findings archive runs in the board's
 * queue named after the file, so that a recovery of an interrupted commit never interleaves with another.
 */
export async function readMemoryVersions(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<MemoryVersion[]> {
  return queueBoardWork(boardFolder, appDataFolder, kind, () => readMemoryVersionsInQueue(boardFolder, kind, appDataFolder));
}

async function readMemoryVersionsInQueue(boardFolder: string, kind: MemoryFileKind, appDataFolder: string | undefined): Promise<MemoryVersion[]> {
  if (kind === "findings") await replayPendingFindingsCommit(boardFolder, appDataFolder);
  return readMemoryVersionsRaw(boardFolder, kind, appDataFolder);
}

/**
 * Returns the authoritative accepted text of the interest profile or the findings note from app-private version
 * history. On pre-upgrade boards without version history yet, seeds version 1 once from the board-folder file.
 */
export async function readAcceptedMemoryFile(boardFolder: string, kind: MemoryFileKind, appDataFolder?: string): Promise<string> {
  return queueBoardWork(boardFolder, appDataFolder, kind, () => readAcceptedMemoryFileInQueue(boardFolder, kind, appDataFolder));
}

async function readAcceptedMemoryFileInQueue(boardFolder: string, kind: MemoryFileKind, appDataFolder: string | undefined): Promise<string> {
  const versions = await readMemoryVersionsInQueue(boardFolder, kind, appDataFolder);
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
  return queueBoardWork(boardFolder, appDataFolder, kind, () => recordMemoryVersionInQueue(boardFolder, kind, previousText, text, cause, appDataFolder));
}

async function recordMemoryVersionInQueue(
  boardFolder: string,
  kind: MemoryFileKind,
  previousText: string,
  text: string,
  cause: MemoryVersionCause,
  appDataFolder: string | undefined,
  details: MemoryVersionDetails = {},
): Promise<void> {
  const versions = await readMemoryVersionsInQueue(boardFolder, kind, appDataFolder);
  if (versions.length === 0) versions.push(makeMemoryVersion(1, previousText, { by: "history-start" }));
  versions.push(makeMemoryVersion(versions.at(-1)!.number + 1, text, cause, details));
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
  cards: MemoryCheckCards,
  closedOpenQuestions: readonly ClosedOpenQuestion[],
  appDataFolder?: string,
): Promise<void> {
  return queueBoardWork(boardFolder, appDataFolder, kind, async () => {
    if (kind === "findings") await commitFindingsVersionInQueue(boardFolder, previousText, newText, cause, cards, appDataFolder);
    else await recordMemoryVersionInQueue(boardFolder, kind, previousText, newText, cause, appDataFolder, closedOpenQuestions.length === 0 ? {} : { closedOpenQuestions: [...closedOpenQuestions] });
  });
}

async function commitFindingsVersionInQueue(
  boardFolder: string,
  previousText: string,
  newText: string,
  cause: MemoryVersionCause,
  { knownCards, sourceChangedCardIds }: MemoryCheckCards,
  appDataFolder: string | undefined,
): Promise<void> {
  const versions = await readMemoryVersionsInQueue(boardFolder, "findings", appDataFolder);
  const nextNumber = versions.length === 0 ? 2 : versions.at(-1)!.number + 1;
  const matches = matchFindings(parseMemoryFile("findings", previousText).lines, parseMemoryFile("findings", newText).lines, new Set(knownCards.keys()));
  const listSourceChangedCards = (line: MemoryLine) => line.cardIds.filter((cardId) => sourceChangedCardIds.has(cardId));
  // A dropped finding, and the earlier wording of a reworded one, since shared words only suggest that the new line holds it.
  const droppedEntries = [
    ...new Set(
      matches
        .filter(({ previousLine, matchedLine }) => matchedLine?.text !== previousLine.text)
        .map(({ previousLine, matchedLine }) => {
          const sourceChangedCards = listSourceChangedCards(previousLine);
          return [
            `${previousLine.section ?? "Outside the sections"}: ${formatMemoryLine(previousLine)}`,
            ...(matchedLine === undefined ? [] : [`It was reworded as ${JSON.stringify(formatMemoryLine(matchedLine))}.`]),
            ...(sourceChangedCards.length === 0 ? [] : [describeSourceChangedCards(sourceChangedCards)]),
          ].join(" ");
        }),
    ),
  ];
  const droppedWithSourceChangedCards = matches.filter(({ previousLine, matchedLine }) => matchedLine === undefined && listSourceChangedCards(previousLine).length > 0).length;
  const pending: PendingFindingsCommit = {
    previousText,
    newText,
    cause,
    versionNumber: nextNumber,
    date: new Date().toLocaleDateString("en-CA"),
    droppedEntries,
    ...(droppedWithSourceChangedCards === 0 ? {} : { droppedWithSourceChangedCards }),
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
    !parsed.droppedEntries.every((entry) => typeof entry === "string") ||
    (parsed.droppedWithSourceChangedCards !== undefined && (typeof parsed.droppedWithSourceChangedCards !== "number" || !Number.isInteger(parsed.droppedWithSourceChangedCards)))
  ) {
    return undefined;
  }
  return parsed as unknown as PendingFindingsCommit;
}

async function writePendingFindingsCommit(boardFolder: string, text: string, appDataFolder: string | undefined): Promise<void> {
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], PENDING_FINDINGS_COMMIT_FILE, text);
  else await writeAppStatePrivateOnly(boardFolder, PENDING_FINDINGS_COMMIT_FILE, text, appDataFolder);
}

/** Replays any incomplete findings commit (archive delta + version update) idempotently and clears the journal; run in the board's "findings" queue. */
async function replayPendingFindingsCommit(boardFolder: string, appDataFolder?: string): Promise<void> {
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
    const { droppedWithSourceChangedCards } = pending;
    versions.push(makeMemoryVersion(pending.versionNumber, pending.newText, pending.cause, droppedWithSourceChangedCards === undefined ? {} : { droppedWithSourceChangedCards }));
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
  return queueBoardWork(boardFolder, appDataFolder, kind, () => restoreAcceptedMemoryFileInQueue(boardFolder, kind, appDataFolder, options));
}

async function restoreAcceptedMemoryFileInQueue(
  boardFolder: string,
  kind: MemoryFileKind,
  appDataFolder: string | undefined,
  options: { recordNotice?: boolean },
): Promise<boolean> {
  const text = (await readMemoryFile(boardFolder, kind)) ?? "";
  const accepted = (await readMemoryVersionsInQueue(boardFolder, kind, appDataFolder)).at(-1);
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

/** What a version records besides its text and cause; see `MemoryVersion`. */
type MemoryVersionDetails = Pick<MemoryVersion, "droppedWithSourceChangedCards" | "closedOpenQuestions">;

function makeMemoryVersion(number: number, text: string, cause: MemoryVersionCause, details: MemoryVersionDetails = {}): MemoryVersion {
  return { number, time: new Date().toISOString(), cause, text, ...details };
}

/** Why a finding that names these cards left the findings note, for its entry in the findings archive. */
function describeSourceChangedCards(cardIds: readonly string[]): string {
  return `It named ${cardIds.map((cardId) => `"${cardId}"`).join(", ")}, not shown because a source ${cardIds.length === 1 ? "it was" : "they were"} made from was removed or replaced by another version.`;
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

const FINDINGS_ARCHIVE_HEADING = "# Findings archive\n\nFindings that runs dropped from the findings note, and the earlier wording of findings that runs reworded, oldest first, with the date.\n\n";

/**
 * Adds to the findings archive each of `candidateEntries` that it does not hold yet; run in the board's "findings" queue.
 * Streams the existing archive in O(1) memory so crossing 16 MiB never blocks appends or later runs.
 */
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

/**
 * What the check of a rewrite of the board's memory knows of the cards: the valid cards currently shown on the board and
 * the app-private removed cards, by id, with their kind (for a removed card, the kind kept when it was removed, or the
 * kind its card record gives; undefined when neither is known), and the cards not shown because a source they were made
 * from changed.
 */
export async function readMemoryCheckCards(boardFolder: string, appDataFolder?: string): Promise<MemoryCheckCards> {
  const { removedCardIds, shownCards, sourceChangedCardIds } = await checkBoardCards(boardFolder, appDataFolder);
  const removedCardKinds = await readRemovedCardKinds(boardFolder, appDataFolder);
  const knownCards = new Map<string, CardKind | undefined>();
  for (const cardId of removedCardIds) {
    const recordText =
      removedCardKinds[cardId] === undefined && CARD_ID_PATTERN.test(cardId)
        ? await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES)
        : undefined;
    const record = recordText === undefined ? undefined : parseJson(recordText);
    knownCards.set(cardId, removedCardKinds[cardId] ?? (isJsonObject(record) && isCardKind(record.kind) ? record.kind : undefined));
  }
  for (const [cardId, card] of shownCards) knownCards.set(cardId, readCardRecordFields(card.record).kind);
  return { knownCards, sourceChangedCardIds };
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
  return [...(await checkBoardCards(boardFolder, appDataFolder)).shownCards.values()].map((card) => card.record);
}

/** Returns the cards among `cardIds` that are shown: their files pass the card checker and the user has not removed them. */
export async function filterShownCardIds(boardFolder: string, cardIds: readonly string[], appDataFolder?: string): Promise<string[]> {
  if (cardIds.length === 0) return [];
  const { shownCards } = await checkBoardCards(boardFolder, appDataFolder, cardIds);
  return cardIds.filter((cardId) => shownCards.has(cardId));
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

/** The prompts, other than those the app refused, and the answered question cards, newest first, at most MAX_PROMPT_HISTORY_ITEMS of them. */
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
  const namedCardsByLine = new Map<number, Pick<NamedCard, "cardId" | "sentence">[]>();
  for (const outcome of Object.values(targetedOutcomes?.prompts ?? {})) {
    const shownNamedCards = (outcome.namedCards ?? []).filter(({ cardId }) => shownCardIds.has(cardId));
    if (shownNamedCards.length > 0) namedCardsByLine.set(outcome.lineNumber, [...(namedCardsByLine.get(outcome.lineNumber) ?? []), ...shownNamedCards]);
  }
  const refusedLines = new Set(targetedOutcomes?.refusedLines ?? []);
  const items: { lineNumber: number; item: PromptHistoryItem }[] = [
    ...recentPrompts
      .filter((prompt) => !refusedLines.has(prompt.lineNumber))
      .map((prompt) => ({
        lineNumber: prompt.lineNumber,
        item: {
          id: `prompt:${prompt.lineNumber}`,
          text: prompt.text,
          time: prompt.time,
          ...(prompt.cardId === undefined ? {} : { cardId: prompt.cardId }),
          outputCardIds: outputsByLine.get(prompt.lineNumber) ?? [],
          ...(namedCardsByLine.has(prompt.lineNumber) ? { namedCards: namedCardsByLine.get(prompt.lineNumber) } : {}),
        },
      })),
    ...answeredQuestions.map(({ lineNumber, time, cardId, questionText, answer, question, cardsOfEarlierAnswer, isRedoGoing }) => ({
      lineNumber,
      item: {
        id: `question:${cardId}`,
        text: questionText,
        time,
        outputCardIds: [],
        answeredQuestion: {
          cardId,
          answer,
          ...(question === undefined ? {} : { question }),
          ...(cardsOfEarlierAnswer === undefined ? {} : { cardsOfEarlierAnswer }),
          ...(isRedoGoing ? { isRedoGoing } : {}),
        },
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
      acrossBoard: interaction.acrossBoard === true,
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
  /**
   * What each card record read for `readAnalysisSuggestions` holds of an analysis suggestion card (undefined for any
   * other card), with the record file's stamp, by `<board folder>\0<card id>`.
   */
  private readonly analysisSuggestionRecords = new Map<string, { stamp: string; suggestion: Omit<AnalysisSuggestion, "cardId" | "title"> | undefined }>();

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
      // One board whose folder cannot be read or cleaned must not keep the others, or the app, from opening.
      try {
        for (const name of await readdir(boardFolder)) {
          if (name.startsWith(SOURCES_BEING_COPIED_PREFIX)) {
            await removeConfinedTree(boardFolder, [name], this.appDataFolder);
          }
        }
      } catch (error) {
        console.error(`The half copied sources of the board folder "${folderName}" could not be removed:`, error);
      }
    }
    if (this.appDataFolder !== undefined) {
      // Only the app's own temporary entries are removed, and only from a real folder: a link there may lead to the user's files.
      const temporaryNamePrefixes: Record<string, string> = {
        [APP_STAGING_FOLDER]: SOURCES_BEING_COPIED_PREFIX,
        "export-synthesis": "export-synthesis-",
        "export-staging": "export-",
      };
      for (const [folder, prefix] of Object.entries(temporaryNamePrefixes)) {
        const dir = path.join(this.appDataFolder, folder);
        const folderStats = await lstat(dir).catch(() => undefined);
        if (folderStats === undefined || folderStats.isSymbolicLink() || !folderStats.isDirectory()) continue;
        for (const name of await readdir(dir).catch(() => [])) {
          if (!name.startsWith(prefix)) continue;
          await removeConfinedTree(this.appDataFolder, [folder, name], this.appDataFolder).catch((error: unknown) =>
            console.error(`A temporary folder of the app, "${folder}/${name}", could not be removed:`, error),
          );
        }
      }
      // The runs' folders for their rewrites of the board's memory, left by an app that ended during a run; runs could write in them.
      const memoryStaging = path.join(this.appDataFolder, MEMORY_STAGING_FOLDER);
      for (const name of await readdir(memoryStaging).catch(() => [])) {
        await removeConfinedTree(memoryStaging, [name], this.appDataFolder).catch((error: unknown) =>
          console.error(`A folder of runs' rewrites of a board's memory, "${name}", could not be removed:`, error),
        );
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
      sourceNames = await copySources(boardFolder, request.sourcePaths, true, this.appDataFolder);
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
   * A source never overwrites another: a name already taken gets a number, as "paper 2.pdf" next to "paper.pdf",
   * and so does the name of a removed source with other contents.
   */
  async addSources(boardId: string, sourcePaths: string[]): Promise<string[]> {
    const boardFolder = await this.boardFolder(boardId);
    if (sourcePaths.length === 0) throw new InvalidBoardRequest("No sources to add.");
    await validateSourcePaths(sourcePaths);
    return copySources(boardFolder, sourcePaths, false, this.appDataFolder);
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
      return await putIntoSourcesUnderFreshName(boardFolder, copyPath, sourcesFolder, fileName, this.appDataFolder);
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
   * Takes the unpinned paper or online resource suggestion cards whose paper or resource the user added as a source
   * off the board, by removing their files, once a card made from that source is shown. Whether a card is pinned is read
   * in the store's queue, so a pin recorded before cannot be missed.
   */
  async retireFulfilledSuggestionCards(boardFolder: string): Promise<void> {
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const suggestionSources = await readSuggestionSources(boardFolder, this.appDataFolder);
      if (Object.keys(suggestionSources).length === 0) return;
      const { shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
      const resultSources = new Set([...shownCards.values()].flatMap((card) => listCardSources(readCardRecordFields(card.record)).map((name) => name.normalize("NFC"))));
      const { pinnedCardIds } = await readPinnedAndThumbsUpCardIds(boardFolder, this.appDataFolder);
      for (const [cardId, names] of Object.entries(suggestionSources)) {
        const card = shownCards.get(cardId);
        if (card === undefined || readSuggestionInfo(card.record) === undefined || pinnedCardIds.includes(cardId)) continue;
        if (!names.some((name) => resultSources.has(name.normalize("NFC")))) continue;
        await removeConfinedTree(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], this.appDataFolder);
        await removeConfinedTree(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], this.appDataFolder);
      }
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
    if (!isBoardFolderName(boardId)) throw new BoardNotFound(`No board "${boardId}".`);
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
        this.appDataFolder === undefined ? undefined : await findAppBoardStateFolder(boardFolder, this.appDataFolder);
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
    targetedRuns: TargetedRunReport[] = [],
    exportProcesses: readonly ActiveProcessReport[] = [],
    lastExport: ExportJobOutcome | null = null,
    queuedJobs: QueuedJobReport[] = [],
  ): Promise<Omit<BoardReport, "revision">> {
    const boardFolder = await this.boardFolder(boardId);
    if (this.appDataFolder !== undefined) {
      await ensureAppBoardStateInitialized(boardFolder, this.appDataFolder);
    }
    await this.putBackUnfinishedCardReplacement(boardFolder);
    const board = await readBoardFile(boardFolder);
    if (board === undefined) throw new BoardNotFound(`The ${BOARD_FILE} of board "${boardId}" cannot be read.`);
    const { interestProfile, findings } = await readAcceptedMemorySnapshot(boardFolder, this.appDataFolder);
    const rejectedRewrites = await readRejectedReasons(boardFolder, this.appDataFolder);
    const revertedChanges = await readRevertedChanges(boardFolder, this.appDataFolder);
    const statedLineProposals = (await readStatedLineProposalRecords(boardFolder, this.appDataFolder)).open;
    const endOfRunMessage = (await readConfinedTextFile(boardFolder, [END_OF_RUN_MESSAGE_FILE], MAX_METADATA_BYTES))?.trimEnd() || null;
    const nothingQualifiedMessage = (await readConfinedTextFile(boardFolder, [NOTHING_QUALIFIED_FILE], MAX_METADATA_BYTES))?.trimEnd() || null;
    const agentProgramChoice = await readAgentProgramChoice(boardFolder, this.defaultAgentProgramChoice, this.appDataFolder);
    const activeTargetedRemakeCardIds = new Set(
      targetedRuns
        .filter((targeted) => targeted.kind === "remake-card" && targeted.targetCardId !== undefined)
        .map((targeted) => targeted.targetCardId!),
    );
    const { cards, titles, hasStaleSuggestionSources, promptHistory, hiddenPinnedCards, sourceChangedCardIds } = await readShownCards(
      boardFolder,
      activeTargetedRemakeCardIds,
      this.appDataFolder,
    );
    if (hasStaleSuggestionSources) {
      await this.pruneMissingSuggestionSources(boardFolder);
    }
    const shownCardIds = new Set(cards.map((card) => card.id));
    const namedCards = (await readNamedCards(boardFolder))
      .filter(({ cardId }) => shownCardIds.has(cardId))
      .map((namedCard): NamedCard => ({ ...namedCard, ...(titles.has(namedCard.cardId) ? { title: titles.get(namedCard.cardId)! } : {}) }));
    const remadeCardMarks = await readRemadeCardMarks(boardFolder, this.appDataFolder);
    const restsOnRemade = new Map(remadeCardMarks.cards.map((marked) => [marked.cardId, marked.restsOnRemade]));
    const shownCardsWithMarks = restsOnRemade.size === 0 ? cards : cards.map((card) => (restsOnRemade.has(card.id) ? { ...card, restsOnRemade: restsOnRemade.get(card.id)! } : card));
    const redoResults = (await readRedoResults(boardFolder)).map(
      ({ remadeCardIds, ...result }): RedoResult => ({
        ...result,
        remadeCards: remadeCardIds.map((cardId) => ({ id: cardId, ...(titles.has(cardId) ? { title: titles.get(cardId)! } : {}) })),
      }),
    );
    const activeProcesses = [...buildActiveProcesses(run, targetedRuns, cards, titles), ...exportProcesses];
    // A run keeps a stated finding word for word, so only the user can let one go whose cards all lost their source.
    const statedFindingsWithSourceChangedCards = parseMemoryFile("findings", findings)
      .lines.filter((line) => line.isStated && line.cardIds.length > 0 && line.cardIds.every((cardId) => sourceChangedCardIds.has(cardId)))
      .map((line) => line.text);
    return {
      id: boardId,
      name: board.name,
      interestProfile,
      findings,
      ...(Object.keys(rejectedRewrites).length === 0 ? {} : { rejectedRewrites }),
      ...(revertedChanges.length === 0 ? {} : { revertedChanges }),
      ...(statedLineProposals.length === 0 ? {} : { statedLineProposals }),
      agentProgramChoice,
      run,
      targetedRuns,
      activeProcesses,
      queuedJobs,
      ...(lastExport === null ? {} : { lastExport }),
      endOfRunMessage,
      nothingQualifiedMessage,
      ...(namedCards.length === 0 ? {} : { namedCards }),
      ...(redoResults.length === 0 ? {} : { redoResults }),
      cards: shownCardsWithMarks,
      ...(hiddenPinnedCards.length === 0 ? {} : { hiddenPinnedCards }),
      ...(statedFindingsWithSourceChangedCards.length === 0 ? {} : { statedFindingsWithSourceChangedCards }),
      ...(remadeCardMarks.findings.length === 0 ? {} : { findingsOnRemadeCards: remadeCardMarks.findings }),
      ...(promptHistory.length === 0 ? {} : { promptHistory }),
    };
  }

  /** Returns the title of a card that can be remade: one that is shown, or a pinned card that is not shown. */
  async readRemakeCardTitle(boardId: string, cardId: string): Promise<string | undefined> {
    const card = await readShownOrHiddenPinnedCard(await this.boardFolder(boardId), cardId, this.appDataFolder);
    if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    return card.title;
  }

  /** Returns the HTML of a card that is shown; a card that is not shown is not served. */
  /**
   * Returns the validated HTML and record of a card that is shown, verifying that the served bytes match
   * the SHA-256 hash inspected during validation so a concurrent rewrite cannot slip unchecked HTML through.
   */
  async readCardPage(boardId: string, cardId: string, cardVersion: string | undefined): Promise<{ html: string; record: Record<string, unknown> }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const shown = await this.readShownCardOfBoard(boardId, cardId, cardVersion);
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
    return (await this.readCardPage(boardId, cardId, undefined)).html;
  }

  /** Returns the card record of a card that is shown, as it is in the board folder. */
  async readCardRecord(boardId: string, cardId: string, cardVersion: string | undefined): Promise<Record<string, unknown>> {
    return (await this.readShownCardOfBoard(boardId, cardId, cardVersion)).record;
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
  async readSourcePage(boardId: string, cardId: string, cardVersion: string | undefined): Promise<{ filePath: string; page: number }> {
    const sourcePage = findSourcePage(readCardRecordFields((await this.readShownCardOfBoard(boardId, cardId, cardVersion)).record));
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
  async readSuggestionLink(boardId: string, cardId: string, cardVersion: string | undefined): Promise<string> {
    const fields = readCardRecordFields((await this.readShownCardOfBoard(boardId, cardId, cardVersion)).record);
    if (fields.kind !== "suggestion" || fields.link === undefined) {
      throw new InvalidBoardRequest(`The card "${cardId}" is not a suggested paper with a link.`);
    }
    const url = parseHttpUrl(fields.link);
    if (url === undefined) throw new InvalidBoardRequest(`The link of card "${cardId}" is not an http or https address.`);
    return url.href;
  }

  /**
   * Returns each analysis suggestion card of an earlier version on `boardId` that the user did not remove: a card with a
   * complete card file whose card record is a suggestion's with "code" and no "link". The card checker never shows one.
   * A card record is read again only when its stamp (size, change times and inode) changed.
   */
  async readAnalysisSuggestions(boardId: string): Promise<AnalysisSuggestion[]> {
    const boardFolder = await this.boardFolder(boardId);
    const { context } = await readCardContextWithHashes(boardFolder, this.appDataFolder);
    const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
    const recordStamps = new Map(
      ((await listConfinedDirectoryEntries(boardFolder, [CARDS_FOLDER])) ?? []).filter((entry) => entry.kind === "file").map((entry) => [entry.name, entry.stamp]),
    );
    const suggestions: AnalysisSuggestion[] = [];
    for (const cardId of context.cardIds) {
      if (!CARD_ID_PATTERN.test(cardId) || removedCardIds.includes(cardId) || context.userCardIds.has(cardId)) continue;
      const stamp = recordStamps.get(cardId + CARD_RECORD_EXTENSION);
      if (stamp === undefined || stamp === null) continue;
      const cacheKey = `${boardFolder}\0${cardId}`;
      let known = this.analysisSuggestionRecords.get(cacheKey);
      if (known?.stamp !== stamp) {
        known = { stamp, suggestion: await readAnalysisSuggestionRecord(boardFolder, cardId) };
        this.analysisSuggestionRecords.set(cacheKey, known);
      }
      if (known.suggestion === undefined) continue;
      const check = await readCardFileCheck(boardFolder, cardId, false);
      if (check === undefined || !check.isComplete) continue;
      suggestions.push({ cardId, ...known.suggestion, ...(check.htmlCheck.title === undefined ? {} : { title: check.htmlCheck.title }) });
    }
    return suggestions;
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
      const derived = await readInteractionDerivedState(boardFolder, this.appDataFolder);
      const pinnedCardIds = derived.pinnedCardIds;
      // A pinned card that is not shown can still be unpinned, from the notice that lists such cards.
      const isUnpinOfPinned = action === "unpin" && pinnedCardIds.includes(cardId);
      const card = isUnpinOfPinned ? undefined : await readShownCard(boardFolder, cardId, this.appDataFolder);
      if (card === undefined && !isUnpinOfPinned) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      // A question card is answered or declined, never kept: it has no pin and no thumbs up.
      if (card?.record.kind === "question" && (action === "pin" || action === "thumbs-up")) {
        throw new InvalidBoardRequest(`The question card "${cardId}" cannot be given a ${action === "pin" ? "pin" : "thumbs up"}; answer it or give it a thumbs down.`);
      }
      const thumbsUpCardIds = new Set(derived.thumbsUpCardIds);
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      const isDemoted = demotedCardIds.includes(cardId);
      const candidates = await readCandidateCards(boardFolder, this.appDataFolder);
      const isInMoreResults = candidates.notChosen.includes(cardId);
      const changesNothing =
        (action === "thumbs-up" && thumbsUpCardIds.has(cardId) && !isDemoted) ||
        (action === "withdraw-thumbs-up" && !thumbsUpCardIds.has(cardId)) ||
        (action === "pin" && pinnedCardIds.includes(cardId) && !isDemoted) ||
        (action === "unpin" && !pinnedCardIds.includes(cardId)) ||
        (action === "show-on-board" && !isInMoreResults && !isDemoted);
      if (changesNothing) return;

      const interaction: CardInteraction = { time: new Date().toISOString(), action, cardId };
      await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      // A card set aside comes back onto the board with a pin, a thumbs up, or Bring back, which is logged as "show-on-board".
      if ((action === "pin" || action === "thumbs-up" || action === "show-on-board") && isDemoted) {
        await writeDemotedCards(boardFolder, demotedCardIds.filter((id) => id !== cardId), this.appDataFolder);
      }
      // A card the user moves up, pins or gives a thumbs up leaves More results for the board, where no later choice moves it.
      if ((action === "show-on-board" || action === "pin" || action === "thumbs-up") && isInMoreResults) {
        await writeCandidateCards(
          boardFolder,
          {
            ...candidates,
            notChosen: candidates.notChosen.filter((id) => id !== cardId),
            shownOnBoard: action === "show-on-board" ? [...new Set([...candidates.shownOnBoard, cardId])] : candidates.shownOnBoard,
          },
          this.appDataFolder,
        );
      }
    });
  }

  /**
   * Records a thumbs-down removal on a shown card (with an optional reason), adds it to `removed-cards.json`,
   * and clears it from `demoted-cards.json` if present. The files of a removed card are kept.
   */
  async recordThumbsDown(boardId: string, cardId: string, reason?: string, acrossBoard = false): Promise<void> {
    await this.boardFolder(boardId);
    const trimmedReason = reason?.trim();
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const card = await readShownCard(boardFolder, cardId, this.appDataFolder);
      if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      const interaction: CardInteraction = {
        time: new Date().toISOString(),
        action: "thumbs-down",
        cardId,
        ...(card.record.kind === "question" ? { question: card.record.question as string } : {}),
        ...(trimmedReason ? { reason: trimmedReason, ...(acrossBoard ? { acrossBoard } : {}) } : {}),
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
  async recordSendToEnd(boardId: string, cardId: string, reason?: string, acrossBoard = false): Promise<void> {
    await this.boardFolder(boardId);
    const trimmedReason = reason?.trim();
    return this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      if ((await readShownCard(boardFolder, cardId, this.appDataFolder)) === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      const interaction: SendToEndInteraction = {
        time: new Date().toISOString(),
        action: "send-to-end",
        cardId,
        ...(trimmedReason ? { reason: trimmedReason, ...(acrossBoard ? { acrossBoard } : {}) } : {}),
      };
      await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      const nextDemoted = [...demotedCardIds.filter((id) => id !== cardId), cardId];
      await writeDemotedCards(boardFolder, nextDemoted, this.appDataFolder);
      // A card the user sends to the end leaves More results for the end of the board.
      const candidates = await readCandidateCards(boardFolder, this.appDataFolder);
      if (candidates.notChosen.includes(cardId)) {
        await writeCandidateCards(boardFolder, { ...candidates, notChosen: candidates.notChosen.filter((id) => id !== cardId) }, this.appDataFolder);
      }
    });
  }

  /**
   * Records a user request to remake a shown card according to `feedback` in `interaction-log.jsonl`.
   * Returns the 1-based log line number and the card's title (if present).
   */
  async recordRemakeCard(boardId: string, cardId: string, feedback: string, acrossBoard = false): Promise<{ lineNumber: number; title?: string }> {
    const trimmedFeedback = feedback.trim();
    if (trimmedFeedback === "") throw new InvalidBoardRequest("Remaking a card needs feedback.");
    await this.boardFolder(boardId);
    let result: { lineNumber: number; title?: string } = { lineNumber: 0 };
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const card = await readShownOrHiddenPinnedCard(boardFolder, cardId, this.appDataFolder);
      if (card === undefined) {
        throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
      }
      if (card.kind === "user") throw new InvalidBoardRequest("A panel you added cannot be remade.");
      const interaction: RemakeCardInteraction = {
        time: new Date().toISOString(),
        action: "remake-card",
        cardId,
        feedback: trimmedFeedback,
        ...(acrossBoard ? { acrossBoard } : {}),
      };
      const lineNumber = await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      result = { lineNumber, ...(card.title === undefined ? {} : { title: card.title }) };
    });
    return result;
  }

  /**
   * The card file and card record of `cardId`, kept before a remake so that the app can put the card back; undefined
   * unless it is shown or is a pinned card that is not shown, the cards that can be remade.
   */
  async readRemakeOriginal(boardFolder: string, cardId: string): Promise<RemakeOriginal | undefined> {
    if ((await readShownOrHiddenPinnedCard(boardFolder, cardId, this.appDataFolder)) === undefined) return undefined;
    const html = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
    const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
    return html === undefined || recordText === undefined ? undefined : { cardId, html, recordText };
  }

  /**
   * After a remake of `original.cardId` ended well, with `outputCardIds` the new cards the run reported and
   * `remadeCardFolder` where the run left the remade card file and card record of an in-place remake: returns the cards
   * that are shown. The original's files are first put back as they were before the run. A complete remade pair, tied
   * to the sources as they were when the run started, that passes the check then takes their place; otherwise, when a
   * new card is shown, the original is retired: it leaves the board and joins the removed cards, its files kept for the
   * findings that name it. The original stays on the board when it is pinned or when a card shown or pinned rests on
   * it. A card the user removed meanwhile is left as it is. For Redo these, `redoAnswerLine` is the line of the answer
   * that its run was started for: the remade card is recorded as made with that answer, and keeps the card's earlier
   * answers to the other questions, so that it stays listed under each of them until the user chooses.
   */
  async settleRemake(
    boardFolder: string,
    original: RemakeOriginal,
    outputCardIds: readonly string[],
    remadeCardFolder: readonly string[],
    sourceVersionsAtStart: SourceVersionsAtRunStart,
    redoAnswerLine?: number,
  ): Promise<RemakeSettlement> {
    const { cardId } = original;
    const newCardIds = outputCardIds.filter((id) => id !== cardId);
    let settlement: RemakeSettlement = { shownCardIds: [], isOriginalRetired: false, isOriginalRestedOn: false };
    await this.recordInOrder(async () => {
      if ((await readRemovedCards(boardFolder, this.appDataFolder)).includes(cardId)) {
        settlement = { ...settlement, shownCardIds: await filterShownCardIds(boardFolder, newCardIds, this.appDataFolder) };
        return;
      }
      await writeBackRemakeOriginal(boardFolder, original);
      const remadeRecordText = await readConfinedTextFile(boardFolder, [...remadeCardFolder, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
      const remadeHtml = await readConfinedTextFile(boardFolder, [...remadeCardFolder, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
      if (remadeRecordText !== undefined && remadeHtml !== undefined) {
        // Kept until the remade card is checked and recorded, so that a replacement left half done is put back.
        const replacement: CardReplacement = { ...original, sourceDigests: (await readSourceDigests(boardFolder, this.appDataFolder)).cards[cardId] ?? null };
        await this.writeCardReplacement(boardFolder, replacement);
        try {
          await this.writeReplacementCardFiles(boardFolder, cardId, remadeRecordText, remadeHtml);
          const answers = Object.assign(emptyIdKeyedObject<number>(), sourceVersionsAtStart.answers);
          for (const [questionCardId, line] of Object.entries(redoAnswerLine === undefined ? {} : (replacement.sourceDigests?.answers ?? {}))) {
            if (Object.hasOwn(answers, questionCardId) && answers[questionCardId] !== redoAnswerLine && line < answers[questionCardId]!) answers[questionCardId] = line;
          }
          await tieRunCardsToSources(boardFolder, this.appDataFolder, { ...sourceVersionsAtStart, answers }, (id) => id === cardId);
          const isRemadeShown = (await filterShownCardIds(boardFolder, [cardId], this.appDataFolder)).length > 0;
          if (isRemadeShown) settlement = { ...settlement, shownCardIds: [cardId, ...(await filterShownCardIds(boardFolder, newCardIds, this.appDataFolder))] };
          else await this.putBackCardReplacement(boardFolder, replacement);
          await this.writeCardReplacement(boardFolder, null);
          if (isRemadeShown) return;
        } catch (error) {
          await this.putBackCardReplacement(boardFolder, replacement)
            .then(() => this.writeCardReplacement(boardFolder, null))
            .catch((putBackError: unknown) => console.error(`Putting the card "${cardId}" back in "${boardFolder}" failed; the next read of the board puts it back:`, putBackError));
          throw error;
        }
      }
      const { context, removedCardIds, shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
      const shownCardIds = newCardIds.filter((id) => shownCards.has(id));
      settlement = { ...settlement, shownCardIds };
      const { pinnedCardIds } = await readInteractionDerivedState(boardFolder, this.appDataFolder);
      if (shownCardIds.length === 0 || pinnedCardIds.includes(cardId)) return;
      const retainedCardIds = [...new Set([...shownCards.keys(), ...pinnedCardIds])].filter((id) => id !== cardId && !removedCardIds.includes(id));
      if ((await listCardsRestedOn(boardFolder, retainedCardIds, new Set(context.cardIds))).includes(cardId)) {
        settlement = { ...settlement, isOriginalRestedOn: true };
        return;
      }
      await writeRemovedCards(boardFolder, [...removedCardIds, cardId], this.appDataFolder);
      settlement = { ...settlement, isOriginalRetired: true };
    });
    return settlement;
  }

  /** The two writes that put a remade card in the place of a card, or the card back: its card record, then its card file. */
  async writeReplacementCardFiles(boardFolder: string, cardId: string, recordText: string, html: string): Promise<void> {
    await writeCardFiles(boardFolder, cardId, recordText, html);
    await keepEarlierDirectionEarlier(boardFolder, cardId, recordText, this.appDataFolder);
  }

  /**
   * Puts back the card of a card replacement that the app did not finish, after Remake or Redo these, as it was with
   * its source versions: before the board is read, and so shown or exported, and when the app starts.
   */
  async putBackUnfinishedCardReplacement(boardFolder: string): Promise<void> {
    if ((await this.readCardReplacement(boardFolder)) === undefined) return;
    // In order after the change going, which may be the replacement itself.
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const replacement = await this.readCardReplacement(boardFolder);
      if (replacement === undefined) return;
      await this.putBackCardReplacement(boardFolder, replacement);
      await this.writeCardReplacement(boardFolder, null);
    });
  }

  /** Records the card that a card replacement puts a remade card in the place of, or, with null, that none is going. */
  private async writeCardReplacement(boardFolder: string, replacement: CardReplacement | null): Promise<void> {
    const text = JSON.stringify(replacement) + "\n";
    if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], CARD_REPLACEMENT_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, CARD_REPLACEMENT_FILE, text, this.appDataFolder, false);
  }

  /** What `writeCardReplacement` recorded last; undefined when no card replacement is going or left. */
  private async readCardReplacement(boardFolder: string): Promise<CardReplacement | undefined> {
    const text = await readAppStateText(boardFolder, CARD_REPLACEMENT_FILE, 2 * (MAX_CARD_HTML_BYTES + MAX_CARD_RECORD_BYTES), this.appDataFolder);
    const replacement = text === undefined ? null : parseJson(text);
    if (replacement === null) return undefined;
    if (
      !isJsonObject(replacement) ||
      typeof replacement.cardId !== "string" ||
      !CARD_ID_PATTERN.test(replacement.cardId) ||
      typeof replacement.html !== "string" ||
      typeof replacement.recordText !== "string" ||
      (replacement.sourceDigests !== null && !isJsonObject(replacement.sourceDigests))
    ) {
      console.warn(`The ${CARD_REPLACEMENT_FILE} of "${boardFolder}" is not a record of a card replacement; it counts as missing.`);
      return undefined;
    }
    return replacement as unknown as CardReplacement;
  }

  /** Puts the card of `replacement` back as it was before the replacement: its card file and card record, and its source versions. */
  private async putBackCardReplacement(boardFolder: string, replacement: CardReplacement): Promise<void> {
    const { cardId, recordText, html, sourceDigests } = replacement;
    const recordNow = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
    const htmlNow = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
    if (recordNow !== recordText || htmlNow !== html) await this.writeReplacementCardFiles(boardFolder, cardId, recordText, html);
    await queueBoardWork(boardFolder, this.appDataFolder, "source-digests", async () => {
      const digests = await readSourceDigests(boardFolder, this.appDataFolder);
      if (JSON.stringify(digests.cards[cardId] ?? null) === JSON.stringify(sourceDigests)) return;
      if (sourceDigests === null) delete digests.cards[cardId];
      else digests.cards[cardId] = sourceDigests;
      await writeSourceDigests(boardFolder, digests, this.appDataFolder);
    });
  }

  /** After a remake of `original.cardId` failed or was stopped: puts the original's files back as they were before the run, unless the user removed the card meanwhile. */
  async restoreRemakeOriginal(boardFolder: string, original: RemakeOriginal): Promise<void> {
    await this.recordInOrder(async () => {
      if ((await readRemovedCards(boardFolder, this.appDataFolder)).includes(original.cardId)) return;
      await writeBackRemakeOriginal(boardFolder, original);
    });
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
        const card = await readShownCard(boardFolder, cardId, this.appDataFolder);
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
  async recordAnswer(boardId: string, cardId: string, answer: string, cardVersion: string | undefined, startUpQuestion?: string): Promise<number> {
    const trimmedAnswer = answer.trim();
    if (trimmedAnswer === "") throw new InvalidBoardRequest("An answer needs text.");
    await this.boardFolder(boardId);
    let lineNumber = 0;
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const openCard = await readShownCard(boardFolder, cardId, this.appDataFolder);
      if (cardVersion !== undefined && openCard?.version !== cardVersion) throw new CardChanged();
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
   * The latest answer to the question card `questionCardId`, with its question and the number of its line in the log of
   * interactions, and the cards made with the earlier answer that wait for the user's choice, with, for each that rests
   * on others of them, those cards; undefined when none wait.
   */
  async readCardsOfEarlierAnswer(
    boardId: string,
    questionCardId: string,
  ): Promise<{ lineNumber: number; question: string; answer: string; cards: CardOfEarlierAnswer[]; restsOn: Record<string, string[]> } | undefined> {
    const boardFolder = await this.boardFolder(boardId);
    const { context, shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
    const { pinnedCardIds } = await readInteractionDerivedState(boardFolder, this.appDataFolder);
    const setAsideCardIds = new Set((await readDemotedCards(boardFolder, this.appDataFolder)).filter((cardId) => !pinnedCardIds.includes(cardId)));
    const { latestAnswers } = await scanInteractionLogFile(await resolveInteractionLogPath(boardFolder, this.appDataFolder), boardFolder, false);
    const entries = [...shownCards].map(([cardId, card]) => ({ cardId, card }));
    const cards = findCardsOfEarlierAnswers(entries, setAsideCardIds, context, latestAnswers, await readEarlierAnswerChoices(boardFolder, this.appDataFolder)).get(questionCardId);
    const latest = latestAnswers.get(questionCardId);
    if (cards === undefined || latest === undefined) return undefined;
    // A listed card that rests on another listed card depends on it, directly or through other cards.
    const listedCardIds = new Set(cards.map((card) => card.id));
    const restsOn: Record<string, string[]> = emptyIdKeyedObject<string[]>();
    for (const card of cards) {
      const restedOn = (await listCardsRestedOn(boardFolder, [card.id], new Set(context.cardIds))).filter((cardId) => cardId !== card.id && listedCardIds.has(cardId));
      if (restedOn.length > 0) restsOn[card.id] = restedOn;
    }
    return { lineNumber: latest.lineNumber, question: latest.questionText, answer: latest.answer, cards, restsOn };
  }

  /**
   * Records that the user chose Redo these or Keep them about the cards `cardIds` made with the answer before the one on
   * line `answerLineNumber`. For Redo these, `redoLabel` names its run until the run ends (see `endEarlierAnswerRedo`).
   * Returns false, and records nothing, while a run of Redo these for that answer is going.
   */
  async recordEarlierAnswerChoice(boardFolder: string, answerLineNumber: number, cardIds: readonly string[], redoLabel?: string): Promise<boolean> {
    let isRecorded = false;
    await this.recordInOrder(async () => {
      const choices = await readEarlierAnswerChoices(boardFolder, this.appDataFolder);
      // While a run of Redo these for the answer is going, its end decides which cards are listed again.
      if (choices.some((choice) => choice.answerLine === answerLineNumber && choice.redoLabel !== undefined)) return;
      const choice: EarlierAnswerChoiceRecord = { answerLine: answerLineNumber, cardIds: [...cardIds], ...(redoLabel === undefined ? {} : { redoLabel }) };
      await this.writeEarlierAnswerChoices(boardFolder, [...choices, choice]);
      isRecorded = true;
    });
    return isRecorded;
  }

  /**
   * Ends the choice of Redo these about the answer on line `answerLineNumber` when its run ended: a run that ended well
   * leaves the choice recorded, except for the cards `cardIdsToListAgain`; after a run that did not, the choice is taken
   * back. The cards the choice is no longer about are listed again.
   */
  async endEarlierAnswerRedo(boardFolder: string, answerLineNumber: number, hasEndedWell: boolean, cardIdsToListAgain: readonly string[] = []): Promise<void> {
    await this.recordInOrder(async () => {
      const choices = await readEarlierAnswerChoices(boardFolder, this.appDataFolder);
      const index = choices.findIndex((choice) => choice.answerLine === answerLineNumber && choice.redoLabel !== undefined);
      if (index === -1) return;
      const cardIds = choices[index]!.cardIds.filter((cardId) => !cardIdsToListAgain.includes(cardId));
      if (hasEndedWell && cardIds.length > 0) choices[index] = { answerLine: choices[index]!.answerLine, cardIds };
      else choices.splice(index, 1);
      await this.writeEarlierAnswerChoices(boardFolder, choices);
    });
  }

  /**
   * After the app started, before any run: takes back each choice of Redo these whose run an earlier app did not see
   * end, because it closed or was ended during the run, as after a run that failed. Returns the labels of those runs.
   */
  async endRedosLeftUnfinished(boardFolder: string): Promise<string[]> {
    const labels: string[] = [];
    await this.recordInOrder(async () => {
      const choices = await readEarlierAnswerChoices(boardFolder, this.appDataFolder);
      const kept = choices.filter((choice) => choice.redoLabel === undefined);
      if (kept.length === choices.length) return;
      labels.push(...choices.flatMap((choice) => (choice.redoLabel === undefined ? [] : [choice.redoLabel])));
      await this.writeEarlierAnswerChoices(boardFolder, kept);
    });
    return labels;
  }

  private async writeEarlierAnswerChoices(boardFolder: string, choices: readonly EarlierAnswerChoiceRecord[]): Promise<void> {
    const text = JSON.stringify(choices) + "\n";
    if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], EARLIER_ANSWER_CHOICES_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, EARLIER_ANSWER_CHOICES_FILE, text, this.appDataFolder);
  }

  /**
   * After Remake or Redo these put the remade cards `remadeCardIds` in place of their cards: marks each shown insight
   * and direction card that rests on one of them, directly or through other cards, and each finding that names one of
   * them or a card that rests on one of them, with the day. A remade card loses its own marks.
   */
  async markCardsRestingOnRemade(boardFolder: string, remadeCardIds: readonly string[]): Promise<void> {
    if (remadeCardIds.length === 0) return;
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const { context, shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
      const marks = await readStoredRemadeCardMarks(boardFolder, this.appDataFolder);
      const remade = new Set(remadeCardIds);
      const date = new Date().toISOString().slice(0, 10);
      const addMarks = (records: RemadeCardRecord[] | undefined, cardIds: readonly string[]) => [
        ...(records ?? []).filter((record) => !cardIds.includes(record.cardId)),
        ...cardIds.map((cardId) => ({ cardId, date })),
      ];
      for (const cardId of remadeCardIds) delete marks.cards[cardId];
      for (const [cardId, card] of shownCards) {
        if (remade.has(cardId) || (card.record.kind !== "insight" && card.record.kind !== "direction")) continue;
        const restedOnRemade = (await listCardsRestedOn(boardFolder, [cardId], new Set(context.cardIds))).filter((id) => remade.has(id));
        if (restedOnRemade.length > 0) marks.cards[cardId] = addMarks(marks.cards[cardId], restedOnRemade);
      }
      for (const line of parseMemoryFile("findings", (await readAcceptedMemorySnapshot(boardFolder, this.appDataFolder)).findings).lines) {
        const restedOnRemade = (await listCardsRestedOn(boardFolder, line.cardIds, new Set(context.cardIds))).filter((id) => remade.has(id));
        if (restedOnRemade.length > 0) marks.findings[line.text] = addMarks(marks.findings[line.text], restedOnRemade);
      }
      await this.writeStoredRemadeCardMarks(boardFolder, marks);
    });
  }

  /**
   * After a board run that ended well and was told the marks `told` (see `readRemadeCardMarks`): takes off the marks of
   * each card the run checked, or rewrote: the card is shown and its card record says something other than in
   * `cardRecordsAtStart`, not counting who made it and when (a new width changes only the card file). Takes off the
   * marks of each finding the run changed or checked. The run's log `runLogFile` says what it checked, with
   * {"checkedCard": <card id>} or {"checkedFinding": <finding>}.
   */
  async takeOffCheckedRemadeCardMarks(
    boardFolder: string,
    told: RemadeCardMarks,
    cardRecordsAtStart: ReadonlyMap<string, string | undefined>,
    runLogFile: string,
  ): Promise<void> {
    if (told.cards.length === 0 && told.findings.length === 0) return;
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const checkedCards = new Set(await readRunLogStrings(boardFolder, runLogFile, "checkedCard"));
      const checkedFindings = new Set((await readRunLogStrings(boardFolder, runLogFile, "checkedFinding")).map((text) => text.replace(/\s+/g, " ").trim()));
      const shownCardIds = new Set((await readShownCardViews(boardFolder, this.appDataFolder)).map((card) => card.id));
      const sayingOf = (recordText: string | undefined) => {
        const record = recordText === undefined ? undefined : parseJson(recordText);
        if (!isJsonObject(record)) return undefined;
        const { agentProgram: _agentProgram, model: _model, date: _date, ...saying } = record;
        return JSON.stringify(saying);
      };
      const isRewritten = async (cardId: string) => {
        if (!shownCardIds.has(cardId) || !CARD_ID_PATTERN.test(cardId)) return false;
        const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
        return sayingOf(recordText) !== sayingOf(cardRecordsAtStart.get(cardId));
      };
      const findings = new Set(parseMemoryFile("findings", (await readAcceptedMemorySnapshot(boardFolder, this.appDataFolder)).findings).lines.map((line) => line.text));
      const marks = await readStoredRemadeCardMarks(boardFolder, this.appDataFolder);
      const takeOff = (records: RemadeCardRecord[] | undefined, toldRemade: readonly RemadeCard[]) =>
        (records ?? []).filter((record) => !toldRemade.some((remade) => remade.id === record.cardId && remade.date === record.date));
      for (const { cardId, restsOnRemade } of told.cards) {
        if (!checkedCards.has(cardId) && !(await isRewritten(cardId))) continue;
        marks.cards[cardId] = takeOff(marks.cards[cardId], restsOnRemade);
        if (marks.cards[cardId].length === 0) delete marks.cards[cardId];
      }
      for (const { finding, restsOnRemade } of told.findings) {
        if (!checkedFindings.has(finding) && findings.has(finding)) continue;
        marks.findings[finding] = takeOff(marks.findings[finding], restsOnRemade);
        if (marks.findings[finding].length === 0) delete marks.findings[finding];
      }
      await this.writeStoredRemadeCardMarks(boardFolder, marks);
    });
  }

  private async writeStoredRemadeCardMarks(boardFolder: string, marks: StoredRemadeCardMarks): Promise<void> {
    const text = JSON.stringify(marks, null, 2) + "\n";
    if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], REMADE_CARD_MARKS_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, REMADE_CARD_MARKS_FILE, text, this.appDataFolder);
  }

  /**
   * Adds what a run of Redo these did to REDO_RESULTS_FILE, with `sentenceText`, the run's sentence on why the cards it
   * left do not depend on the changed answer, when it left some. A sentence of more than MAX_RUN_SENTENCE_WORDS words is
   * dropped, with the reason appended to the run's log `runLogFile`, and the user reads only the app's own sentence.
   * Returns true when the cards left are listed again: the run gave no sentence that is kept, or its list named a card
   * it was not given (`hasUnknownCardIds`), so the app cannot tell that they do not depend on the changed answer.
   */
  async recordRedoResult(
    boardFolder: string,
    result: Omit<StoredRedoResult, "sentence" | "isLeftListedAgain">,
    sentenceText: string | undefined,
    runLogFile: string | undefined,
    hasUnknownCardIds: boolean,
  ): Promise<boolean> {
    let isLeftListedAgain = false;
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      let sentence = result.leftCount === 0 ? "" : makeRedoSentenceSingleLine(sentenceText);
      if (sentence !== "" && !isRedoSentenceKept(sentence)) {
        const wordCount = sentence.split(" ").length;
        sentence = "";
        if (runLogFile !== undefined) {
          const reason = `The sentence on why the cards left as they were do not depend on the changed answer was dropped: it has ${wordCount} words, more than ${MAX_RUN_SENTENCE_WORDS}.`;
          await appendConfinedLine(path.dirname(runLogFile), path.basename(runLogFile), JSON.stringify({ droppedRedoSentence: reason }) + "\n");
        }
      }
      isLeftListedAgain = result.leftCount > 0 && (sentence === "" || hasUnknownCardIds);
      const stored: StoredRedoResult = { ...result, ...(isLeftListedAgain ? { isLeftListedAgain } : sentence === "" ? {} : { sentence }) };
      await writeMessageFile(boardFolder, REDO_RESULTS_FILE, JSON.stringify([...(await readRedoResults(boardFolder)), stored], null, 2), this.appDataFolder);
    });
    return isLeftListedAgain;
  }

  /**
   * Accepts the recommended answer for every start-up question that is still unanswered and not declined, under the same
   * serialized queue as `recordAnswer` so an explicit answer submitted before or concurrently can never be overwritten.
   * Returns the last appended 1-based interaction-log line number, or undefined when every question was already settled.
   */
  async recordRecommendedStartUpAnswers(boardId: string, questions: readonly StartUpQuestion[]): Promise<number | undefined> {
    await this.boardFolder(boardId);
    let lastLineNumber: number | undefined;
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const { context, removedCardIds, shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
      const settled = await this.readStartUpAnswers(boardFolder);
      const candidates: { cardId: string; question: string; recommendedAnswer: string; isOpenCard: boolean }[] = [];
      if (questions.length > 0) {
        for (let index = 0; index < questions.length; index++) {
          const item = questions[index]!;
          const cardId = nameStartUpQuestionCard(index);
          const openCard = shownCards.get(cardId);
          candidates.push({
            cardId,
            question: item.question,
            recommendedAnswer: item.recommendedAnswer,
            isOpenCard: openCard?.record.kind === "question",
          });
        }
      } else {
        for (const cardId of context.cardIds) {
          const openCard = shownCards.get(cardId);
          if (openCard?.record.kind !== "question" || !isStartUpQuestionCard(context, openCard.record, cardId)) continue;
          const question = openCard.record.question;
          const recommendedAnswer = openCard.record.recommendedAnswer;
          if (typeof question !== "string" || typeof recommendedAnswer !== "string") continue;
          candidates.push({ cardId, question, recommendedAnswer, isOpenCard: true });
        }
      }
      // An answer already in the log takes its open card off the board too, as after a batch that failed part way.
      const newlyRemoved = candidates.filter((candidate) => candidate.isOpenCard && settled.has(candidate.cardId)).map((candidate) => candidate.cardId);
      for (const candidate of candidates) {
        if (settled.has(candidate.cardId)) continue;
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
   * Records that the user declined the start-up question `cardId`, which asks `question` and which the window shows while
   * its card is not yet written, as a thumbs down on it in the log of interactions; its card, once written or if it
   * already was, goes into the list of removed cards.
   */
  async recordStartUpQuestionDecline(boardId: string, cardId: string, question: string): Promise<void> {
    await this.boardFolder(boardId);
    await this.recordInOrder(async () => {
      const boardFolder = await this.boardFolder(boardId);
      const interaction: CardInteraction = { time: new Date().toISOString(), action: "thumbs-down", cardId, question };
      await appendInteractionAndState(boardFolder, interaction, this.appDataFolder);
      if ((await readShownCard(boardFolder, cardId, this.appDataFolder))?.record.kind === "question") {
        await writeRemovedCards(boardFolder, [...(await readRemovedCards(boardFolder, this.appDataFolder)), cardId], this.appDataFolder);
      }
    });
  }

  /**
   * Writes the start-up questions as question cards (see `makeStartUpQuestionCards`), after the actions sent before it;
   * an answered or declined one goes into the list of removed cards before its card is written. Returns the ids of the others.
   */
  async writeStartUpQuestionCards(boardFolder: string, questions: readonly StartUpQuestion[], choice: AgentProgramChoice): Promise<string[]> {
    let unansweredCardIds: string[] = [];
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const removedCardIds = await readRemovedCards(boardFolder, this.appDataFolder);
      const earlierHashes = await readStartUpQuestionCardHashes(boardFolder, this.appDataFolder);
      // A card written before, by an app that closed before it recorded so, is left as it is.
      const cards = makeStartUpQuestionCards(questions, new Set((await this.readStartUpAnswers(boardFolder)).keys()), choice, new Date()).filter((card) => !earlierHashes.has(card.id));
      const settledCardIds = cards.filter((card) => card.isSettled).map((card) => card.id);
      if (settledCardIds.length > 0) await writeRemovedCards(boardFolder, [...new Set([...removedCardIds, ...settledCardIds])], this.appDataFolder);
      // Recorded before the cards are written, so that no read sees a start-up question card the app does not know.
      const hashes = Object.assign(emptyIdKeyedObject<string>(), Object.fromEntries(earlierHashes));
      for (const card of cards) hashes[card.id] = hashCardRecord({ ...card.record });
      const hashesText = JSON.stringify(hashes, null, 2) + "\n";
      if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], START_UP_QUESTION_CARDS_FILE, hashesText);
      else await writeAppStatePrivateOnly(boardFolder, START_UP_QUESTION_CARDS_FILE, hashesText, this.appDataFolder);
      for (const card of cards) {
        await writeConfinedFile(boardFolder, [CARDS_FOLDER], card.id + CARD_FILE_EXTENSION, card.html);
        await writeConfinedFile(boardFolder, [CARDS_FOLDER], card.id + CARD_RECORD_EXTENSION, JSON.stringify(card.record, null, 2) + "\n");
      }
      unansweredCardIds = cards.filter((card) => !card.isSettled).map((card) => card.id);
    });
    return unansweredCardIds;
  }

  /**
   * The user's latest answer to or decline of each start-up question, with the number of the line of the log of
   * interactions that holds it, by card id: in the first `upToLine` lines of the log, or in the whole log when `upToLine`
   * is undefined.
   */
  async readStartUpAnswers(boardFolder: string, upToLine?: number): Promise<Map<string, StartUpAnswer>> {
    const answers = new Map<string, StartUpAnswer>();
    await streamInteractionLogSlice(boardFolder, 0, upToLine, this.appDataFolder, (rawLine, lineIndex) => {
      const interaction = parseJson(rawLine);
      if (!isJsonObject(interaction) || typeof interaction.cardId !== "string" || !interaction.cardId.startsWith(START_UP_QUESTION_CARD_ID_PREFIX)) return;
      if (interaction.action === "answer-question" && typeof interaction.answer === "string") {
        answers.set(interaction.cardId, { answer: interaction.answer, lineNumber: lineIndex + 1 });
      } else if (interaction.action === "thumbs-down") {
        answers.set(interaction.cardId, { isDeclined: true, lineNumber: lineIndex + 1 });
      }
    });
    return answers;
  }

  /** Records with the first analysis run of a new board how many lines of the log of interactions it took. */
  async writeFirstAnalysisRun(boardFolder: string, firstAnalysisRun: FirstAnalysisRun): Promise<void> {
    const text = JSON.stringify(firstAnalysisRun, null, 2) + "\n";
    if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], FIRST_ANALYSIS_RUN_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, FIRST_ANALYSIS_RUN_FILE, text, this.appDataFolder);
  }

  /** What `writeFirstAnalysisRun` recorded; undefined until the first analysis run of the board took the board. */
  async readFirstAnalysisRun(boardFolder: string): Promise<FirstAnalysisRun | undefined> {
    const text = await readAppStateText(boardFolder, FIRST_ANALYSIS_RUN_FILE, MAX_SMALL_METADATA_BYTES, this.appDataFolder);
    if (text === undefined) return undefined;
    const record = parseJson(text);
    if (!isJsonObject(record) || !Number.isInteger(record.startUpAnswersLines)) {
      console.warn(`The ${FIRST_ANALYSIS_RUN_FILE} of "${boardFolder}" does not hold a count of lines; it counts as missing.`);
      return undefined;
    }
    return { startUpAnswersLines: record.startUpAnswersLines as number };
  }

  /** Records the start-up questions that the window of a new board waits on, or, with null, that the wait is over. */
  async writeStartUpWait(boardFolder: string, wait: StartUpWait | null): Promise<void> {
    const text = JSON.stringify(wait, null, 2) + "\n";
    if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], START_UP_WAIT_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, START_UP_WAIT_FILE, text, this.appDataFolder);
  }

  /** What `writeStartUpWait` recorded last; undefined when the window of the board waits on no start-up questions. */
  async readStartUpWait(boardFolder: string): Promise<StartUpWait | undefined> {
    const text = await readAppStateText(boardFolder, START_UP_WAIT_FILE, MAX_METADATA_BYTES, this.appDataFolder);
    if (text === undefined) return undefined;
    const wait = parseJson(text);
    if (wait === null) return undefined;
    if (
      !isJsonObject(wait) ||
      !Array.isArray(wait.questions) ||
      !wait.questions.every(isJsonObject) ||
      !isAgentProgramChoice(wait.choice) ||
      (wait.errorSentences !== undefined && (!Array.isArray(wait.errorSentences) || !wait.errorSentences.every((sentence) => typeof sentence === "string"))) ||
      (wait.preserveCardsBeforeRun !== undefined && typeof wait.preserveCardsBeforeRun !== "boolean") ||
      (wait.askedAt !== undefined && typeof wait.askedAt !== "number") ||
      (wait.leftOutQuestionCount !== undefined && !(Number.isInteger(wait.leftOutQuestionCount) && (wait.leftOutQuestionCount as number) >= 0))
    ) {
      console.warn(`The ${START_UP_WAIT_FILE} of "${boardFolder}" is not a record of start-up questions; it counts as missing.`);
      return undefined;
    }
    return wait as unknown as StartUpWait;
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
      await queueBoardWork(boardFolder, this.appDataFolder, kind, async () => {
        const previousText = await readAcceptedMemoryFileInQueue(boardFolder, kind, this.appDataFolder);
        let text: string;
        if ("goBackTo" in edit) {
          const version = (await readMemoryVersionsInQueue(boardFolder, kind, this.appDataFolder)).find((candidate) => candidate.number === edit.goBackTo);
          if (version === undefined) throw new InvalidBoardRequest(`The ${MEMORY_FILE_NAMES[kind]} has no version ${edit.goBackTo}.`);
          text = version.text;
        } else if ("acceptProposal" in edit) {
          text = await this.applyStatedLineProposalInQueue(boardId, boardFolder, kind, previousText, edit);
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
        await recordMemoryVersionInQueue(boardFolder, kind, previousText, text, cause, this.appDataFolder);
        await clearRejectedRewrite(boardFolder, kind, this.appDataFolder);
        if (kind === "interest-profile") await pruneStatedLineProposalsInQueue(boardFolder, text, this.appDataFolder);
      });
    });
  }

  /**
   * Accept in the board memory drawer: the interest profile `previousText` with the open proposal applied, when the
   * profile is still in the version the user saw and the change keeps its caps.
   */
  private async applyStatedLineProposalInQueue(
    boardId: string,
    boardFolder: string,
    kind: MemoryFileKind,
    previousText: string,
    { acceptProposal, version }: Extract<MemoryFileRequest, { acceptProposal: string }>,
  ): Promise<string> {
    if (kind !== "interest-profile") throw new InvalidBoardRequest(`A proposal changes a stated line of the interest profile, not the ${MEMORY_FILE_NAMES[kind]}.`);
    const proposal = (await readStatedLineProposalRecords(boardFolder, this.appDataFolder)).open.find((candidate) => candidate.id === acceptProposal);
    if (proposal === undefined) throw new BoardNotFound(`No proposal "${acceptProposal}" to change a stated line waits on board "${boardId}".`);
    if (((await readMemoryVersionsInQueue(boardFolder, kind, this.appDataFolder)).at(-1)?.number ?? 0) !== version) {
      throw new InvalidBoardRequest("The interest profile changed after the proposal was shown; look at it again before you accept.");
    }
    try {
      return applyStatedLineProposalWithinCaps(previousText, proposal);
    } catch (error) {
      if (!(error instanceof MemoryRewriteRejected)) throw error;
      throw new InvalidBoardRequest(`Accepting the proposal would leave ${error.message} Edit the interest profile instead.`);
    }
  }

  /** Keep in the board memory drawer: the user keeps the stated line, and a run does not propose the same change again unless the user makes a later statement. */
  async keepStatedLineProposal(boardId: string, proposalId: string): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    await queueBoardWork(boardFolder, this.appDataFolder, "interest-profile", async () => {
      const { open, kept } = await readStatedLineProposalRecords(boardFolder, this.appDataFolder);
      const proposal = open.find((candidate) => candidate.id === proposalId);
      if (proposal === undefined) throw new BoardNotFound(`No proposal "${proposalId}" to change a stated line waits on board "${boardId}".`);
      await writeStatedLineProposalRecords(
        boardFolder,
        { open: open.filter((candidate) => candidate !== proposal), kept: [...kept, proposal].slice(-MAX_KEPT_STATED_LINE_PROPOSALS) },
        this.appDataFolder,
      );
    });
  }

  /** The versions of the interest profile or the findings note that the app accepted, oldest first. */
  async listMemoryVersions(boardId: string, kind: MemoryFileKind): Promise<MemoryVersion[]> {
    return readMemoryVersions(await this.boardFolder(boardId), kind, this.appDataFolder);
  }

  /** Returns when the user last left the board, as an ISO date; undefined until the user first leaves it. */
  async readLastVisit(boardId: string): Promise<string | undefined> {
    const text = await readAppStateText(await this.boardFolder(boardId), LAST_VISIT_FILE, MAX_SMALL_METADATA_BYTES, this.appDataFolder);
    const parsed = text === undefined ? undefined : parseJson(text);
    return isJsonObject(parsed) && typeof parsed.time === "string" && !Number.isNaN(Date.parse(parsed.time)) ? parsed.time : undefined;
  }

  /** Records now as when the user last left the board. */
  async recordLastVisit(boardId: string): Promise<void> {
    const boardFolder = await this.boardFolder(boardId);
    const text = JSON.stringify({ time: new Date().toISOString() }) + "\n";
    if (this.appDataFolder === undefined) await writeConfinedFile(boardFolder, [], LAST_VISIT_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, LAST_VISIT_FILE, text, this.appDataFolder);
  }

  /**
   * Returns, by card id, the kind of each of the cards and when its card record was last written, in milliseconds since
   * 1970: a run writes it when it makes the card, remakes it or rewrites a direction card. A card whose card record
   * cannot be read is left out.
   */
  async readCardRecordTimes(boardId: string, cardIds: readonly string[]): Promise<Map<string, { kind: CardKind; writtenAt: number }>> {
    const boardFolder = await this.boardFolder(boardId);
    const entries = await Promise.all(
      cardIds.map(async (cardId) => {
        const verifiedPath = await verifyConfinedPath(boardFolder, `${CARDS_FOLDER}/${cardId}${CARD_RECORD_EXTENSION}`, [CARDS_FOLDER]);
        const info = verifiedPath === undefined ? undefined : await lstat(verifiedPath).catch(() => undefined);
        const recordText = info === undefined ? undefined : await readCardRecordText(boardFolder, cardId);
        const record = recordText === undefined ? undefined : parseJson(recordText);
        const kind = isJsonObject(record) ? readCardRecordFields(record).kind : undefined;
        return kind === undefined ? [] : [[cardId, { kind, writtenAt: info!.mtimeMs }] as const];
      }),
    );
    return new Map(entries.flat());
  }

  /** Returns when the end-of-run message was last written, in milliseconds since 1970; undefined when there is none. */
  async readEndOfRunMessageTime(boardId: string): Promise<number | undefined> {
    const verifiedPath = await verifyConfinedPath(await this.boardFolder(boardId), END_OF_RUN_MESSAGE_FILE);
    return verifiedPath === undefined ? undefined : (await lstat(verifiedPath).catch(() => undefined))?.mtimeMs;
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

      const candidates = await readCandidateCards(boardFolder, appDataFolder);
      await clearPlantedNonFile(boardFolder, CANDIDATE_CARDS_FILE, appDataFolder);
      await writeConfinedFile(boardFolder, [], CANDIDATE_CARDS_FILE, JSON.stringify(candidates, null, 2) + "\n").catch(() => {});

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

      await queueBoardWork(boardFolder, appDataFolder, "findings", async () => {
        await replayPendingFindingsCommit(boardFolder, appDataFolder);
        // Stream-copy private findings-archive.md so archives past 16 MiB never fail mirror synchronization.
        const privateArchivePath = path.join(stateDir, FINDINGS_ARCHIVE_FILE);
        const privateArchiveStats = await lstat(privateArchivePath).catch(() => undefined);
        if (privateArchiveStats !== undefined && !privateArchiveStats.isSymbolicLink() && privateArchiveStats.isFile() && privateArchiveStats.size > 0) {
          await clearPlantedNonFile(boardFolder, FINDINGS_ARCHIVE_FILE, appDataFolder);
          await copyFileAtomicConfined(privateArchivePath, boardFolder, FINDINGS_ARCHIVE_FILE).catch(() => {});
        }
      });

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
    await writePrivateStateFile(stateDir, CARDS_BEFORE_EVIDENCE_RULES_FILE, "{}\n", true);
    await writePrivateStateFile(stateDir, CARDS_BEFORE_RESULT_RULES_FILE, "{}\n", true);
    await writePrivateStateFile(stateDir, CARDS_BEFORE_SHORT_QUESTION_RULES_FILE, "{}\n", true);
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
    await writePrivateStateFile(stateDir, SPEC_RUNS_MIGRATED_MARKER, "1\n", false);
    await writePrivateStateFile(stateDir, APP_STATE_INIT_MARKER, "1\n", false);
  }

  /** The card shown; when `cardVersion` is given, only while the card shown is that version. */
  private async readShownCardOfBoard(boardId: string, cardId: string, cardVersion: string | undefined): Promise<ShownCard> {
    const boardFolder = await this.boardFolder(boardId);
    const card = await readShownCard(boardFolder, cardId, this.appDataFolder);
    if (card === undefined) throw new BoardNotFound(`No card "${cardId}" is shown on board "${boardId}".`);
    if (cardVersion !== undefined && card.version !== cardVersion) throw new CardChanged();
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
   * Takes the question cards that a run withdrew in its log, the run's log `runLogFile`, off the board into the list of
   * removed cards, where their reason stays. A line that names no question card on the board is left out. Returns the
   * ids of the cards taken off.
   */
  async withdrawQuestionCards(boardFolder: string, runLogFile: string): Promise<string[]> {
    const withdrawnCardIds: string[] = [];
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const withdrawn = await readWithdrawnQuestions(boardFolder, runLogFile);
      if (withdrawn.length === 0) return;
      const { removedCardIds, shownCards } = await checkBoardCards(boardFolder, this.appDataFolder, withdrawn);
      withdrawnCardIds.push(...withdrawn.filter((cardId) => shownCards.get(cardId)?.record.kind === "question"));
      if (withdrawnCardIds.length > 0) await writeRemovedCards(boardFolder, [...removedCardIds, ...withdrawnCardIds], this.appDataFolder);
    });
    return withdrawnCardIds;
  }

  /**
   * Takes the question cards that the board refuses (see `findWaitingQuestionCardIds`) off the board into the list of
   * removed cards, when a run ends: a run makes a question card only while fewer than MAX_OPEN_QUESTION_CARDS ordinary
   * ones are open, and never asks again a question that was asked.
   */
  takeOffRefusedQuestionCards(boardFolder: string): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const { refusedQuestionCardIds } = await readShownCards(boardFolder, new Set(), this.appDataFolder);
      if (refusedQuestionCardIds.size === 0) return;
      console.warn(`Board folder "${boardFolder}": the question cards ${[...refusedQuestionCardIds].join(", ")} were taken off: each asks again a question that was asked, or ${MAX_OPEN_QUESTION_CARDS} question cards were open.`);
      await writeRemovedCards(boardFolder, [...(await readRemovedCards(boardFolder, this.appDataFolder)), ...refusedQuestionCardIds], this.appDataFolder);
    });
  }

  /**
   * Adds the cards among `cardIds` that are candidates, the extracted, computed and insight cards that pass the card
   * checker, to the candidates waiting for the choice of the next board run. Called when a source ingest or a run of a
   * spec ends.
   */
  /**
   * Keeps the cards whose ids start with `cardIdPrefix`, those of a run of an analysis plan that starts, off the board
   * until `showAnalysisCards`, and the cards `cardIds` for good.
   */
  withholdAnalysisCards(boardFolder: string, cardIdPrefix: string, cardIds: readonly string[] = []): Promise<void> {
    return this.recordInOrder(async () => {
      const withheld = await readWithheldAnalysisCards(boardFolder, this.appDataFolder);
      const next = { prefixes: [...new Set([...withheld.prefixes, cardIdPrefix])], cardIds: [...new Set([...withheld.cardIds, ...cardIds])] };
      if (JSON.stringify(next) !== JSON.stringify(withheld)) await writeWithheldAnalysisCards(boardFolder, next, this.appDataFolder);
    });
  }

  /** Lets the cards of a run of an analysis plan that reported success be shown. */
  showAnalysisCards(boardFolder: string, cardIdPrefix: string): Promise<void> {
    return this.recordInOrder(async () => {
      const withheld = await readWithheldAnalysisCards(boardFolder, this.appDataFolder);
      if (withheld.prefixes.includes(cardIdPrefix)) {
        await writeWithheldAnalysisCards(boardFolder, { ...withheld, prefixes: withheld.prefixes.filter((prefix) => prefix !== cardIdPrefix) }, this.appDataFolder);
      }
    });
  }

  /** The cards that a run put in the card order or among the candidates, which a run that did not succeed does not withhold. */
  async readReportedCardIds(boardFolder: string): Promise<Set<string>> {
    const { waiting, notChosen } = await readCandidateCards(boardFolder, this.appDataFolder);
    return new Set([...((await readCardOrder(boardFolder, this.appDataFolder)) ?? []), ...waiting, ...notChosen]);
  }

  addWaitingCandidates(boardFolder: string, cardIds: readonly string[]): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const newCandidateIds = await filterCandidateCardIds(boardFolder, cardIds, this.appDataFolder);
      if (newCandidateIds.length === 0) return;
      const candidates = await readCandidateCards(boardFolder, this.appDataFolder);
      await writeCandidateCards(boardFolder, { ...candidates, waiting: [...new Set([...candidates.waiting, ...newCandidateIds])] }, this.appDataFolder);
    });
  }

  /** The candidates waiting for a choice that are shown and that the user did not place, which a board run that starts now chooses among. */
  async readWaitingCandidates(boardFolder: string): Promise<string[]> {
    const { waiting } = await readCandidateCards(boardFolder, this.appDataFolder);
    const userPlacedCardIds = await readUserPlacedCardIds(boardFolder, this.appDataFolder);
    return (await filterCandidateCardIds(boardFolder, waiting, this.appDataFolder)).filter((cardId) => !userPlacedCardIds.has(cardId));
  }

  /**
   * Applies the choice of prominent cards that a run wrote at `choiceSegments` in the board folder to the candidates
   * among `cardIds`, the new cards the run made and the candidates it was given: the others go under More results, except
   * the cards the user placed meanwhile, which stay where they are, and the chosen ones are on the board, also when an
   * earlier choice that took them for its own put them under More results. A choice that fails the check is ignored, with
   * the reason appended to the run's log `runLogFile`, and the candidates stay on the board. Either way they no longer
   * wait for a choice. Returns why the choice was ignored, if it was.
   */
  async applyProminentCardsChoice(
    boardFolder: string,
    cardIds: readonly string[],
    choiceSegments: readonly string[],
    runLogFile: string,
    promptText?: string,
  ): Promise<string | undefined> {
    let refusal: string | undefined;
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const userPlacedCardIds = await readUserPlacedCardIds(boardFolder, this.appDataFolder);
      const candidateIds = new Set(
        (await filterCandidateCardIds(boardFolder, cardIds, this.appDataFolder)).filter((cardId) => !userPlacedCardIds.has(cardId)),
      );
      const choiceText = await readConfinedTextFile(boardFolder, choiceSegments, MAX_METADATA_BYTES);
      if (candidateIds.size === 0 && choiceText === undefined) return;
      const checked = checkProminentCardsChoice(choiceText, candidateIds, userPlacedCardIds, promptText);
      const candidates = await readCandidateCards(boardFolder, this.appDataFolder);
      const waiting = candidates.waiting.filter((cardId) => !cardIds.includes(cardId));
      const earlierNotChosen = candidates.notChosen.filter((cardId) => !candidateIds.has(cardId));
      if ("problem" in checked) {
        refusal = `The choice of prominent cards was ignored, and the new cards stay on the board: ${checked.problem}.`;
        await appendConfinedLine(path.dirname(runLogFile), path.basename(runLogFile), JSON.stringify({ refusedChoice: refusal } satisfies RefusedChoice) + "\n");
        await writeCandidateCards(boardFolder, { ...candidates, waiting, notChosen: earlierNotChosen }, this.appDataFolder);
        return;
      }
      const notChosen = [...candidateIds].filter((cardId) => !checked.prominent.includes(cardId));
      await writeCandidateCards(boardFolder, { ...candidates, waiting, notChosen: [...new Set([...earlierNotChosen, ...notChosen])] }, this.appDataFolder);
    });
    return refusal;
  }

  /**
   * Refuses the extracted cards among `newCardIds`, the new cards of a prompt run, that show the same crop (see
   * `nameCrop`) as another extracted card that is shown: each goes to the list of removed cards, with the reason appended
   * to the run's log `runLogFile`. Returns the refused card ids and the existing cards they repeat.
   */
  async refuseRepeatedCrops(
    boardFolder: string,
    newCardIds: readonly string[],
    runLogFile: string,
  ): Promise<{ refusedCardIds: string[]; repeatedCardIds: string[] }> {
    const refusedCardIds: string[] = [];
    const repeatedCardIds: string[] = [];
    await this.recordInOrder(async () => {
      if (newCardIds.length === 0 || !(await isExistingBoardFolder(boardFolder))) return;
      const { shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
      const existingCardIdsByCrop = new Map<string, string>();
      for (const [cardId, card] of shownCards) {
        const crop = nameCrop(card.record);
        if (crop !== undefined && !newCardIds.includes(cardId)) existingCardIdsByCrop.set(crop, cardId);
      }
      for (const cardId of newCardIds) {
        const record = shownCards.get(cardId)?.record;
        const crop = record === undefined ? undefined : nameCrop(record);
        if (crop === undefined) continue;
        const existingCardId = existingCardIdsByCrop.get(crop);
        if (existingCardId === undefined) {
          // A later copy of this crop in the same prompt repeats this card.
          existingCardIdsByCrop.set(crop, cardId);
          continue;
        }
        refusedCardIds.push(cardId);
        const isOwnCard = newCardIds.includes(existingCardId);
        if (!isOwnCard) repeatedCardIds.push(existingCardId);
        const { source, page, figure } = readCardRecordFields(record!);
        const refusal = isOwnCard
          ? `The card ${JSON.stringify(cardId)} was refused: it shows ${figure} on page ${page} of ${JSON.stringify(source)}, as the card ${JSON.stringify(existingCardId)} of this prompt does.`
          : `The card ${JSON.stringify(cardId)} was refused: it shows ${figure} on page ${page} of ${JSON.stringify(source)}, as the card ${JSON.stringify(existingCardId)} does. Name ${JSON.stringify(existingCardId)} in "namedCards" of ${PROMINENT_CARDS_FILE} instead.`;
        await appendConfinedLine(path.dirname(runLogFile), path.basename(runLogFile), JSON.stringify({ refusedCard: refusal } satisfies RefusedCard) + "\n");
      }
      if (refusedCardIds.length > 0) {
        await writeRemovedCards(boardFolder, [...(await readRemovedCards(boardFolder, this.appDataFolder)), ...refusedCardIds], this.appDataFolder);
      }
    });
    return { refusedCardIds, repeatedCardIds };
  }

  /**
   * Takes the cards that a prompt run named as answers to parts of the prompt `prompt`, under "namedCards" of its
   * choice of prominent cards at `choiceSegments`. A named card must be shown, on the board, under More results or under
   * Set aside, and must have been there before the run started, `cardIdsBefore`; a name that fails is dropped, with the
   * reason appended to the run's log `runLogFile`. The app itself names, with a sentence of its own (see
   * `describeExistingCard`), each card of `repeatedCardIds`, the existing cards that the run's refused crops repeat, and
   * each card whose name the run gave a sentence of more than MAX_RUN_SENTENCE_WORDS words. A named card under
   * More results or Set aside moves onto the board, as "Show on board" and "Bring back" move it, without an entry in
   * the log of interactions. The named cards are added to NAMED_CARDS_FILE, and returned with their sentences.
   */
  async applyNamedCards(
    boardFolder: string,
    choiceSegments: readonly string[],
    cardIdsBefore: ReadonlySet<string>,
    repeatedCardIds: readonly string[],
    runLogFile: string,
    prompt: string,
  ): Promise<Pick<NamedCard, "cardId" | "sentence">[]> {
    const namedCardIds: string[] = [];
    const namedCards: Omit<NamedCard, "title">[] = [];
    await this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const choiceText = await readConfinedTextFile(boardFolder, choiceSegments, MAX_METADATA_BYTES);
      const choice = choiceText === undefined ? undefined : parseJson(choiceText);
      const runNames: unknown = isJsonObject(choice) ? choice.namedCards : undefined;
      const dropName = (reason: string) =>
        appendConfinedLine(path.dirname(runLogFile), path.basename(runLogFile), JSON.stringify({ droppedNamedCard: reason } satisfies DroppedNamedCard) + "\n");
      if (runNames !== undefined && !Array.isArray(runNames)) {
        await dropName(`Every named card was dropped: "namedCards" is not a list of {"cardId", "sentence"}.`);
      }
      const { shownCards } = await checkBoardCards(boardFolder, this.appDataFolder);
      const cardIdsNamedByApp = [...repeatedCardIds];
      for (const name of Array.isArray(runNames) ? (runNames as unknown[]) : []) {
        if (!isJsonObject(name) || typeof name.cardId !== "string" || typeof name.sentence !== "string" || name.sentence.trim() === "") {
          await dropName(`The named card ${JSON.stringify(name)} was dropped: it is not {"cardId", "sentence"} with a sentence.`);
          continue;
        }
        const cardId = name.cardId;
        const problem = !shownCards.has(cardId)
          ? "it is not a card shown on the board, under More results or under Set aside"
          : !cardIdsBefore.has(cardId)
            ? "it is a card that this prompt made, not one that already existed"
            : namedCardIds.includes(cardId)
              ? "it is named twice"
              : undefined;
        if (problem !== undefined) {
          await dropName(`The named card ${JSON.stringify(cardId)} was dropped: ${problem}.`);
          continue;
        }
        const sentence = name.sentence.replace(/\s+/g, " ").trim();
        const wordCount = sentence.split(" ").length;
        if (wordCount > MAX_RUN_SENTENCE_WORDS) {
          await dropName(`The sentence for the named card ${JSON.stringify(cardId)} was dropped: it has ${wordCount} words, more than ${MAX_RUN_SENTENCE_WORDS}. The card is listed with a sentence of the app.`);
          cardIdsNamedByApp.push(cardId);
          continue;
        }
        namedCardIds.push(cardId);
        namedCards.push({ prompt, cardId, sentence });
      }
      for (const cardId of cardIdsNamedByApp) {
        const card = shownCards.get(cardId);
        if (card === undefined || namedCardIds.includes(cardId)) continue;
        namedCardIds.push(cardId);
        namedCards.push({ prompt, cardId, sentence: describeExistingCard(card.record) });
      }
      if (namedCards.length === 0) return;
      const candidates = await readCandidateCards(boardFolder, this.appDataFolder);
      if (candidates.notChosen.some((cardId) => namedCardIds.includes(cardId))) {
        await writeCandidateCards(boardFolder, { ...candidates, notChosen: candidates.notChosen.filter((cardId) => !namedCardIds.includes(cardId)) }, this.appDataFolder);
      }
      const demotedCardIds = await readDemotedCards(boardFolder, this.appDataFolder);
      if (demotedCardIds.some((cardId) => namedCardIds.includes(cardId))) {
        await writeDemotedCards(boardFolder, demotedCardIds.filter((cardId) => !namedCardIds.includes(cardId)), this.appDataFolder);
      }
      await writeMessageFile(boardFolder, NAMED_CARDS_FILE, JSON.stringify([...(await readNamedCards(boardFolder)), ...namedCards], null, 2), this.appDataFolder);
    });
    return namedCards.map(({ cardId, sentence }) => ({ cardId, sentence }));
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

  /** Records that the app refused to start the request at line `lineNumber` of the log of interactions. */
  recordRefusedRequest(boardFolder: string, lineNumber: number): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      const outcomes = await readTargetedOutcomes(boardFolder, this.appDataFolder);
      if (outcomes.refusedLines.includes(lineNumber)) return;
      outcomes.refusedLines = [...outcomes.refusedLines, lineNumber].sort((a, b) => a - b);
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

  /** Appends one sentence to `nothing-qualified.txt` under the store lock, as `appendEndOfRunMessage` does. */
  appendNothingQualifiedMessage(boardFolder: string, sentence: string): Promise<void> {
    return this.recordInOrder(async () => {
      if (!(await isExistingBoardFolder(boardFolder))) return;
      await appendNothingQualifiedMessage(boardFolder, sentence, this.appDataFolder);
    });
  }

  /** Records an action of the user after the actions sent before it. */
  private recordInOrder(record: () => Promise<void>): Promise<void> {
    const recorded = this.recording.then(record);
    // A refused action has already been reported to its caller and does not hold up the next one.
    this.recording = recorded.catch(() => {});
    return recorded;
  }

  /** Lists the names of the folders in the boards folder that hold a board file and that the app opens. */
  private async listBoardFolders(): Promise<string[]> {
    return (await this.listFoldersWithBoardFile()).filter(isBoardFolderName);
  }

  /** Lists the folders in the boards folder that hold a board file but that the app does not open, such as one whose name starts with a dot. */
  async listSkippedBoardFolders(): Promise<string[]> {
    return (await this.listFoldersWithBoardFile()).filter((folderName) => !isBoardFolderName(folderName)).map((folderName) => path.join(this.boardsFolder, folderName));
  }

  private async listFoldersWithBoardFile(): Promise<string[]> {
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
    const rootStats = await lstat(stagingRoot);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new NotARealFolder(`"${stagingRoot}" is not a real folder, so it is not used.`);
    }
    return await mkdtemp(path.join(stagingRoot, SOURCES_BEING_COPIED_PREFIX));
  }
  return await mkdtemp(path.join(boardFolder, SOURCES_BEING_COPIED_PREFIX));
}

/**
 * Copies the files into the sources folder. All of them are copied into an app-private staging folder
 * outside the board first, and only when every copy has succeeded are they placed into the verified
 * real `sources/` folder, so that `sources/` never holds a half-copied file and agents cannot swap
 * symlinks into staging to forge hard links. A new board has had no sources, so its names need no digests.
 */
async function copySources(boardFolder: string, sourcePaths: string[], isNewBoard: boolean, appDataFolder?: string): Promise<string[]> {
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
      const fileName = path.basename(sourcePath);
      savedNames.push(
        isNewBoard
          ? await putIntoSources(copyPaths[index]!, sourcesFolder, fileName, isPrivateStaging, [])
          : await putIntoSourcesUnderFreshName(boardFolder, copyPaths[index]!, sourcesFolder, fileName, appDataFolder),
      );
    }
    return savedNames;
  } finally {
    await rm(copyFolder, { recursive: true, force: true });
  }
}

/**
 * Puts the copied file into the sources folder under a name that no source has had with other contents, and keeps
 * its digest, so that a card made from a removed source never comes back as a result of a different file.
 */
async function putIntoSourcesUnderFreshName(
  boardFolder: string,
  copyPath: string,
  sourcesFolder: string,
  fileName: string,
  appDataFolder: string | undefined,
): Promise<string> {
  const copied = await digestConfinedFile(path.dirname(copyPath), [path.basename(copyPath)]);
  if (copied === undefined) throw new Error(`The copy of "${fileName}" changed or disappeared while it was added.`);
  return queueBoardWork(boardFolder, appDataFolder, "source-digests", async () => {
    const digests = await readSourceDigests(boardFolder, appDataFolder);
    const namesOfOtherContents = Object.entries(digests.sources)
      .filter(([, source]) => source.digest !== copied.digest)
      .map(([name]) => name);
    const savedName = await putIntoSources(copyPath, sourcesFolder, fileName, appDataFolder !== undefined, namesOfOtherContents);
    digests.sources[savedName.normalize("NFC")] = { digest: copied.digest };
    await writeSourceDigests(boardFolder, digests, appDataFolder);
    return savedName;
  });
}

/**
 * Puts the copied file into the verified real sources folder under its own name, or with the first number
 * that makes the name free, as "paper 2.pdf", skipping `takenNames` (in Unicode form NFC); neither a link nor
 * an exclusive copy replaces an existing file, so no source is overwritten. Uses kernel `dir_fd` operations (`O_DIRECTORY | O_NOFOLLOW` +
 * `F_GETPATH` / `/proc/self/fd`) so a concurrent `renamex_np(RENAME_SWAP)` on `sources/` can NEVER
 * redirect the write outside the board folder. Returns the saved file name.
 */
async function putIntoSources(
  copyPath: string,
  sourcesFolder: string,
  fileName: string,
  isPrivateStaging: boolean,
  takenNames: readonly string[],
): Promise<string> {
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
  return await placeFileIntoSourcesDirFd(realBoard, copyPath, fileName, initialStats.dev, initialStats.ino, isPrivateStaging, takenNames);
}

const DIR_FD_PLACE_SOURCE_SCRIPT = `
import errno, fcntl, json, os, shutil, stat, sys, unicodedata

real_board = sys.argv[1]
copy_path = sys.argv[2]
file_name = sys.argv[3]
expected_dev = int(sys.argv[4])
expected_ino = int(sys.argv[5])
is_private = sys.argv[6] == "1"
taken_names = set(json.loads(sys.argv[7]))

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
        if unicodedata.normalize("NFC", target) in taken_names:
            copy += 1
            continue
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
  realBoard: string,
  copyPath: string,
  fileName: string,
  expectedDev: number,
  expectedIno: number,
  isPrivateStaging: boolean,
  takenNames: readonly string[],
): Promise<string> {
  const result = await runIsolatedProcess(
    await requireWorkerPython(),
    [
      ...WORKER_PYTHON_FLAGS,
      "-c",
      DIR_FD_PLACE_SOURCE_SCRIPT,
      realBoard,
      copyPath,
      fileName,
      String(expectedDev),
      String(expectedIno),
      isPrivateStaging && process.env.DEEP_DIVE_DISABLE_SOURCE_HARDLINK !== "1" ? "1" : "0",
      JSON.stringify(takenNames),
    ],
    { isLong: true },
  );
  if (result.code === 0) return result.stdout;
  if (result.code === 42 || result.stderr.includes("CONFINEMENT_CHANGED")) {
    throw new NotARealFolder(`"${path.join(realBoard, SOURCES_FOLDER)}" changed while adding sources.`);
  }
  throw new Error(`Adding "${fileName}" to the sources failed: ${result.stderr.trim() || `exit code ${String(result.code)}`}`);
}

/**
 * Returns the cards that are shown: the pinned cards, most recently pinned first, then the regular
 * cards in the card order (with shown cards missing from the card order following by id), then any
 * the cards set aside last in their order. Without a list of the cards before the last run,
 * no card is New.
 */
async function readShownCards(
  boardFolder: string,
  activeTargetedRemakeCardIds: ReadonlySet<string> = new Set(),
  appDataFolder?: string,
): Promise<{
  cards: CardView[];
  titles: Map<string, string>;
  hasStaleSuggestionSources: boolean;
  promptHistory: PromptHistoryItem[];
  hiddenPinnedCards: HiddenPinnedCard[];
  sourceChangedCardIds: ReadonlySet<string>;
  /** The question cards that pass the card checker and that the board refuses; see `findWaitingQuestionCardIds`. */
  refusedQuestionCardIds: Set<string>;
}> {
  if (appDataFolder !== undefined) {
    await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  }
  const { context, hasVerifiedSourcesDir, removedCardIds, shownCards, notShownCards, sourceChangedCardIds } = await checkBoardCards(boardFolder, appDataFolder);
  const cardIds = context.cardIds;
  const order = (await readCardOrder(boardFolder, appDataFolder)) ?? [];
  const cardsBeforeLastRun = await readCardIdList(boardFolder, CARDS_BEFORE_LAST_RUN_FILE);
  const derived = await readInteractionDerivedState(boardFolder, appDataFolder);
  const pinnedCardIds = derived.pinnedCardIds;
  const thumbsUpCardIds = new Set(derived.thumbsUpCardIds);
  const demotedCardIds = await readDemotedCards(boardFolder, appDataFolder);
  const cardIdSet = new Set(cardIds);
  const pinnedSet = new Set(pinnedCardIds);
  const activeDemotedIds = demotedCardIds.filter((cardId) => cardIdSet.has(cardId) && !pinnedSet.has(cardId));
  const demotedSet = new Set(activeDemotedIds);
  const notChosenCardIds = new Set((await readCandidateCards(boardFolder, appDataFolder)).notChosen);
  const normalIds = [...order, ...cardIds].filter((cardId) => cardIdSet.has(cardId) && !pinnedSet.has(cardId) && !demotedSet.has(cardId));
  const orderedIds = new Set([...pinnedCardIds.filter((cardId) => cardIdSet.has(cardId)), ...normalIds, ...activeDemotedIds]);

  const checkedEntries = [...orderedIds].flatMap((cardId) => {
    const card = shownCards.get(cardId);
    return card === undefined ? [] : [{ cardId, card }];
  });
  // A pinned card that the user did not remove is explained when it is not shown, such as a direction card whose results are gone.
  const hiddenPinnedCards = pinnedCardIds.flatMap((cardId): HiddenPinnedCard[] => {
    const notShown = notShownCards.get(cardId);
    return notShown === undefined || removedCardIds.includes(cardId)
      ? []
      : [{ id: cardId, ...(notShown.title === undefined ? {} : { title: notShown.title }), reason: notShown.problem }];
  });
  const logPath = await resolveInteractionLogPath(boardFolder, appDataFolder);
  const scanned = await scanInteractionLogFile(logPath, boardFolder, false);
  const askedQuestions = [...[...scanned.latestAnswers.values()].map((answer) => answer.questionText), ...scanned.declinedQuestions];
  const { waitingCardIds: waitingQuestionCardIds, refusedCardIds: refusedQuestionCardIds } = findWaitingQuestionCardIds(checkedEntries, cardsBeforeLastRun, context, askedQuestions);
  const shownEntries = checkedEntries.filter(({ cardId }) => !waitingQuestionCardIds.has(cardId));
  const shownCardIds = new Set(shownEntries.map((entry) => entry.cardId));
  const targetedOutcomes = scanned.recentPrompts.length > 0 ? await readTargetedOutcomes(boardFolder, appDataFolder) : undefined;
  const earlierAnswerChoices = await readEarlierAnswerChoices(boardFolder, appDataFolder);
  const cardsOfEarlierAnswers = findCardsOfEarlierAnswers(shownEntries, demotedSet, context, scanned.latestAnswers, earlierAnswerChoices);
  const redoGoingLines = new Set(earlierAnswerChoices.flatMap((choice) => (choice.redoLabel === undefined ? [] : [choice.answerLine])));
  const answeredQuestions = await readAnsweredQuestions(boardFolder, scanned.latestAnswers, cardsOfEarlierAnswers, redoGoingLines);
  const suggestionSources = await readSuggestionSources(boardFolder, appDataFolder);
  const hasStaleSuggestionSources =
    hasVerifiedSourcesDir &&
    Object.values(suggestionSources).some((names) => names.some((name) => !context.sourceNames.has(name.normalize("NFC"))));
  const promptHistory = buildPromptHistory(scanned.recentPrompts, answeredQuestions, targetedOutcomes, shownCardIds);
  const remakingCardIds = activeTargetedRemakeCardIds;

  const cards: CardView[] = [];
  const titles = new Map<string, string>();
  let demotedOrder = 0;
  const currentDirectionCardId = await keepCurrentDirectionCard(boardFolder, shownEntries, pinnedSet, cardIdSet, appDataFolder);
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
      existingAddedSources !== undefined && existingAddedSources.length > 0 ? existingAddedSources : undefined,
    );
    const isDemoted = demotedSet.has(cardId);
    cards.push({
      id: cardId,
      width: card.width,
      version: card.version,
      ...(card.title === undefined ? {} : { title: card.title }),
      pinned: pinnedSet.has(cardId),
      thumbsUp: thumbsUpCardIds.has(cardId),
      isNew: cardsBeforeLastRun !== undefined && !cardsBeforeLastRun.includes(cardId),
      ...(isDemoted ? { isDemoted: true, demotedOrder: demotedOrder++ } : {}),
      ...(remakingCardIds.has(cardId) ? { isRemaking: true } : {}),
      ...(card.record.kind === "user" ? { isUserCard: true } : {}),
      ...(suggestion === undefined ? {} : { suggestion }),
      ...(card.record.kind === "question" ? { question: readQuestionCardInfo(card.record)! } : {}),
      ...(card.record.kind === "direction"
        ? { direction: readDirectionCardInfo(card.record, cardId === currentDirectionCardId, readDirectionResultLinks(context, card.record)) }
        : {}),
      ...(notChosenCardIds.has(cardId) ? { moreResults: { sources: listResultSources(card.record, shownCards) } } : {}),
    });
  }
  return { cards, titles, hasStaleSuggestionSources, promptHistory, hiddenPinnedCards, sourceChangedCardIds, refusedQuestionCardIds };
}

/** What More results says a panel the user added is made from, when it names no source file. */
const USER_PANEL_SOURCE = "Your panel";

/**
 * The file names of the sources a result card was made from: its own, or for an insight card, those that the cards it
 * rests on lead to, through insight and direction cards, each card visited once. A panel the user added counts as
 * USER_PANEL_SOURCE.
 */
function listResultSources(record: Record<string, unknown>, shownCards: ReadonlyMap<string, ShownCard>): string[] {
  const sources = new Set<string>();
  const visited = new Set<Record<string, unknown>>();
  const visit = (visitedRecord: Record<string, unknown>) => {
    if (visited.has(visitedRecord)) return;
    visited.add(visitedRecord);
    const fields = readCardRecordFields(visitedRecord);
    if (fields.kind === "insight" || fields.kind === "direction") {
      for (const cardId of fields.restsOn ?? []) {
        const restsOnCard = shownCards.get(cardId);
        if (restsOnCard !== undefined) visit(restsOnCard.record);
      }
      return;
    }
    if (fields.kind === "user") sources.add(USER_PANEL_SOURCE);
    for (const source of listCardSources(fields)) sources.add(source);
  };
  visit(record);
  return [...sources];
}

/** The direction cards a board has shown (see DIRECTION_CARDS_FILE). */
interface DirectionCards {
  current: string | null;
  versions: Record<string, string>;
}

/**
 * Returns the current direction card: the one the board showed last in a new version of its card record, a new card or
 * one a run rewrote. Pinning or unpinning a card changes nothing, and a current direction card that is not shown leaves
 * the board without a current one, rather than making an earlier one current again. A board that has no record of its
 * direction cards yet, one made by an earlier version, takes as current the one the window showed as current until
 * then: the first one, in the order shown, that the user did not pin, or the one made last when the user pinned them all.
 */
async function keepCurrentDirectionCard(
  boardFolder: string,
  entries: readonly { cardId: string; card: ShownCard }[],
  pinnedCardIds: ReadonlySet<string>,
  cardIdsOnDisk: ReadonlySet<string>,
  appDataFolder: string | undefined,
): Promise<string | undefined> {
  const directions = entries
    .filter(({ card }) => card.record.kind === "direction")
    .map(({ cardId, card }) => ({ cardId, date: String(card.record.date), version: hashCardRecord(card.record) }));
  const recorded = await readDirectionCards(boardFolder, appDataFolder);
  if (recorded === undefined && directions.length === 0) return undefined;
  if (recorded !== undefined && directions.every(({ cardId, version }) => recorded.versions[cardId] === version)) return recorded.current ?? undefined;
  return queueBoardWork(boardFolder, appDataFolder, DIRECTION_CARDS_FILE, async () => {
    const before = await readDirectionCards(boardFolder, appDataFolder);
    const newestFirst = (list: typeof directions) => list.toSorted((a, b) => b.date.localeCompare(a.date));
    // A card being replaced in place, by Remake or Redo these, does not become current; see keepEarlierDirectionEarlier.
    const replacedCardId = before === undefined ? undefined : await readReplacedCardId(boardFolder, appDataFolder);
    const accepted =
      before === undefined ? [] : directions.filter(({ cardId, version }) => before.versions[cardId] !== version && (cardId !== replacedCardId || before.current === cardId));
    const current =
      before === undefined
        ? (directions.find(({ cardId }) => !pinnedCardIds.has(cardId)) ?? newestFirst(directions)[0])?.cardId ?? null
        : (newestFirst(accepted)[0]?.cardId ?? before.current);
    const versions = emptyIdKeyedObject<string>();
    for (const [cardId, version] of Object.entries(before?.versions ?? {})) if (cardIdsOnDisk.has(cardId)) versions[cardId] = version;
    for (const { cardId, version } of directions) versions[cardId] = version;
    const text = JSON.stringify({ current, versions } satisfies DirectionCards, null, 2) + "\n";
    if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], DIRECTION_CARDS_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, DIRECTION_CARDS_FILE, text, appDataFolder);
    return current ?? undefined;
  });
}

/**
 * After the card record of an earlier direction card was replaced in place, by Remake or Redo these or by putting the
 * card back, records its new version, so that the new card record does not make it the current direction. Until then
 * the record of the replacement going keeps it from becoming current.
 */
async function keepEarlierDirectionEarlier(boardFolder: string, cardId: string, recordText: string, appDataFolder: string | undefined): Promise<void> {
  const record = parseJson(recordText);
  if (!isJsonObject(record) || record.kind !== "direction") return;
  await queueBoardWork(boardFolder, appDataFolder, DIRECTION_CARDS_FILE, async () => {
    const recorded = await readDirectionCards(boardFolder, appDataFolder);
    if (recorded === undefined || recorded.current === cardId || recorded.versions[cardId] === undefined) return;
    const version = hashCardRecord(record);
    if (recorded.versions[cardId] === version) return;
    const text = JSON.stringify({ current: recorded.current, versions: { ...recorded.versions, [cardId]: version } } satisfies DirectionCards, null, 2) + "\n";
    if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], DIRECTION_CARDS_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, DIRECTION_CARDS_FILE, text, appDataFolder);
  });
}

/** The card whose card replacement is going, by Remake or Redo these; undefined when none is. */
async function readReplacedCardId(boardFolder: string, appDataFolder: string | undefined): Promise<string | undefined> {
  const text = await readAppStateText(boardFolder, CARD_REPLACEMENT_FILE, 2 * (MAX_CARD_HTML_BYTES + MAX_CARD_RECORD_BYTES), appDataFolder);
  const replacement = text === undefined ? undefined : parseJson(text);
  return isJsonObject(replacement) && typeof replacement.cardId === "string" ? replacement.cardId : undefined;
}

async function readDirectionCards(boardFolder: string, appDataFolder: string | undefined): Promise<DirectionCards | undefined> {
  const text = await readAppStateText(boardFolder, DIRECTION_CARDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  if (!isJsonObject(parsed) || !(parsed.current === null || typeof parsed.current === "string") || !isJsonObject(parsed.versions)) return undefined;
  const versions = emptyIdKeyedObject<string>();
  for (const [cardId, version] of Object.entries(parsed.versions)) if (typeof version === "string") versions[cardId] = version;
  return { current: parsed.current, versions };
}

/** What the window shows below a direction card; `links` are the results its "supports" and "against" name that its "restsOn" leads to. */
function readDirectionCardInfo(record: Record<string, unknown>, isCurrent: boolean, links: { supports?: string; against?: string }): DirectionCardInfo {
  const { conclusion, limitation, nextTest, nextTestSpec, date } = readCardRecordFields(record);
  const { supports, against } = links;
  return {
    ...(conclusion === undefined || limitation === undefined || nextTest === undefined ? {} : { parts: { conclusion, limitation, nextTest } }),
    ...(supports === undefined ? {} : { supports }),
    ...(against === undefined ? {} : { against }),
    ...(nextTestSpec === undefined ? {} : { nextTestSpec }),
    date: date!,
    isCurrent,
  };
}

/**
 * The question cards that wait, not shown, until the user answers or declines an open one. Start-up question cards and
 * the other, ordinary, question cards are open up to MAX_OPEN_QUESTION_CARDS each, the ones shown when the last run
 * started first, so that a new one never hides one the user saw. An ordinary question card also waits when it asks again
 * a question the user answered or declined, `askedQuestions`, or that a start-up or open question card asks. The
 * ordinary ones that wait are the refused ones, which the board takes off when a run ends (see
 * `BoardStore.takeOffRefusedQuestionCards`); a start-up question card is never refused.
 */
function findWaitingQuestionCardIds(
  entries: readonly { cardId: string; card: ShownCard }[],
  cardsBeforeLastRun: readonly string[] | undefined,
  context: CardContext,
  askedQuestions: readonly string[],
): { waitingCardIds: Set<string>; refusedCardIds: Set<string> } {
  const wasShown = (cardId: string) => cardsBeforeLastRun?.includes(cardId) === true;
  const questions = entries
    .filter(({ card }) => card.record.kind === "question")
    .map(({ cardId, card }) => ({ cardId, question: normalizeQuestion(String(card.record.question)), isStartUp: isStartUpQuestionCard(context, card.record, cardId) }));
  const startUpCardIds = questions.filter(({ isStartUp }) => isStartUp).map(({ cardId }) => cardId);
  const rankedStartUpCardIds = [...startUpCardIds.filter(wasShown), ...startUpCardIds.filter((cardId) => !wasShown(cardId)).sort()];
  const asked = new Set([...askedQuestions.map(normalizeQuestion), ...questions.filter(({ isStartUp }) => isStartUp).map(({ question }) => question)]);
  const ordinary = questions.filter(({ isStartUp }) => !isStartUp);
  const refusedCardIds = new Set<string>();
  let openCount = 0;
  for (const { cardId, question } of [...ordinary.filter(({ cardId }) => wasShown(cardId)), ...ordinary.filter(({ cardId }) => !wasShown(cardId))]) {
    if (asked.has(question) || openCount === MAX_OPEN_QUESTION_CARDS) {
      refusedCardIds.add(cardId);
      continue;
    }
    asked.add(question);
    openCount++;
  }
  return { waitingCardIds: new Set([...rankedStartUpCardIds.slice(MAX_OPEN_QUESTION_CARDS), ...refusedCardIds]), refusedCardIds };
}

/** A question as the board compares it with another: its words in lower case, without the punctuation at its end. */
function normalizeQuestion(question: string): string {
  return question.replace(/\s+/g, " ").trim().toLowerCase().replace(/[\s?.!]+$/, "");
}

/** The question and options of a question card's record; undefined when the record is not a question card's or lacks them. */
function readQuestionCardInfo(record: Record<string, unknown>): QuestionCardInfo | undefined {
  const { kind, question, options, recommendedAnswer, why } = readCardRecordFields(record);
  return kind === "question" && question !== undefined && options !== undefined && recommendedAnswer !== undefined
    ? { text: question, options, recommendedAnswer, ...(why === undefined ? {} : { why }) }
    : undefined;
}

/**
 * A question card the user answered, as the last answer to it in the log gives it, with its options from its card record
 * and the cards made with the earlier answer that wait for the user's choice.
 */
interface AnsweredQuestionRecord extends ScannedAnswerRecord {
  cardId: string;
  question: QuestionCardInfo | undefined;
  cardsOfEarlierAnswer: CardOfEarlierAnswer[] | undefined;
  isRedoGoing: boolean;
}

/** Reads the options of the answered question cards from their card records, which stay in the cards folder. */
async function readAnsweredQuestions(
  boardFolder: string,
  latestAnswers: ReadonlyMap<string, ScannedAnswerRecord>,
  cardsOfEarlierAnswers: ReadonlyMap<string, CardOfEarlierAnswer[]>,
  redoGoingLines: ReadonlySet<number>,
): Promise<AnsweredQuestionRecord[]> {
  const newestAnswers = [...latestAnswers].sort(([, a], [, b]) => b.lineNumber - a.lineNumber).slice(0, MAX_PROMPT_HISTORY_ITEMS);
  return Promise.all(
    newestAnswers.map(async ([cardId, answer]) => {
      const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
      const record = recordText === undefined ? undefined : parseJson(recordText);
      return {
        ...answer,
        cardId,
        question: isJsonObject(record) ? readQuestionCardInfo(record) : undefined,
        cardsOfEarlierAnswer: cardsOfEarlierAnswers.get(cardId),
        isRedoGoing: redoGoingLines.has(answer.lineNumber),
      };
    }),
  );
}

/**
 * By the card id of each question whose latest answer changed an earlier one and for which the user did not choose
 * Redo these or Keep them yet, the computed and insight cards among `entries` that are not set aside and that a run
 * made when it was given an earlier answer to that question; a question without such cards is left out.
 */
function findCardsOfEarlierAnswers(
  entries: readonly { cardId: string; card: ShownCard }[],
  setAsideCardIds: ReadonlySet<string>,
  context: BoardCardContext,
  latestAnswers: ReadonlyMap<string, ScannedAnswerRecord>,
  choices: readonly EarlierAnswerChoiceRecord[],
): Map<string, CardOfEarlierAnswer[]> {
  const cardsByQuestion = new Map<string, CardOfEarlierAnswer[]>();
  for (const { cardId, card } of entries) {
    if ((card.record.kind !== "computed" && card.record.kind !== "insight") || setAsideCardIds.has(cardId)) continue;
    const answers = (context.newCardSourceDigests.get(cardId) ?? context.cardSourceDigests[cardId])?.answers ?? {};
    for (const [questionCardId, lineNumber] of Object.entries(answers)) {
      const latest = latestAnswers.get(questionCardId);
      if (latest === undefined || lineNumber >= latest.lineNumber) continue;
      // A choice is about the cards it was made about: a card that a run made with the earlier answer after it is listed again.
      if (choices.some((choice) => choice.answerLine === latest.lineNumber && choice.cardIds.includes(cardId))) continue;
      const cards = cardsByQuestion.get(questionCardId) ?? [];
      cards.push({ id: cardId, ...(card.title === undefined ? {} : { title: card.title }) });
      cardsByQuestion.set(questionCardId, cards);
    }
  }
  return cardsByQuestion;
}

/** The user's choice of Redo these or Keep them about some of the cards made with the answer before the one on line "answerLine". */
interface EarlierAnswerChoiceRecord {
  answerLine: number;
  /** The cards listed when the user chose. */
  cardIds: string[];
  /** For Redo these, the label of its run, until the run ended well. */
  redoLabel?: string;
}

/** The user's choices of Redo these or Keep them; an entry that is not such a choice is left out. */
async function readEarlierAnswerChoices(boardFolder: string, appDataFolder: string | undefined): Promise<EarlierAnswerChoiceRecord[]> {
  const text = await readAppStateText(boardFolder, EARLIER_ANSWER_CHOICES_FILE, MAX_SMALL_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  return (Array.isArray(parsed) ? parsed : []).flatMap((choice): EarlierAnswerChoiceRecord[] =>
    isJsonObject(choice) &&
    Number.isInteger(choice.answerLine) &&
    (choice.answerLine as number) >= 1 &&
    Array.isArray(choice.cardIds) &&
    choice.cardIds.every((cardId) => typeof cardId === "string") &&
    (choice.redoLabel === undefined || typeof choice.redoLabel === "string")
      ? [{ answerLine: choice.answerLine as number, cardIds: choice.cardIds as string[], ...(choice.redoLabel === undefined ? {} : { redoLabel: choice.redoLabel as string }) }]
      : [],
  );
}

/** A card that Remake or Redo these remade, by its card id, and the day, as REMADE_CARD_MARKS_FILE holds it. */
interface RemadeCardRecord {
  cardId: string;
  date: string;
}

interface StoredRemadeCardMarks {
  cards: Record<string, RemadeCardRecord[]>;
  findings: Record<string, RemadeCardRecord[]>;
}

/** Reads REMADE_CARD_MARKS_FILE; an entry that is not a list of remade cards is left out. */
async function readStoredRemadeCardMarks(boardFolder: string, appDataFolder: string | undefined): Promise<StoredRemadeCardMarks> {
  const text = await readAppStateText(boardFolder, REMADE_CARD_MARKS_FILE, MAX_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  const readRecords = (value: unknown): Record<string, RemadeCardRecord[]> => {
    const records = emptyIdKeyedObject<RemadeCardRecord[]>();
    if (!isJsonObject(value)) return records;
    for (const [key, list] of Object.entries(value)) {
      const remade = Array.isArray(list)
        ? list.flatMap((record): RemadeCardRecord[] =>
            isJsonObject(record) && typeof record.cardId === "string" && typeof record.date === "string" ? [{ cardId: record.cardId, date: record.date }] : [],
          )
        : [];
      if (remade.length > 0) records[key] = remade;
    }
    return records;
  };
  return { cards: readRecords(isJsonObject(parsed) ? parsed.cards : undefined), findings: readRecords(isJsonObject(parsed) ? parsed.findings : undefined) };
}

/** The shown cards and the findings of the findings note that rest on a card remade since they were written: what `readRemadeCardMarks` returns. */
export interface RemadeCardMarks {
  cards: { cardId: string; restsOnRemade: RemadeCard[] }[];
  findings: FindingOnRemadeCards[];
}

/**
 * Which shown cards, and which findings of the findings note, rest on a card that Remake or Redo these remade since
 * they were written, each with the remade cards, their titles and the day: what the window marks, what the next board
 * run is asked to check, and what an export can say.
 */
export async function readRemadeCardMarks(boardFolder: string, appDataFolder: string | undefined): Promise<RemadeCardMarks> {
  const marks = await readStoredRemadeCardMarks(boardFolder, appDataFolder);
  if (Object.keys(marks.cards).length === 0 && Object.keys(marks.findings).length === 0) return { cards: [], findings: [] };
  const shownCards = await readShownCardViews(boardFolder, appDataFolder);
  const titles = new Map(shownCards.flatMap((card) => (card.title === undefined ? [] : [[card.id, card.title] as const])));
  const toRemadeCards = (records: readonly RemadeCardRecord[]): RemadeCard[] =>
    records.map(({ cardId, date }) => ({ id: cardId, ...(titles.has(cardId) ? { title: titles.get(cardId)! } : {}), date }));
  const findings = parseMemoryFile("findings", (await readAcceptedMemorySnapshot(boardFolder, appDataFolder)).findings).lines.map((line) => line.text);
  return {
    cards: shownCards.flatMap((card) => (Object.hasOwn(marks.cards, card.id) ? [{ cardId: card.id, restsOnRemade: toRemadeCards(marks.cards[card.id]!) }] : [])),
    findings: [...new Set(findings)].flatMap((finding) => (Object.hasOwn(marks.findings, finding) ? [{ finding, restsOnRemade: toRemadeCards(marks.findings[finding]!) }] : [])),
  };
}

/** The strings that a run wrote to its log `runLogFile` as lines {<field>: <string>}. */
async function readRunLogStrings(boardFolder: string, runLogFile: string, field: string): Promise<string[]> {
  const logPath = await verifyConfinedPath(boardFolder, `${RUN_LOGS_FOLDER}/${path.basename(runLogFile)}`, [RUN_LOGS_FOLDER]);
  if (logPath === undefined) return [];
  const strings: string[] = [];
  const handle = await open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return [];
    // The agent program's own output fills the run's log too, so it is read a line at a time.
    for await (const line of handle.readLines({ encoding: "utf8", autoClose: false })) {
      if (!line.includes(`"${field}"`)) continue;
      const parsed = parseJson(line);
      if (isJsonObject(parsed) && typeof parsed[field] === "string") strings.push(parsed[field]);
    }
  } finally {
    await handle.close();
  }
  return strings;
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
  return processes;
}

function readSuggestionInfo(record: Record<string, unknown>, addedSources?: string[]): SuggestionCardInfo | undefined {
  const fields = readCardRecordFields(record);
  if (fields.kind !== "suggestion" || fields.link === undefined) return undefined;
  return {
    kind: "paper",
    link: fields.link,
    ...(addedSources !== undefined && addedSources.length > 0 ? { addedSources } : {}),
  };
}

/** Returns the card ids that the lines of the run's log `runLogFile` withdraw with a reason, each once. */
async function readWithdrawnQuestions(boardFolder: string, runLogFile: string): Promise<string[]> {
  const logPath = await verifyConfinedPath(boardFolder, `${RUN_LOGS_FOLDER}/${path.basename(runLogFile)}`, [RUN_LOGS_FOLDER]);
  if (logPath === undefined) return [];
  const cardIds = new Set<string>();
  const handle = await open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return [];
    // The agent program's own output fills the run's log too, so it is read a line at a time.
    for await (const line of handle.readLines({ encoding: "utf8", autoClose: false })) {
      if (!line.includes('"withdrawnQuestion"')) continue;
      const parsed = parseJson(line);
      if (
        isJsonObject(parsed) &&
        typeof parsed.withdrawnQuestion === "string" &&
        isValidCardId(parsed.withdrawnQuestion) &&
        typeof parsed.reason === "string" &&
        parsed.reason.trim() !== ""
      ) {
        cardIds.add(parsed.withdrawnQuestion);
      }
    }
  } finally {
    await handle.close();
  }
  return [...cardIds];
}

/** Lists the card files and the sources of the board, once per board read, verifying both folders are real confined directories. */
async function readCardContextWithHashes(
  boardFolder: string,
  appDataFolder?: string,
): Promise<{ context: BoardCardContext; userCardHashes: UserCardHashMap | undefined; hasVerifiedSourcesDir: boolean }> {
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
  const sourceFiles =
    sourcesDir === undefined ? [] : ((await listConfinedDirectoryEntries(boardFolder, [SOURCES_FOLDER])) ?? []).filter((entry) => entry.kind === "file");
  // Mac programs write some names with separate accents; an agent program may write them composed.
  const sourceNames = new Map(sourceFiles.map((entry) => [entry.name.normalize("NFC"), entry.name]));
  const { sourceDigests, cardSourceDigests } = await readSourceVersions(boardFolder, sourceFiles, appDataFolder);
  const userCardHashes = appDataFolder !== undefined ? await readAppUserCardHashes(boardFolder, appDataFolder) : undefined;
  const userCardIds = new Set(
    userCardHashes !== undefined ? Object.keys(userCardHashes) : await readUserCards(boardFolder),
  );
  const cardsBeforeEvidenceRules = await readCardsBeforeRules(boardFolder, cardIds, appDataFolder, CARDS_BEFORE_EVIDENCE_RULES_FILE, ["direction", "question"]);
  const cardsBeforeResultRules = await readCardsBeforeRules(boardFolder, cardIds, appDataFolder, CARDS_BEFORE_RESULT_RULES_FILE, ["insight", "direction", "question"]);
  const cardsBeforeShortQuestionRules = await readCardsBeforeRules(boardFolder, cardIds, appDataFolder, CARDS_BEFORE_SHORT_QUESTION_RULES_FILE, ["question"]);
  return {
    context: {
      sourcesFolder,
      sourceNames,
      cardIds,
      userCardIds,
      cardsBeforeEvidenceRules,
      cardsBeforeResultRules,
      cardsBeforeShortQuestionRules,
      startUpQuestionCards: await readStartUpQuestionCardHashes(boardFolder, appDataFolder),
      sourceDigests,
      cardSourceDigests,
      newCardSourceDigests: new Map(),
      shownCardRecords: new Map(),
    },
    userCardHashes,
    hasVerifiedSourcesDir: sourcesDir !== undefined,
  };
}

/**
 * The one place that decides which cards are shown. A card needs a card file that ends with </html>, a card record
 * that is a JSON object, and a width of 1, 2, 3 or 4 columns, it must pass the card checker, and it must not be in
 * the list of removed cards. A card rests only on cards that are shown, so the cards that rest on others are checked
 * again once more cards are shown, and a card resting on itself or on a circle of cards is never shown. A card file
 * is read again only when its stamp (size, change times and inode) changed, and why a card is not shown is logged
 * only when that changes. Given card ids, only those cards and the cards they rest on are checked, which decides
 * whether those cards are shown as a check of the whole board does.
 */
async function checkBoardCards(boardFolder: string, appDataFolder?: string, onlyCardIds?: readonly string[]): Promise<BoardCardChecks> {
  const { context, userCardHashes, hasVerifiedSourcesDir } = await readCardContextWithHashes(boardFolder, appDataFolder);
  const removedCardIds = await readRemovedCards(boardFolder, appDataFolder);
  const withheld = await readWithheldAnalysisCards(boardFolder, appDataFolder);
  const checks = new Map<string, CardCheck>();
  const cardIds = onlyCardIds === undefined ? context.cardIds : await listCardsRestedOn(boardFolder, onlyCardIds, new Set(context.cardIds));
  let unchecked = cardIds.filter((cardId) => !removedCardIds.includes(cardId) && !withheld.cardIds.includes(cardId) && !withheld.prefixes.some((prefix) => cardId.startsWith(prefix)));
  while (unchecked.length > 0) {
    const shownBefore = context.shownCardRecords.size;
    for (const cardId of unchecked) {
      const check = await checkCard(boardFolder, cardId, context, userCardHashes);
      checks.set(cardId, check);
      if ("card" in check) context.shownCardRecords.set(cardId, readCardRecordFields(check.card.record));
    }
    if (context.shownCardRecords.size === shownBefore) break;
    unchecked = unchecked.filter((cardId) => {
      const check = checks.get(cardId)!;
      return "problem" in check && check.restsOnCards;
    });
  }
  await keepCardSourceDigests(boardFolder, context, appDataFolder);
  const sourceChangedCardIds = findSourceChangedCards(checks);
  const shownCards = new Map<string, ShownCard>();
  const notShownCards = new Map<string, { problem: string; title?: string }>();
  for (const [cardId, check] of checks) {
    const problem = "problem" in check ? check.problem : undefined;
    if (check.fileCheck !== undefined) {
      if (problem !== undefined && problem !== check.fileCheck.lastProblem) {
        console.warn(`The card "${cardId}" in "${boardFolder}" is not shown: ${problem}.`);
      }
      check.fileCheck.lastProblem = problem;
      const linkProblem = "card" in check && check.card.record.kind === "direction" ? readDirectionResultLinks(context, check.card.record).problem : undefined;
      if (linkProblem !== undefined && linkProblem !== check.fileCheck.lastLinkProblem) {
        console.warn(`The card "${cardId}" in "${boardFolder}" is shown without a link: ${linkProblem}.`);
      }
      check.fileCheck.lastLinkProblem = linkProblem;
    }
    const title = check.fileCheck?.htmlCheck.title;
    if ("card" in check) shownCards.set(cardId, check.card);
    else notShownCards.set(cardId, { problem: check.problem, ...(title === undefined ? {} : { title }) });
  }
  return { context, hasVerifiedSourcesDir, removedCardIds, shownCards, notShownCards, sourceChangedCardIds };
}

/** The cards not shown because a source they were made from changed, and those that rest on one of them, as far as the checks reach. */
function findSourceChangedCards(checks: ReadonlyMap<string, CardCheck>): Set<string> {
  const notShown = [...checks].flatMap(([cardId, check]) => ("problem" in check ? [{ cardId, check }] : []));
  const cardIds = new Set(notShown.filter(({ check }) => check.isMadeFromChangedSource === true).map(({ cardId }) => cardId));
  for (let size = -1; size !== cardIds.size; ) {
    size = cardIds.size;
    for (const { cardId, check } of notShown) {
      if (check.restsOn?.some((restedOnId) => cardIds.has(restedOnId))) cardIds.add(cardId);
    }
  }
  return cardIds;
}

/**
 * A card as the card check sees it now: shown, with the hash of its card file, or not shown, with why. `madeFrom` holds
 * the hash of its card record and the digest of each source it was made from, once the check has recorded them; `title` is
 * the title its card file shows, when it has one.
 */
export type CheckedCard = ({ htmlSha256: string; madeFrom: CardSourceDigests } | { problem: string; madeFrom?: CardSourceDigests }) & { title?: string };

/** Checks the given cards and returns how the check sees each of them. */
export async function readCheckedCards(boardFolder: string, appDataFolder: string, cardIds: readonly string[]): Promise<Map<string, CheckedCard>> {
  const { context, shownCards, notShownCards } = await checkBoardCards(boardFolder, appDataFolder, cardIds);
  return new Map(
    cardIds.map((cardId): [string, CheckedCard] => {
      const madeFrom = context.newCardSourceDigests.get(cardId) ?? context.cardSourceDigests[cardId];
      const card = shownCards.get(cardId);
      if (card !== undefined) return [cardId, { htmlSha256: card.htmlSha256, madeFrom: madeFrom!, ...(card.title === undefined ? {} : { title: card.title }) }];
      const notShown = notShownCards.get(cardId);
      const problem = notShown?.problem ?? "it is not on the board";
      return [cardId, { problem, ...(madeFrom === undefined ? {} : { madeFrom }), ...(notShown?.title === undefined ? {} : { title: notShown.title }) }];
    }),
  );
}

/** The sources, the cards and the answers of a board when a run starts, as `tieRunCardsToSources` needs them. */
export interface SourceVersionsAtRunStart {
  /** The digest of each file in the sources folder, by its name in Unicode form NFC. */
  sourceDigests: ReadonlyMap<string, string>;
  /** Every card in the cards folder, and the version of each card that the card check tied to its sources. */
  cardVersions: ReadonlyMap<string, string | undefined>;
  /**
   * The latest answer to each answered question card, by the card id of the question: the number of the line of the log
   * of interactions that holds the answer, with its question, and that tells one answer to the question from another.
   */
  answers: Readonly<Record<string, number>>;
}

/**
 * Checks the board's cards and returns its sources and cards as they are now, when a run starts, with the answers in
 * the first `interactionLogLines` lines of the log of interactions, the lines that the run starts with.
 */
export async function readSourceVersionsAtRunStart(
  boardFolder: string,
  appDataFolder: string | undefined,
  interactionLogLines: number,
): Promise<SourceVersionsAtRunStart> {
  const { context } = await checkBoardCards(boardFolder, appDataFolder);
  const cardVersions = new Map(
    context.cardIds.map((cardId) => [cardId, (context.newCardSourceDigests.get(cardId) ?? context.cardSourceDigests[cardId])?.version]),
  );
  const logPath = await resolveInteractionLogPath(boardFolder, appDataFolder);
  const { latestAnswers } = await scanInteractionLogFile(logPath, boardFolder, false, interactionLogLines);
  const answers = Object.assign(emptyIdKeyedObject<number>(), Object.fromEntries([...latestAnswers].map(([cardId, answer]) => [cardId, answer.lineNumber])));
  return { sourceDigests: context.sourceDigests, cardVersions, answers };
}

/**
 * Ties the cards that a run made, those for which `isMadeByRun` holds and that the run changed, to the sources as
 * they were when the run started: the version the run read. A card made from a source that changed during the run is
 * then not shown, and a card made again from a changed source is. Each such card keeps the answers the run was given.
 */
export async function tieRunCardsToSources(
  boardFolder: string,
  appDataFolder: string | undefined,
  atRunStart: SourceVersionsAtRunStart,
  isMadeByRun: (cardId: string) => boolean,
): Promise<void> {
  const { context } = await checkBoardCards(boardFolder, appDataFolder);
  const cardIds = context.cardIds.filter(isMadeByRun);
  if (cardIds.length === 0) return;
  await queueBoardWork(boardFolder, appDataFolder, "source-digests", async () => {
    const digests = await readSourceDigests(boardFolder, appDataFolder);
    let isChanged = false;
    for (const cardId of cardIds) {
      const card = digests.cards[cardId];
      if (card === undefined || card.version === atRunStart.cardVersions.get(cardId)) continue;
      const sources = Object.entries(card.sources).map(([name, digest]) => [name, atRunStart.sourceDigests.get(name) ?? digest]);
      digests.cards[cardId] = {
        version: card.version,
        sources: Object.assign(emptyIdKeyedObject<string | null>(), Object.fromEntries(sources)),
        ...(Object.keys(atRunStart.answers).length === 0 ? {} : { answers: Object.assign(emptyIdKeyedObject<number>(), atRunStart.answers) }),
      };
      isChanged = true;
    }
    if (isChanged) await writeSourceDigests(boardFolder, digests, appDataFolder);
  });
}

/**
 * The question cards among those that `isMadeByRun` picks that the card checker does not show because a text of them is
 * too long to answer quickly (see `findLongQuestionProblem`).
 */
export async function readTooLongQuestionCardIds(boardFolder: string, appDataFolder: string | undefined, isMadeByRun: (cardId: string) => boolean): Promise<string[]> {
  const { notShownCards } = await checkBoardCards(boardFolder, appDataFolder);
  const cardIds: string[] = [];
  for (const [cardId, { problem }] of notShownCards) {
    if (!isMadeByRun(cardId)) continue;
    const record = parseJson((await readCardRecordText(boardFolder, cardId)) ?? "");
    if (!isJsonObject(record)) continue;
    const { kind, question, options, why } = readCardRecordFields(record);
    if (kind !== "question" || question === undefined || options === undefined) continue;
    const longQuestionProblem = findLongQuestionProblem({ question, options, why });
    if (longQuestionProblem !== undefined && problem.endsWith(longQuestionProblem)) cardIds.push(cardId);
  }
  return cardIds;
}

/** Returns a card that is shown; undefined for a card that is not. */
async function readShownCard(boardFolder: string, cardId: string, appDataFolder: string | undefined): Promise<ShownCard | undefined> {
  return (await checkBoardCards(boardFolder, appDataFolder, [cardId])).shownCards.get(cardId);
}

/**
 * Returns the title and the kind of a card that is shown, or of a pinned card that is not shown and that the user did
 * not remove, as the notice of pinned cards that are not shown lists it; undefined for any other card. The kind of a
 * card that is not shown is that of its card record, if it has one.
 */
async function readShownOrHiddenPinnedCard(
  boardFolder: string,
  cardId: string,
  appDataFolder: string | undefined,
): Promise<{ title?: string; kind?: unknown } | undefined> {
  const { shownCards, notShownCards } = await checkBoardCards(boardFolder, appDataFolder, [cardId]);
  const shown = shownCards.get(cardId);
  if (shown !== undefined) return { ...(shown.title === undefined ? {} : { title: shown.title }), kind: shown.record.kind };
  const notShown = notShownCards.get(cardId);
  if (notShown === undefined || !(await readInteractionDerivedState(boardFolder, appDataFolder)).pinnedCardIds.includes(cardId)) return undefined;
  const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
  const record = recordText === undefined ? undefined : parseJson(recordText);
  return { ...(notShown.title === undefined ? {} : { title: notShown.title }), ...(isJsonObject(record) ? { kind: record.kind } : {}) };
}

/**
 * The given card files and every card file they rest on, directly or through other cards, by their card records,
 * including the cards that the options of a question card rest on.
 */
export async function listCardsRestedOn(boardFolder: string, cardIds: readonly string[], cardFileIds: ReadonlySet<string>): Promise<string[]> {
  const found = new Set<string>();
  const unread = [...cardIds];
  while (unread.length > 0) {
    const cardId = unread.pop()!;
    if (found.has(cardId) || !cardFileIds.has(cardId)) continue;
    found.add(cardId);
    if (!CARD_ID_PATTERN.test(cardId)) continue;
    const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
    const record = recordText === undefined ? undefined : parseJson(recordText);
    if (!isJsonObject(record)) continue;
    const optionRestsOn = Array.isArray(record.options) ? record.options.map((option) => (isJsonObject(option) ? option.restsOn : undefined)) : [];
    for (const restsOn of [record.restsOn, ...optionRestsOn]) {
      if (Array.isArray(restsOn)) unread.push(...restsOn.filter((restsOnId): restsOnId is string => typeof restsOnId === "string"));
    }
  }
  return [...found].sort();
}

/** Writes a card's record and then its card file, so that the card is complete again once its card file is written. */
async function writeCardFiles(boardFolder: string, cardId: string, recordText: string, html: string): Promise<void> {
  await writeConfinedFile(boardFolder, [CARDS_FOLDER], cardId + CARD_RECORD_EXTENSION, recordText);
  await writeConfinedFile(boardFolder, [CARDS_FOLDER], cardId + CARD_FILE_EXTENSION, html);
}

/** Puts the files of the original of a remake back as they were before the run, where they changed or are gone. */
async function writeBackRemakeOriginal(boardFolder: string, original: RemakeOriginal): Promise<void> {
  const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, original.cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
  const html = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, original.cardId + CARD_FILE_EXTENSION], MAX_CARD_HTML_BYTES);
  if (recordText !== original.recordText || html !== original.html) await writeCardFiles(boardFolder, original.cardId, original.recordText, original.html);
}

/** Checks one card against the cards shown so far; see checkBoardCards. */
async function checkCard(boardFolder: string, cardId: string, context: BoardCardContext, userCardHashes?: UserCardHashMap): Promise<CardCheck> {
  if (!CARD_ID_PATTERN.test(cardId)) return { problem: "its card id is not valid", restsOnCards: false };
  const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
  if (recordText === undefined) return { problem: "it has no card record", restsOnCards: false };
  const expectedHashes = userCardHashes?.[cardId];
  const candidateUserCard =
    userCardHashes !== undefined
      ? expectedHashes !== undefined && sha256Text(recordText) === expectedHashes.jsonSha256
      : context.userCardIds.has(cardId);
  const check = await readCardFileCheck(boardFolder, cardId, candidateUserCard);
  if (check === undefined || !check.isComplete) return { problem: "its card file is not complete", restsOnCards: false };
  const verifiedUserCard =
    userCardHashes !== undefined
      ? candidateUserCard && expectedHashes !== undefined && check.htmlSha256 === expectedHashes.htmlSha256
      : candidateUserCard;
  const finalCheck =
    verifiedUserCard === candidateUserCard ? check : await readCardFileCheck(boardFolder, cardId, false);
  if (finalCheck === undefined || !finalCheck.isComplete) return { problem: "its card file is not complete", restsOnCards: false };
  const record = parseJson(recordText);
  if (!isJsonObject(record)) return { problem: "its card record is not a JSON object", fileCheck: finalCheck, restsOnCards: false };

  const effectiveContext =
    verifiedUserCard === context.userCardIds.has(cardId)
      ? context
      : {
          ...context,
          userCardIds: new Set([...context.userCardIds].filter((id) => id !== cardId)),
        };

  const widthText = finalCheck.htmlCheck.widthText;
  const width = widthText === undefined ? 1 : CARD_WIDTHS.find((width) => String(width) === widthText.trim());
  const version = hashCardVersion(recordText, finalCheck.htmlSha256);
  const problem =
    width === undefined
      ? `it asks for width "${widthText}", not 1, 2, 3 or 4`
      : ((await findCardProblem(effectiveContext, finalCheck.htmlCheck, record, cardId)) ?? findSourceVersionProblem(context, cardId, version, record));
  if (problem !== undefined) {
    return {
      problem,
      fileCheck: finalCheck,
      restsOnCards: record.kind === "insight" || record.kind === "direction" || record.kind === "question",
      ...(isMadeFromChangedSource(context, cardId, version) ? { isMadeFromChangedSource: true } : {}),
      restsOn: readCardRecordFields(record).restsOn ?? [],
    };
  }
  return {
    card: {
      width: width!,
      version: `${finalCheck.version!}.${sha256Text(recordText)}`,
      htmlSha256: finalCheck.htmlSha256,
      ...(finalCheck.htmlCheck.title === undefined ? {} : { title: finalCheck.htmlCheck.title }),
      record,
    },
    fileCheck: finalCheck,
  };
}

/** What the card record holds of an analysis suggestion card: "code" and no "link"; undefined for any other card record. */
async function readAnalysisSuggestionRecord(boardFolder: string, cardId: string): Promise<Omit<AnalysisSuggestion, "cardId" | "title"> | undefined> {
  const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
  const record = recordText === undefined ? undefined : parseJson(recordText);
  if (!isJsonObject(record)) return undefined;
  const fields = readCardRecordFields(record);
  if (fields.kind !== "suggestion" || fields.link !== undefined || fields.code === undefined) return undefined;
  return {
    code: fields.code,
    ...(fields.reason === undefined ? {} : { reason: fields.reason }),
    ...(fields.packages === undefined ? {} : { packages: fields.packages }),
  };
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
    lastLinkProblem: known?.lastLinkProblem,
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

/** The cards of runs of analysis plans that are not shown; see WITHHELD_ANALYSIS_CARDS_FILE. */
interface WithheldAnalysisCards {
  prefixes: string[];
  cardIds: string[];
}

async function readWithheldAnalysisCards(boardFolder: string, appDataFolder?: string): Promise<WithheldAnalysisCards> {
  const text = await readAppStateText(boardFolder, WITHHELD_ANALYSIS_CARDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  if (parsed === undefined) return { prefixes: [], cardIds: [] };
  const isTextList = (list: unknown): list is string[] => Array.isArray(list) && list.every((item) => typeof item === "string" && item !== "");
  if (isTextList(parsed)) return { prefixes: parsed, cardIds: [] };
  if (isJsonObject(parsed) && isTextList(parsed.prefixes) && isTextList(parsed.cardIds)) return { prefixes: parsed.prefixes, cardIds: parsed.cardIds };
  console.warn(`The ${WITHHELD_ANALYSIS_CARDS_FILE} in "${boardFolder}" is not a record of withheld cards; ignoring malformed data.`);
  return { prefixes: [], cardIds: [] };
}

/**
 * The cards of the runs of analysis plans that failed or were stopped, from the copies of their records that the board
 * folder carries: each run's card id prefix and the cards its record names. At most MAX_RUN_RECORDS_EXAMINED folders.
 */
async function findUnsuccessfulAnalysisCards(boardFolder: string): Promise<WithheldAnalysisCards> {
  const withheld: WithheldAnalysisCards = { prefixes: [], cardIds: [] };
  const analysesSegments = ANALYSES_WORK_FOLDER.split("/");
  let entriesLeft = MAX_RUN_RECORDS_EXAMINED;
  for (const specEntry of (await listConfinedDirectoryEntries(boardFolder, analysesSegments)) ?? []) {
    if (specEntry.kind !== "dir") continue;
    const runsSegments = [...analysesSegments, specEntry.name, SPEC_RUNS_FOLDER_NAME];
    for (const runEntry of (await listConfinedDirectoryEntries(boardFolder, runsSegments)) ?? []) {
      if (entriesLeft-- <= 0) return withheld;
      if (runEntry.kind !== "dir") continue;
      const record = parseJson((await readConfinedTextFile(boardFolder, [...runsSegments, runEntry.name, SPEC_RUN_MANIFEST_FILE], MAX_METADATA_BYTES)) ?? "");
      if (!isJsonObject(record) || (record.outcome !== "failed" && record.outcome !== "stopped") || record.runId !== runEntry.name) continue;
      withheld.prefixes.push(specRunCardIdPrefix(runEntry.name));
      if (Array.isArray(record.cardIds)) withheld.cardIds.push(...record.cardIds.filter((cardId): cardId is string => typeof cardId === "string" && isValidCardId(cardId)));
    }
  }
  return withheld;
}

/** Run-scoped card-ID prefix (`r-<6hex>-`) of the cards a run of a spec makes, so that a rerun never overwrites the cards of an earlier run. */
export function specRunCardIdPrefix(runId: string): string {
  return `r-${runId.replace(/^tr-/, "").slice(0, 6)}-`;
}

/** The import of a board folder reads the records of at most this many runs of analysis plans. */
const MAX_RUN_RECORDS_EXAMINED = 1000;

async function writeWithheldAnalysisCards(boardFolder: string, withheld: WithheldAnalysisCards, appDataFolder?: string): Promise<void> {
  const text = JSON.stringify(withheld, null, 2) + "\n";
  if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], WITHHELD_ANALYSIS_CARDS_FILE, text);
  else await writeAppStatePrivateOnly(boardFolder, WITHHELD_ANALYSIS_CARDS_FILE, text, appDataFolder);
}

/** Writes the list of removed cards, and keeps the kind of each card it adds, so that the kind outlives the card's files. */
async function writeRemovedCards(boardFolder: string, cardIds: string[], appDataFolder?: string): Promise<void> {
  const keptKinds = await readRemovedCardKinds(boardFolder, appDataFolder);
  // A card brought back loses its kept kind, and gets the kind of its card record then if it is removed again.
  const kinds = emptyIdKeyedObject<CardKind>();
  for (const cardId of cardIds.filter((id) => CARD_ID_PATTERN.test(id))) {
    const recordText = keptKinds[cardId] === undefined ? await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES) : undefined;
    const record = recordText === undefined ? undefined : parseJson(recordText);
    const kind = keptKinds[cardId] ?? (isJsonObject(record) && isCardKind(record.kind) ? record.kind : undefined);
    if (kind !== undefined) kinds[cardId] = kind;
  }
  if (JSON.stringify(kinds) !== JSON.stringify(keptKinds)) {
    const text = JSON.stringify(kinds, null, 2) + "\n";
    if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], REMOVED_CARD_KINDS_FILE, text);
    else await writeAppStatePrivateOnly(boardFolder, REMOVED_CARD_KINDS_FILE, text, appDataFolder);
  }
  await writeAppStateText(boardFolder, REMOVED_CARDS_FILE, JSON.stringify(cardIds, null, 2) + "\n", appDataFolder);
}

/** The kinds that `writeRemovedCards` kept, by card id; none for a card removed before the app kept them. */
async function readRemovedCardKinds(boardFolder: string, appDataFolder?: string): Promise<Record<string, CardKind>> {
  const text = await readAppStateText(boardFolder, REMOVED_CARD_KINDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  const kinds = emptyIdKeyedObject<CardKind>();
  if (!isJsonObject(parsed)) return kinds;
  for (const [cardId, kind] of Object.entries(parsed)) if (isCardKind(kind)) kinds[cardId] = kind;
  return kinds;
}

/**
 * Reads the ordered list of the cards set aside without ever following symlinks.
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

/** The candidate cards of a board, kept in CANDIDATE_CARDS_FILE. */
export interface CandidateCards {
  /** Shown on the board, New, until the choice of a run makes them prominent or puts them under More results. */
  waiting: string[];
  /** Left out of a choice: shown under More results until the user moves them onto the board. */
  notChosen: string[];
  /** Moved from More results onto the board by the user: no later choice moves them again. */
  shownOnBoard: string[];
}

/** Reads the candidate cards; a missing or malformed file holds none, as on a board made before the app kept them. */
async function readCandidateCards(boardFolder: string, appDataFolder?: string): Promise<CandidateCards> {
  const text = await readAppStateText(boardFolder, CANDIDATE_CARDS_FILE, MAX_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  // A file written before the app kept the cards the user moved onto the board has no "shownOnBoard".
  const shownOnBoard = isJsonObject(parsed) && parsed.shownOnBoard === undefined ? [] : isJsonObject(parsed) ? parsed.shownOnBoard : undefined;
  if (!isJsonObject(parsed) || !isCardIdList(parsed.waiting) || !isCardIdList(parsed.notChosen) || !isCardIdList(shownOnBoard)) {
    if (text !== undefined) console.warn(`The ${CANDIDATE_CARDS_FILE} in "${boardFolder}" is not {"waiting": [card ids], "notChosen": [card ids], "shownOnBoard": [card ids]}; it counts as empty.`);
    return { waiting: [], notChosen: [], shownOnBoard: [] };
  }
  return { waiting: parsed.waiting.filter(isValidCardId), notChosen: parsed.notChosen.filter(isValidCardId), shownOnBoard: shownOnBoard.filter(isValidCardId) };
}

async function writeCandidateCards(boardFolder: string, candidates: CandidateCards, appDataFolder?: string): Promise<void> {
  await writeAppStateText(boardFolder, CANDIDATE_CARDS_FILE, JSON.stringify(candidates, null, 2) + "\n", appDataFolder);
}

/** Returns the cards among `cardIds` that can be candidates: extracted, computed and insight cards that pass the card checker. */
async function filterCandidateCardIds(boardFolder: string, cardIds: readonly string[], appDataFolder: string | undefined): Promise<string[]> {
  if (cardIds.length === 0) return [];
  const { shownCards } = await checkBoardCards(boardFolder, appDataFolder, cardIds);
  return [...new Set(cardIds)].filter((cardId) => {
    const kind = shownCards.get(cardId)?.record.kind;
    return isCardKind(kind) && CANDIDATE_CARD_KINDS.includes(kind);
  });
}

/** The cards that no choice may name, since the user placed them: pinned, with a thumbs up, set aside, moved onto the board, or added by the user. */
async function readUserPlacedCardIds(boardFolder: string, appDataFolder: string | undefined): Promise<Map<string, string>> {
  const { pinnedCardIds, thumbsUpCardIds } = await readInteractionDerivedState(boardFolder, appDataFolder);
  return new Map([
    ...(await readUserCards(boardFolder, appDataFolder)).map((cardId): [string, string] => [cardId, "which the user added"]),
    ...(await readCandidateCards(boardFolder, appDataFolder)).shownOnBoard.map((cardId): [string, string] => [cardId, "which the user moved onto the board"]),
    ...(await readDemotedCards(boardFolder, appDataFolder)).map((cardId): [string, string] => [cardId, "which the user set aside"]),
    ...thumbsUpCardIds.map((cardId): [string, string] => [cardId, "which the user gave a thumbs up"]),
    ...pinnedCardIds.map((cardId): [string, string] => [cardId, "which the user pinned"]),
  ]);
}

/** What a run of the app's choice of prominent cards appends to the run's log, as one JSON line, when the app ignores the choice. */
export interface RefusedChoice {
  /** Why the app ignored the choice, in one sentence. */
  refusedChoice: string;
}

/** What a prompt run's refusal of a new extracted card that repeats a crop on the board appends to the run's log, as one JSON line. */
export interface RefusedCard {
  /** Which card was refused, why, and which existing card to name instead, in two sentences. */
  refusedCard: string;
}

/** What a prompt run appends to the run's log, as one JSON line, for a card it named as an answer that the app dropped. */
export interface DroppedNamedCard {
  /** Which name was dropped and why, in one sentence. */
  droppedNamedCard: string;
}

/**
 * The most words of a sentence a run gives for the user to read: for a card it names as an answer, where a longer one is
 * replaced by `describeExistingCard`, and on why the cards Redo these left do not depend on the changed answer.
 */
export const MAX_RUN_SENTENCE_WORDS = 60;

/** The sentence of a run of Redo these on why the cards it left do not depend on the changed answer, with its spaces made single; "" when it wrote none. */
function makeRedoSentenceSingleLine(sentenceText: string | undefined): string {
  return (sentenceText ?? "").replace(/\s+/g, " ").trim();
}

/** Whether the app keeps the sentence of a run of Redo these (see `makeRedoSentenceSingleLine`): it has at most MAX_RUN_SENTENCE_WORDS words. */
export function isRedoSentenceKept(sentenceText: string | undefined): boolean {
  const sentence = makeRedoSentenceSingleLine(sentenceText);
  return sentence !== "" && sentence.split(" ").length <= MAX_RUN_SENTENCE_WORDS;
}

/** The app's sentence for an existing card that answers a prompt, from its card record. */
function describeExistingCard(record: Record<string, unknown>): string {
  const { kind, source, page, figure, inputFiles } = readCardRecordFields(record);
  if (kind === "extracted") return `It already shows ${figure!.replace(/\s+/g, " ").trim()} on page ${page} of ${source}.`;
  if (kind === "computed" && inputFiles !== undefined && inputFiles.length > 0) return `It already shows a result computed from ${inputFiles.join(", ")}.`;
  return "It is a card that already exists.";
}

/**
 * Names the crop that an extracted card shows by its source and page as written and its figure with case, spaces and
 * the words "Figure" and "Fig." made alike, so that "Figure 1b" and "fig. 1B" name the same crop and "Figure 1c" another
 * one; undefined for any other card.
 */
function nameCrop(record: Record<string, unknown>): string | undefined {
  const { kind, source, page, figure } = readCardRecordFields(record);
  if (kind !== "extracted") return undefined;
  const label = figure!.toLowerCase().replace(/\bfig(?:ure\b|\.|\b)/g, "fig").replace(/\s+/g, "");
  return JSON.stringify([source, page, label]);
}

/**
 * Checks a run's choice of prominent cards, `choiceText` as the run wrote it, against `candidateIds`, the candidates
 * that are shown and that the user did not place; returns the prominent card ids, or why the choice is ignored.
 * `promptText` is the prompt of a prompt run, which may get one prominent card per part.
 */
function checkProminentCardsChoice(
  choiceText: string | undefined,
  candidateIds: ReadonlySet<string>,
  userPlacedCardIds: ReadonlyMap<string, string>,
  promptText: string | undefined,
): { prominent: string[] } | { problem: string } {
  if (choiceText === undefined) return { problem: `the run wrote no ${PROMINENT_CARDS_FILE}` };
  const choice = parseJson(choiceText);
  if (!isJsonObject(choice) || !Array.isArray(choice.prominent) || !choice.prominent.every((cardId) => typeof cardId === "string")) {
    return { problem: `${PROMINENT_CARDS_FILE} is not {"prominent": [card ids]}` };
  }
  const prominent = choice.prominent as string[];
  if (new Set(prominent).size !== prominent.length) return { problem: "it names a card twice" };
  let limit = MAX_PROMINENT_CARDS;
  if (choice.promptParts !== undefined) {
    if (promptText === undefined) return { problem: "only a prompt run may name parts of its prompt" };
    const promptParts: unknown = choice.promptParts;
    if (!Array.isArray(promptParts) || !promptParts.every((part) => typeof part === "string")) return { problem: `its "promptParts" is not a list of texts` };
    const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
    const missingPart = promptParts.find((part) => part.trim() === "" || !normalize(promptText).includes(normalize(part)));
    if (missingPart !== undefined) return { problem: `the part ${JSON.stringify(missingPart)} is not in the prompt` };
    limit = Math.max(limit, new Set(promptParts.map(normalize)).size);
  }
  if (prominent.length > limit) return { problem: `it names ${prominent.length} cards, more than the limit of ${limit}` };
  for (const cardId of prominent) {
    const placement = userPlacedCardIds.get(cardId);
    if (placement !== undefined) return { problem: `it names the card ${JSON.stringify(cardId)}, ${placement}` };
    if (!candidateIds.has(cardId)) return { problem: `it names ${JSON.stringify(cardId)}, which is not a new candidate card that passed the card checker` };
  }
  return { prominent };
}

function emptyTargetedOutcomes(): TargetedOutcomes {
  return { remakes: emptyIdKeyedObject(), webSearches: emptyIdKeyedObject(), prompts: emptyIdKeyedObject(), sourceIngests: emptyIdKeyedObject(), handledLines: [], refusedLines: [] };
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
  const handledSet = new Set<number>();
  const remakes: Record<string, TargetedRemakeOutcome> = emptyIdKeyedObject();
  if (isJsonObject(parsed.remakes)) {
    for (const [cardId, raw] of Object.entries(parsed.remakes)) {
      if (!isValidCardId(cardId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      remakes[cardId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
      handledSet.add(raw.lineNumber);
    }
  }
  const webSearches: Record<string, TargetedWebSearchOutcome> = emptyIdKeyedObject();
  if (isJsonObject(parsed.webSearches)) {
    for (const [runId, raw] of Object.entries(parsed.webSearches)) {
      if (!isValidCardId(runId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      webSearches[runId] = { lineNumber: raw.lineNumber, outputCardIds: raw.outputCardIds.filter(isValidCardId) };
      handledSet.add(raw.lineNumber);
    }
  }
  const prompts: Record<string, TargetedPromptOutcome> = emptyIdKeyedObject();
  if (isJsonObject(parsed.prompts)) {
    for (const [runId, raw] of Object.entries(parsed.prompts)) {
      if (!isValidCardId(runId) || !isJsonObject(raw)) continue;
      if (typeof raw.lineNumber !== "number" || !Number.isInteger(raw.lineNumber) || raw.lineNumber < 1) continue;
      if (!isCardIdList(raw.outputCardIds)) continue;
      const namedCards = Array.isArray(raw.namedCards)
        ? raw.namedCards.flatMap((name) =>
            isJsonObject(name) && typeof name.cardId === "string" && isValidCardId(name.cardId) && typeof name.sentence === "string"
              ? [{ cardId: name.cardId, sentence: name.sentence }]
              : [],
          )
        : [];
      prompts[runId] = {
        lineNumber: raw.lineNumber,
        outputCardIds: raw.outputCardIds.filter(isValidCardId),
        ...(namedCards.length === 0 ? {} : { namedCards }),
      };
      handledSet.add(raw.lineNumber);
    }
  }
  const sourceIngests: Record<string, TargetedSourceIngestOutcome> = emptyIdKeyedObject();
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
  const refusedSet = new Set<number>();
  if (Array.isArray(parsed.refusedLines)) {
    for (const line of parsed.refusedLines) {
      if (typeof line === "number" && Number.isInteger(line) && line >= 1) refusedSet.add(line);
    }
  }
  return {
    remakes,
    webSearches,
    prompts,
    sourceIngests,
    handledLines: [...handledSet].sort((a, b) => a - b),
    refusedLines: [...refusedSet].sort((a, b) => a - b),
  };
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

/** The work queued on the app-private files of each board, by the folder that holds them and the queue's name. */
const boardWorkQueues = new Map<string, Promise<void>>();

/**
 * Runs `work` after the work queued before it in the queue `queueName` of the board, so that a read that repairs a
 * file and a write of that file never interleave. Work in a queue never queues work in the same queue: it would wait for itself.
 */
async function queueBoardWork<T>(
  boardFolder: string,
  appDataFolder: string | undefined,
  queueName:
    | "interaction-state"
    | "source-digests"
    | typeof CARDS_BEFORE_EVIDENCE_RULES_FILE
    | typeof CARDS_BEFORE_RESULT_RULES_FILE
    | typeof CARDS_BEFORE_SHORT_QUESTION_RULES_FILE
    | typeof DIRECTION_CARDS_FILE
    | MemoryFileKind,
  work: () => Promise<T>,
): Promise<T> {
  const folder =
    appDataFolder === undefined
      ? await realpath(boardFolder).catch(() => path.resolve(boardFolder))
      : await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  const key = `${queueName}\0${folder}`;
  const result = (boardWorkQueues.get(key) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => {},
    () => {},
  );
  boardWorkQueues.set(key, tail);
  void tail.then(() => {
    if (boardWorkQueues.get(key) === tail) boardWorkQueues.delete(key);
  });
  return result;
}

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
/** The file in a run's folder for its rewrites where the run proposes changes to stated lines of the interest profile. */
export const STATED_LINE_PROPOSALS_FILE = "stated-line-proposals.json";

/**
 * Creates a fresh app-private folder outside `boardFolder` for one run's rewrites of the board's memory, the only folder
 * outside the board that the run may write to besides the package cache. It lies in the board's folder under the app's
 * memory staging folder; `removeMemoryCandidateFolder` removes it once the run's agent program has ended.
 */
export async function createMemoryCandidateFolder(boardFolder: string, appDataFolder?: string, fallbackDataFolder?: string): Promise<string> {
  const stagingRoot = path.join(appDataFolder ?? fallbackDataFolder ?? tmpdir(), MEMORY_STAGING_FOLDER);
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const boardKey =
    appDataFolder === undefined
      ? createHash("sha256").update(await requireRealDirectory(boardFolder)).digest("hex").slice(0, 32)
      : path.basename(await ensureAppBoardStateInitialized(boardFolder, appDataFolder));
  const realStagingRoot = await requireRealDirectory(stagingRoot);
  await mkdir(path.join(realStagingRoot, boardKey), { recursive: true, mode: 0o700 });
  const boardStagingFolder = await requireRealDirectory(path.join(realStagingRoot, boardKey));
  const runFolder = await realpath(await mkdtemp(path.join(boardStagingFolder, "run-")));
  if (path.dirname(boardStagingFolder) !== realStagingRoot || path.dirname(runFolder) !== boardStagingFolder) {
    throw new NotARealFolder(`The folder for a run's rewrites of the board's memory, "${runFolder}", is not inside "${realStagingRoot}".`);
  }
  return runFolder;
}

/** Removes a folder that `createMemoryCandidateFolder` made, with what the run wrote in it. */
export async function removeMemoryCandidateFolder(runFolder: string): Promise<void> {
  await removeConfinedTree(path.dirname(runFolder), [path.basename(runFolder)]);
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
  // Only the records `findAppBoardStateFolder` found for this folder: an index entry of the same path or folder number can belong to another board.
  const stateIdsToRemove = new Set<string>();
  if (stateDir !== undefined) {
    const candidateId = path.basename(stateDir);
    if (STATE_ID_PATTERN.test(candidateId)) stateIdsToRemove.add(candidateId);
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
      // Kept for another folder number, they may be the records of a board that was moved, so they are kept.
      sharedStateIds.add(value);
      console.warn(`The private records ${value} of the deleted board folder "${realBoard}" are kept, since they may belong to another board folder.`);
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

/** `stateId` when it is a well-formed id whose private state folder exists. */
async function existingStateId(appDataFolder: string, stateId: string | undefined): Promise<string | undefined> {
  if (stateId === undefined || !STATE_ID_PATTERN.test(stateId)) return undefined;
  const stats = await lstat(path.join(appDataFolder, APP_STATE_FOLDER, stateId)).catch(() => undefined);
  return stats !== undefined && !stats.isSymbolicLink() && stats.isDirectory() ? stateId : undefined;
}

/**
 * Records in the folder index that the board folder at `realBoard`, with folder number `inodeKey`, has the private
 * state `stateId`, and drops the entries of other paths for `stateId` that no longer lead to this folder, as after a rename.
 */
async function recordBoardStateId(
  appDataFolder: string,
  index: Record<string, string>,
  realBoard: string,
  inodeKey: string | undefined,
  stateId: string,
): Promise<void> {
  let changed = false;
  for (const [otherPath, otherId] of Object.entries(index)) {
    if (otherId !== stateId || otherPath === realBoard || otherPath.startsWith("inode:")) continue;
    const otherInodeKey = await boardFolderInodeKey(otherPath);
    if (inodeKey === undefined || otherInodeKey !== inodeKey) {
      delete index[otherPath];
      changed = true;
    }
  }
  if (index[realBoard] !== stateId) {
    index[realBoard] = stateId;
    changed = true;
  }
  if (inodeKey !== undefined && index[inodeKey] !== stateId) {
    index[inodeKey] = stateId;
    changed = true;
  }
  if (changed) await writeFolderStateIndex(appDataFolder, index).catch(() => {});
}

/** Per board folder, the last finding of its private records or giving it fresh ones, so that a board gets one identifier. */
const boardStateAssignments = new Map<string, Promise<unknown>>();

/** The folder of the board's private records; a board with none here yet, such as one imported from another installation, gets fresh ones. */
async function appBoardStateFolder(boardFolder: string, appDataFolder: string): Promise<string> {
  const realBoard = await requireRealDirectory(boardFolder);
  const key = `${appDataFolder}\0${realBoard}`;
  const assignment = (boardStateAssignments.get(key) ?? Promise.resolve()).then(
    async () => (await findAppBoardStateFolder(boardFolder, appDataFolder)) ?? (await registerBoardStateId(boardFolder, randomBytes(16).toString("hex"), appDataFolder)),
  );
  const tail = assignment.catch(() => {});
  boardStateAssignments.set(key, tail);
  void tail.then(() => {
    if (boardStateAssignments.get(key) === tail) boardStateAssignments.delete(key);
  });
  return await assignment;
}

/** The folder of the board's private records that this installation keeps; undefined when it keeps none for the board. */
async function findAppBoardStateFolder(boardFolder: string, appDataFolder: string): Promise<string | undefined> {
  const realBoard = await requireRealDirectory(boardFolder);
  const index = await readFolderStateIndex(appDataFolder);
  const inodeKey = await boardFolderInodeKey(realBoard);
  const board = await readBoardFile(boardFolder);
  const byInode = await existingStateId(appDataFolder, inodeKey === undefined ? undefined : index[inodeKey]);
  const byPath = await existingStateId(appDataFolder, index[realBoard]);
  const byFile = await existingStateId(appDataFolder, board?.stateId);
  // The folder's (dev, ino) is checked first: another board can have taken the folder's earlier name. The earlier name
  // alone is not trusted when board.json names a different board, which may come from another installation, nor, for
  // an older board.json that names none, when the records were kept for another folder number.
  const isKeptForOtherFolder = (stateId: string) => Object.entries(index).some(([key, id]) => id === stateId && key.startsWith("inode:") && key !== inodeKey);
  const byPathOfThisBoard =
    byPath !== undefined && (board?.stateId === byPath || (board?.stateId === undefined && !isKeptForOtherFolder(byPath))) ? byPath : undefined;
  const recordedId = byInode ?? byPathOfThisBoard;
  if (recordedId !== undefined) {
    if (byFile !== undefined && byFile !== recordedId) {
      throw new BoardRecordsConflict(
        `Deep Dive did not open the folder "${path.basename(realBoard)}" because it matches the records of two different boards. Nothing was changed.`,
      );
    }
    // Found by the earlier name alone, the folder may be a copy that took the name: when a board folder beside it has the
    // folder number kept for these records, that folder is the original and keeps them, and the copy gets fresh ones.
    const otherFolderNumbers = Object.entries(index).filter(([key, id]) => id === recordedId && key.startsWith("inode:") && key !== inodeKey);
    if (byInode === undefined && otherFolderNumbers.length > 0) {
      for (const entry of await readdir(path.dirname(realBoard), { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === path.basename(realBoard)) continue;
        const folderNumber = await boardFolderInodeKey(path.join(path.dirname(realBoard), entry.name));
        if (otherFolderNumbers.some(([key]) => key === folderNumber)) return undefined;
      }
    }
    await recordBoardStateId(appDataFolder, index, realBoard, inodeKey, recordedId);
    return path.join(appDataFolder, APP_STATE_FOLDER, recordedId);
  }
  // Support manual folder rename/copy: adopt board.json's stateId ONLY if its private state directory already exists
  // and is not owned by a different still-existing board folder.
  if (byFile !== undefined) {
    let ownedElsewhere = false;
    for (const [otherPath, otherId] of Object.entries(index)) {
      if (otherPath.startsWith("inode:")) continue;
      if (otherId === byFile && otherPath !== realBoard) {
        const otherExists = await lstat(otherPath).then((s) => !s.isSymbolicLink() && s.isDirectory(), () => false);
        if (otherExists) {
          ownedElsewhere = true;
          break;
        }
      }
    }
    if (!ownedElsewhere) {
      await recordBoardStateId(appDataFolder, index, realBoard, inodeKey, byFile);
      return path.join(appDataFolder, APP_STATE_FOLDER, byFile);
    }
  }
  // Version 0.1.1 kept a board's records under a hash of its folder's path, before the folder index and board.json
  // named them: they are the records of an older board.json that names none, unless the index keeps them for a folder.
  const legacyKey = createHash("sha256").update(realBoard).digest("hex").slice(0, 32);
  if (board?.stateId === undefined && (await existingStateId(appDataFolder, legacyKey)) !== undefined && !Object.values(index).includes(legacyKey)) {
    return path.join(appDataFolder, APP_STATE_FOLDER, legacyKey);
  }
  return undefined;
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
export async function ensureAppBoardStateInitialized(boardFolder: string, appDataFolder: string): Promise<string> {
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
    // A board folder brought into the app keeps off the board the cards of the failed and stopped runs of analysis plans it carries.
    if ((await readConfinedTextFile(stateDir, [WITHHELD_ANALYSIS_CARDS_FILE], MAX_METADATA_BYTES)) === undefined) {
      await writePrivateStateFile(stateDir, WITHHELD_ANALYSIS_CARDS_FILE, JSON.stringify(await findUnsuccessfulAnalysisCards(boardFolder), null, 2) + "\n", true);
    }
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
      const hashes: UserCardHashMap = emptyIdKeyedObject();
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
  const result: UserCardHashMap = emptyIdKeyedObject();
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
  return emptyIdKeyedObject();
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
  if (text === undefined) return emptyIdKeyedObject();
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

/** Whether a folder in the boards folder can be a board, whose id is its name: the app opens none whose name starts with a dot or holds a slash, a backslash or a NUL. */
function isBoardFolderName(name: string): boolean {
  return name !== "" && !name.startsWith(".") && !/[/\\]/.test(name) && !name.includes("\0");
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
  const result: SuggestionSourcesMap = emptyIdKeyedObject();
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
    return emptyIdKeyedObject();
  }
  const text = await readConfinedTextFile(boardFolder, [SUGGESTION_SOURCES_FILE], MAX_METADATA_BYTES);
  return (text === undefined ? undefined : parseSuggestionSourcesMap(text)) ?? emptyIdKeyedObject();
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

/**
 * Returns the cards of the kinds `kinds` that were on the board before the card checker asked what the rules kept in
 * `rulesFile` ask, by card id, with the hash of their card records. A board that has no record of them yet, one made by
 * an earlier version, gets it now from the cards `cardIds`.
 */
async function readCardsBeforeRules(
  boardFolder: string,
  cardIds: readonly string[],
  appDataFolder: string | undefined,
  rulesFile: typeof CARDS_BEFORE_EVIDENCE_RULES_FILE | typeof CARDS_BEFORE_RESULT_RULES_FILE | typeof CARDS_BEFORE_SHORT_QUESTION_RULES_FILE,
  kinds: readonly CardKind[],
): Promise<Map<string, string>> {
  const folder = appDataFolder === undefined ? boardFolder : await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
  const readRecorded = async () => {
    for (const fileName of [rulesFile, `${rulesFile}.bak`]) {
      const text = await readConfinedTextFile(folder, [fileName], MAX_METADATA_BYTES);
      const parsed = text === undefined ? undefined : parseJson(text);
      if (isJsonObject(parsed)) return new Map(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    }
    return undefined;
  };
  const recorded = await readRecorded();
  if (recorded !== undefined) return recorded;
  return queueBoardWork(boardFolder, appDataFolder, rulesFile, async () => {
    // Another read may have recorded them while this one waited; the cards on the board now may be newer.
    const recordedMeanwhile = await readRecorded();
    if (recordedMeanwhile !== undefined) return recordedMeanwhile;
    const hashes = emptyIdKeyedObject<string>();
    for (const cardId of cardIds.filter((id) => CARD_ID_PATTERN.test(id))) {
      const recordText = await readConfinedTextFile(boardFolder, [CARDS_FOLDER, cardId + CARD_RECORD_EXTENSION], MAX_CARD_RECORD_BYTES);
      const record = recordText === undefined ? undefined : parseJson(recordText);
      if (isJsonObject(record) && isCardKind(record.kind) && kinds.includes(record.kind)) hashes[cardId] = hashCardRecord(record);
    }
    const content = JSON.stringify(hashes, null, 2) + "\n";
    if (appDataFolder === undefined) await writeConfinedFile(boardFolder, [], rulesFile, content);
    else await writeAppStatePrivateOnly(boardFolder, rulesFile, content, appDataFolder, true);
    return new Map(Object.entries(hashes));
  });
}

/** The start-up question cards the app wrote, by card id, with the hash of their card records; none on a board made before the app kept them. */
async function readStartUpQuestionCardHashes(boardFolder: string, appDataFolder: string | undefined): Promise<Map<string, string>> {
  const text = await readAppStateText(boardFolder, START_UP_QUESTION_CARDS_FILE, MAX_SMALL_METADATA_BYTES, appDataFolder);
  const parsed = text === undefined ? undefined : parseJson(text);
  return isJsonObject(parsed) ? new Map(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : new Map();
}

/** Source digests keyed in objects without a prototype, so that a source or card named like a property of every object is an entry like any other. */
function makeEmptySourceDigests(): SourceDigests {
  return { sources: emptyIdKeyedObject(), cards: emptyIdKeyedObject() };
}

function parseSourceDigests(text: string): SourceDigests | undefined {
  const parsed = parseJson(text);
  if (!isJsonObject(parsed) || !isJsonObject(parsed.sources) || !isJsonObject(parsed.cards)) return undefined;
  const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const result = makeEmptySourceDigests();
  for (const [name, source] of Object.entries(parsed.sources)) {
    if (!isJsonObject(source) || !isDigest(source.digest)) continue;
    result.sources[name] = { digest: source.digest, ...(typeof source.stamp === "string" ? { stamp: source.stamp } : {}) };
  }
  for (const [cardId, card] of Object.entries(parsed.cards)) {
    if (!isValidCardId(cardId) || !isJsonObject(card) || !isDigest(card.version) || !isJsonObject(card.sources)) continue;
    const sources = Object.entries(card.sources);
    if (!sources.every(([, digest]) => digest === null || isDigest(digest))) continue;
    const answers = isJsonObject(card.answers)
      ? Object.entries(card.answers).filter((entry): entry is [string, number] => isValidCardId(entry[0]) && Number.isInteger(entry[1]) && (entry[1] as number) >= 1)
      : [];
    result.cards[cardId] = {
      version: card.version,
      sources: Object.assign(emptyIdKeyedObject<string | null>(), Object.fromEntries(sources)),
      ...(answers.length === 0 ? {} : { answers: Object.assign(emptyIdKeyedObject<number>(), Object.fromEntries(answers)) }),
    };
  }
  return result;
}

async function readSourceDigests(boardFolder: string, appDataFolder?: string): Promise<SourceDigests> {
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    for (const fileName of [SOURCE_DIGESTS_FILE, `${SOURCE_DIGESTS_FILE}.bak`]) {
      const text = await readConfinedTextFile(stateDir, [fileName], MAX_METADATA_BYTES);
      const parsed = text === undefined ? undefined : parseSourceDigests(text);
      if (parsed !== undefined) return parsed;
    }
    return makeEmptySourceDigests();
  }
  const text = await readConfinedTextFile(boardFolder, [SOURCE_DIGESTS_FILE], MAX_METADATA_BYTES);
  return (text === undefined ? undefined : parseSourceDigests(text)) ?? makeEmptySourceDigests();
}

async function writeSourceDigests(boardFolder: string, digests: SourceDigests, appDataFolder?: string): Promise<void> {
  const content = JSON.stringify(digests, null, 2) + "\n";
  if (appDataFolder !== undefined) {
    await writeAppStatePrivateOnly(boardFolder, SOURCE_DIGESTS_FILE, content, appDataFolder, true);
    return;
  }
  await writeConfinedFile(boardFolder, [], SOURCE_DIGESTS_FILE, content);
}

/**
 * Takes the digest of each file in the sources folder whose stamp changed since its digest was taken, keeps it, and
 * returns the digest of every file there by its name in Unicode form NFC, with the sources of each card as kept.
 */
async function readSourceVersions(
  boardFolder: string,
  sourceFiles: readonly ConfinedDirectoryEntry[],
  appDataFolder: string | undefined,
): Promise<{ sourceDigests: Map<string, string>; cardSourceDigests: Record<string, CardSourceDigests> }> {
  return queueBoardWork(boardFolder, appDataFolder, "source-digests", async () => {
    const digests = await readSourceDigests(boardFolder, appDataFolder);
    const sourceDigests = new Map<string, string>();
    let isChanged = false;
    for (const file of sourceFiles) {
      const name = file.name.normalize("NFC");
      const known = digests.sources[name];
      if (known !== undefined && known.stamp !== undefined && known.stamp === file.stamp) {
        sourceDigests.set(name, known.digest);
        continue;
      }
      const taken = await digestConfinedFile(boardFolder, [SOURCES_FOLDER, file.name]);
      if (taken === undefined) continue;
      digests.sources[name] = { digest: taken.digest, stamp: taken.stamp };
      sourceDigests.set(name, taken.digest);
      isChanged = true;
    }
    if (isChanged) await writeSourceDigests(boardFolder, digests, appDataFolder);
    return { sourceDigests, cardSourceDigests: digests.cards };
  });
}

/** Keeps the sources of the cards read for the first time, or in a new version, and forgets the cards whose files are gone. */
async function keepCardSourceDigests(boardFolder: string, context: BoardCardContext, appDataFolder: string | undefined): Promise<void> {
  const cardIds = new Set(context.cardIds);
  const isStale = Object.keys(context.cardSourceDigests).some((cardId) => !cardIds.has(cardId));
  if (context.newCardSourceDigests.size === 0 && !isStale) return;
  await queueBoardWork(boardFolder, appDataFolder, "source-digests", async () => {
    const digests = await readSourceDigests(boardFolder, appDataFolder);
    for (const [cardId, card] of context.newCardSourceDigests) {
      // A card first read by another read at the same time keeps the sources that read saw first.
      if (digests.cards[cardId]?.version !== card.version) digests.cards[cardId] = card;
    }
    for (const cardId of Object.keys(digests.cards)) {
      if (!cardIds.has(cardId)) delete digests.cards[cardId];
    }
    await writeSourceDigests(boardFolder, digests, appDataFolder);
  });
}

/**
 * Says why a card is not shown with the sources as they are now: a source it names is not the version the card was
 * made from. A card read for the first time was made from the sources as they are now. A new version of a card keeps
 * the sources of its earlier version, and the answers its run was given, and only a source it names for the first time
 * is taken as it is now.
 */
function findSourceVersionProblem(context: BoardCardContext, cardId: string, version: string, record: Record<string, unknown>): string | undefined {
  let card = context.newCardSourceDigests.get(cardId) ?? context.cardSourceDigests[cardId];
  if (card?.version !== version) {
    const names = listCardSources(readCardRecordFields(record)).map((name) => name.normalize("NFC"));
    const unread = names.find((name) => context.sourceNames.has(name) && !context.sourceDigests.has(name));
    if (unread !== undefined) return `the digest of its source "${unread}" could not be taken`;
    const keptSources = card?.sources ?? emptyIdKeyedObject<string | null>();
    const sources = names.map((name) => [name, Object.hasOwn(keptSources, name) ? keptSources[name]! : (context.sourceDigests.get(name) ?? null)]);
    card = {
      version,
      sources: Object.assign(emptyIdKeyedObject<string | null>(), Object.fromEntries(sources)),
      ...(card?.answers === undefined ? {} : { answers: card.answers }),
    };
    context.newCardSourceDigests.set(cardId, card);
  }
  const changed = Object.entries(card.sources).find(([name, digest]) => digest === null || context.sourceDigests.get(name) !== digest);
  return changed === undefined ? undefined : `its source "${changed[0]}" is not the version the card was made from`;
}

/**
 * Whether a source that this version of the card was made from, as the board keeps it (see `findSourceVersionProblem`),
 * was removed from the sources folder or is not that version any more. A card that names a source not added yet was
 * made from no kept source.
 */
function isMadeFromChangedSource(context: BoardCardContext, cardId: string, version: string): boolean {
  const card = context.newCardSourceDigests.get(cardId) ?? context.cardSourceDigests[cardId];
  return card?.version === version && Object.entries(card.sources).some(([name, digest]) => digest !== null && context.sourceDigests.get(name) !== digest);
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
        // Bounded to the size read above, which the saved offset records: a line appended meanwhile is the next reader's.
        const stream = createReadStream("", { fd: handle.fd, start: checkpoint.logByteOffset, end: stats.size - 1, autoClose: false, encoding: "utf8" });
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
    return queueBoardWork(boardFolder, appDataFolder, "interaction-state", () => readPrivateInteractionDerivedState(boardFolder, stateDir));
  }
  const scanned = await scanInteractionLogFile(await verifyConfinedPath(boardFolder, INTERACTION_LOG_FILE), boardFolder);
  return {
    pinnedCardIds: scanned.pinnedCardIds,
    thumbsUpCardIds: [...scanned.thumbsUpCardIds],
    lineCount: scanned.lineCount,
    logByteOffset: scanned.logByteOffset,
  };
}

/** Reads the checkpoint of the app-private log of interactions, brings it up to the log and saves it; run in the board's "interaction-state" queue. */
async function readPrivateInteractionDerivedState(boardFolder: string, stateDir: string): Promise<InteractionDerivedState> {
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

function applyInteractionToDerivedState(
  current: InteractionDerivedState,
  interaction:
    | CardInteraction
    | SendToEndInteraction
    | RemakeCardInteraction
    | WebSearchInteraction
    | PromptInteraction
    | AnswerQuestionInteraction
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

async function appendInteractionAndState(
  boardFolder: string,
  interaction:
    | CardInteraction
    | SendToEndInteraction
    | RemakeCardInteraction
    | WebSearchInteraction
    | PromptInteraction
    | AnswerQuestionInteraction
    | SpecInteraction
    | MemoryEditInteraction,
  appDataFolder?: string,
): Promise<number> {
  const line = JSON.stringify(interaction) + "\n";
  if (appDataFolder !== undefined) {
    const stateDir = await ensureAppBoardStateInitialized(boardFolder, appDataFolder);
    return queueBoardWork(boardFolder, appDataFolder, "interaction-state", async () => {
      const derived = await readPrivateInteractionDerivedState(boardFolder, stateDir);
      const endOffset = await appendConfinedLine(stateDir, INTERACTION_LOG_FILE, line, 0o600, { ensureLeadingNewline: true });
      const nextDerived: InteractionDerivedState = {
        ...applyInteractionToDerivedState(derived, interaction),
        logByteOffset: endOffset,
      };
      await writePrivateStateFile(stateDir, INTERACTION_STATE_FILE, JSON.stringify(nextDerived, null, 2) + "\n", true);
      // Mirror safely into the board folder for agents without ever following symlinks or hardlinks.
      await appendConfinedLine(boardFolder, INTERACTION_LOG_FILE, line, 0o644, { ensureLeadingNewline: true }).catch(() => {});
      return nextDerived.lineCount;
    });
  }
  const derived = await readInteractionDerivedState(boardFolder, appDataFolder);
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
 * swap can never redirect the read outside `rootFolder`.
 */
export async function readConfinedFileResult(
  rootFolder: string,
  segments: readonly string[],
  maxBytes: number,
): Promise<ConfinedReadResult> {
  if (segments.length === 0 || !segments.every(isSafePathSegment)) return { status: "confinement" };
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return { status: "confinement" };
  const res = await runConfinedFsOp({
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

/**
 * Takes the digest (SHA-256 of the contents, in hex) of a confined regular file inside `rootFolder`, with the stamp
 * of the file it read; undefined when the file is missing, not a regular file, outside confinement or changed while read.
 */
export async function digestConfinedFile(rootFolder: string, segments: readonly string[]): Promise<{ digest: string; stamp: string } | undefined> {
  if (segments.length === 0 || !segments.every(isSafePathSegment)) return undefined;
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return undefined;
  const res = await runConfinedFsOp({ op: "digest_file", root: realRoot, segments });
  if (res.status === "ok" && typeof res.digest === "string" && typeof res.stamp === "string") return { digest: res.digest, stamp: res.stamp };
  if (res.status === "missing" || res.status === "not_regular" || res.status === "changed" || res.status === "confinement") return undefined;
  throw new Error(res.message ?? `Could not take the digest of "${segments.join("/")}".`);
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
  const res = await runConfinedFsOp({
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

/** Stats a confined path anchored to a root directory descriptor; returns undefined when missing, symlinked, or outside confinement. */
export async function statConfinedPath(
  rootFolder: string,
  segments: readonly string[],
): Promise<{ kind: "file" | "dir" | "other"; size: number; nlink: number; stamp: string | null; path: string; dev: string; ino: string } | undefined> {
  if (segments.length === 0 || !segments.every(isSafePathSegment)) return undefined;
  const realRoot = await resolveRealDirectory(rootFolder);
  if (realRoot === undefined) return undefined;
  const res = await runConfinedFsOp({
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
  const res = await runConfinedFsOp({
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

/**
 * Removes the entry at `segments` (`remove-tree`) or empties that folder (`clear-contents`; no segments: `rootFolder`
 * itself) by descriptors only, refusing when a folder on the way is a link or lies outside `rootFolder`. The
 * worker's removal runs inside the OS write sandbox, which lets it write only `rootFolder`; on a machine without
 * one (Linux without bubblewrap) the same descriptor-confined removal runs in the filesystem worker.
 */
async function removeByDescriptor(rootFolder: string, segments: readonly string[], mode: "remove-tree" | "clear-contents"): Promise<void> {
  const realRoot = await requireRealDirectory(rootFolder);
  const payload = { op: "remove_entry", root: realRoot, segments, mode };
  let res;
  try {
    res = await runWrappedConfinedFsOp(payload, (python, args) =>
      // The sandbox reads the interpreter's whole installation, which holds its standard library beside bin/.
      buildSandboxedCommand("write", realRoot, realRoot, python, args, { pythonsFolder: path.dirname(path.dirname(python)) }),
    );
  } catch (error) {
    if (!(error instanceof SandboxUnavailableError)) throw error;
    res = await runConfinedFsOp(payload);
  }
  if (res.status === "ok") return;
  if (res.status === "confinement" || res.status === "not_dir") {
    throw new NotARealFolder(`"${path.join(realRoot, ...segments)}" is not a real folder, so it is not used.`);
  }
  throw new Error(res.message ?? `Could not remove "${segments.join("/")}".`);
}

/**
 * Removes a directory tree (or a file or link) inside `rootFolder` by descriptors, so a folder on the way swapped
 * for a link can never make it remove anything outside `rootFolder`. A missing or unconfined entry is left alone.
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
  // Only decides whether there is anything to remove; the removal itself checks again by descriptors.
  if ((await verifyConfinedPath(rootFolder, folderSegments.join("/"))) === undefined) return;
  await removeByDescriptor(rootFolder, folderSegments, "remove-tree");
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
  recentPrompts: ScannedPromptRecord[];
  /** The last answer to each answered question card, by card id. */
  latestAnswers: Map<string, ScannedAnswerRecord>;
  /** The questions of the question cards the user declined, as the lines of the log that declined them hold them. */
  declinedQuestions: string[];
}

/**
 * Streams `interaction-log.jsonl` line-by-line (no 16 MiB string cap) to derive pins, thumbs-up, line count,
 * the last `MAX_PROMPT_HISTORY_ITEMS` prompt entries, and the last answer to each question card.
 */
async function scanInteractionLogFile(
  filePath: string | undefined,
  boardFolder: string,
  logsUnreadableLines = true,
  maxLines = Infinity,
): Promise<ScannedInteractionLog> {
  const pinnedCardIds: string[] = [];
  const thumbsUpCardIds = new Set<string>();
  const recentPrompts: ScannedPromptRecord[] = [];
  const latestAnswers = new Map<string, ScannedAnswerRecord>();
  const declinedQuestions: string[] = [];
  let lineCount = 0;
  let logByteOffset = 0;
  if (filePath === undefined) {
    return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, recentPrompts, latestAnswers, declinedQuestions };
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1) {
      return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, recentPrompts, latestAnswers, declinedQuestions };
    }
    logByteOffset = stats.size;
    if (stats.size === 0) {
      return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, recentPrompts, latestAnswers, declinedQuestions };
    }
    // Bounded to the size read above, which `logByteOffset` records: a line appended meanwhile is not counted.
    const stream = createReadStream("", { fd: handle.fd, end: stats.size - 1, autoClose: false, encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      if (rawLine === "") continue;
      if (lineCount === maxLines) break;
      lineCount++;
      const interaction = parseJson(rawLine);
      if (!isJsonObject(interaction) || typeof interaction.action !== "string") {
        if (logsUnreadableLines) {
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
          if (interaction.action === "thumbs-down" && typeof interaction.question === "string") declinedQuestions.push(interaction.question);
        } else if (interaction.action === "thumbs-up") {
          thumbsUpCardIds.add(cardId);
        } else if (interaction.action === "withdraw-thumbs-up") {
          thumbsUpCardIds.delete(cardId);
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
  return { pinnedCardIds, thumbsUpCardIds, lineCount, logByteOffset, recentPrompts, latestAnswers, declinedQuestions };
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
  const res = await runConfinedFsOp({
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
  const res = await runConfinedFsOp({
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
  const res = await runConfinedFsOp({
    op: "list_dir_entries",
    root: realRoot,
    folderSegments,
  });
  if (res.status === "ok" && Array.isArray(res.entries)) return res.entries;
  if (res.status === "missing" || res.status === "confinement") return undefined;
  throw new Error(res.message ?? `Could not list confined folder "${folderSegments.join("/")}".`);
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
  const res = await runConfinedFsOp({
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

export function isSafePathSegment(segment: string): boolean {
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
  const res = await runConfinedFsOp({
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

/** An object keyed by card ids, source names or run ids, with no prototype, so that an id such as "constructor" finds only what was stored under it. */
function emptyIdKeyedObject<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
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
