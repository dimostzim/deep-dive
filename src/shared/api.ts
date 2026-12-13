// What the server and the window send each other.

import type { AgentModel, ModelChoice } from "../agent-programs/agent-program.ts";
import type { ClosedOpenQuestion, MemoryFileKind, StatedLineProposal } from "./board-memory.ts";
import type { CardKind, QuestionOption } from "./card-record.ts";

export type Theme = "dark" | "light";

export interface Settings {
  theme: Theme;
  /** The choice made last in the picker, on any board; a new board starts with it when its agent program is available. */
  lastAgentProgramChoice?: AgentProgramChoice;
  /**
   * The command of an agent program, by its name, as an absolute path, for one that is not found on the PATH or
   * in the usual install folders, as {"Antigravity": "/Users/me/bin/agy"}; written only by the user, and read when the app starts.
   */
  agentProgramCommands?: Record<string, string>;
}

export interface BoardSummary {
  id: string;
  name: string;
}

export interface CreateBoardRequest {
  name: string;
  sourcePaths: string[];
  interestLine: string;
  agentProgramChoice?: AgentProgramChoice;
}

export interface AddSourcesRequest {
  sourcePaths: string[];
  /** Optional paper suggestion card id that initiated this manual add, for persistent "Remove source" tracking. */
  suggestionCardId?: string;
}

/** Supported image MIME types for user-added custom panels. */
export const USER_CARD_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"] as const;
export type UserCardImageMimeType = (typeof USER_CARD_IMAGE_MIME_TYPES)[number];

/** Maximum decoded image size (20 MiB) for a user-added custom panel. */
export const MAX_USER_CARD_IMAGE_BYTES = 20 * 1024 * 1024;

export interface CreateUserCardImage {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface CreateUserCardRequest {
  title: string;
  note?: string;
  width?: CardWidth;
  image?: CreateUserCardImage;
}

/** Whether a git that runs without asking anything is installed, for the export's git repository. */
export interface GitStatus {
  isInstalled: boolean;
}

export interface ExportPinnedRequest {
  destinationFolder: string;
  title?: string;
  notes?: string;
  initGit?: boolean;
  synthesizeReport?: boolean;
  /** When true, runs export asynchronously as a background process listed in `activeProcesses` and returns 202 immediately. */
  async?: boolean;
}

export interface StartExportPinnedResponse {
  jobId: string;
  board: BoardReport;
}

export interface ExportJobOutcome {
  id: string;
  status: "succeeded" | "failed" | "stopped";
  title: string;
  finishedAt: string;
  result?: ExportPinnedResponse;
  error?: string;
}

export interface ExportPackageConflict {
  packageName: string;
  versions: { cardId: string; version: string }[];
}

export interface ExportSkippedPackage {
  cardId: string;
  name: string;
  version: string;
  reason: string;
}

export interface ExportPinnedResponse {
  exportFolder: string;
  reportPath: string;
  readmePath: string;
  manifestPath: string;
  pinnedCount: number;
  sourcesCount: number;
  scriptsCount: number;
  figuresCount: number;
  gitInitialized: boolean;
  gitWarning?: string;
  reportSynthesized: boolean;
  synthesisWarning?: string;
  packageConflicts: ExportPackageConflict[];
  skippedPackages: ExportSkippedPackage[];
  warnings: string[];
}

/** Number of board columns a card spans (25%, 50%, 75% or 100% on a 4-column desktop board). */
export const CARD_WIDTHS = [1, 2, 3, 4] as const;
export type CardWidth = (typeof CARD_WIDTHS)[number];

/** What the window needs to show a suggestion card's action bar: a paper or online resource link with "Add as source" / "Remove source". */
export type SuggestionCardInfo = { kind: "paper"; link: string; addedSources?: string[] };

/** What the window needs to ask a question card's question: the question, its why, and its options, the recommended one marked. */
export interface QuestionCardInfo {
  /** The question, as the card record's "question" holds it. */
  text: string;
  options: QuestionOption[];
  recommendedAnswer: string;
  /** What the choice changes, shown when the user asks why; absent on a question card made before short questions. */
  why?: string;
}

/**
 * What the window shows below a direction card: the three parts of its card record, the results that support and speak
 * against its conclusion, the spec of its next test, and whether it is the current direction.
 */
export interface DirectionCardInfo {
  /** The conclusion, limitation and next test of the card record; absent on a direction card made before its card record held them. */
  parts?: { conclusion: string; limitation: string; nextTest: string };
  /** The card id of the strongest result for the conclusion, as the card record names it. */
  supports?: string;
  /** The card id of the strongest result against the conclusion, as the card record names it. */
  against?: string;
  /** The spec id of the spec that carries out the next test, as the card record names it. */
  nextTestSpec?: string;
  /** The date the card was made, as its card record gives it. */
  date: string;
  /** True only for the direction card whose card record the board showed last; false for one that a newer one replaced, and for every one while that newer one is not shown. */
  isCurrent: boolean;
}

/** A question asked while a new board's sources are read; it is shown until the board's first cards are made. */
export interface StartUpQuestionReport {
  /** The card id to which its answer is sent, and which its question card keeps. */
  cardId: string;
  question: QuestionCardInfo;
  /** The user's latest answer, once the user answered. */
  answer?: string;
  /** Set when the user's latest choice was to decline the question, which settles it without an answer. */
  isDeclined?: true;
  /**
   * With an answer or a decline: saved for the first analysis run, which has not taken it yet; given to that run; or
   * applied from the next run, since it came after that run started.
   */
  answerUse?: "saved" | "first-analysis" | "next-run";
}

export interface CardView {
  id: string;
  width: CardWidth;
  /** Changes whenever the content of the card file or the card record changes, such as when a run changes the card's width, so that the window loads the card again. */
  version: string;
  /** The title the card file shows, when it has one. */
  title?: string;
  pinned: boolean;
  /** The user has given the card a thumbs up. */
  thumbsUp: boolean;
  /** Made in the last run. */
  isNew: boolean;
  /** True when the user set the card aside, which shows it under Set aside, without deleting it. */
  isDemoted?: boolean;
  /** 0-based order among the cards set aside when `isDemoted` is true. */
  demotedOrder?: number;
  /** True while a remake request for this card is pending in an active or queued board run. */
  isRemaking?: boolean;
  /** True for a panel the user added, which is never remade. */
  isUserCard?: boolean;
  /** Present only for a suggestion card. */
  suggestion?: SuggestionCardInfo;
  /** Present only for a question card. */
  question?: QuestionCardInfo;
  /** Present only for a direction card. */
  direction?: DirectionCardInfo;
  /** Present only for a card that a run's choice did not make prominent, which the board shows under More results. */
  moreResults?: MoreResultsInfo;
  /**
   * For an insight or direction card: the cards it rests on, directly or through other cards, that Remake or Redo these
   * remade since, until a board run rewrites or checks it, or the user remakes it.
   */
  restsOnRemade?: RemadeCard[];
}

/** A card that Remake or Redo these remade after a card or finding that rests on it was written. */
export interface RemadeCard {
  id: string;
  /** The title the card file shows, when it has one. */
  title?: string;
  /** The day it was remade, as YYYY-MM-DD. */
  date: string;
}

/** A finding of the findings note that names a card remade since, until a board run keeps or changes it with the card named. */
export interface FindingOnRemadeCards {
  /** The finding as the findings note holds it. */
  finding: string;
  restsOnRemade: RemadeCard[];
}

/** What the window shows below a card under More results: the file names of the sources it was made from. */
export interface MoreResultsInfo {
  sources: string[];
}

/** A pinned card that is not shown: its card file is there, but it does not pass the check. */
export interface HiddenPinnedCard {
  id: string;
  title?: string;
  /** Why it is not shown, as the card checker says it, such as "its card record rests on cards that are not on the board: growth". */
  reason: string;
}

/** A card that already existed and that a prompt named as the answer to a part of it, as the message at the prompt's end lists it. */
export interface NamedCard {
  /** The prompt as the Jobs list labels it. */
  prompt: string;
  cardId: string;
  title?: string;
  /** The run's sentence that says which part of the prompt the card answers. */
  sentence: string;
}

/** Whether an added external resource was downloaded as a PDF or saved as a Markdown web snapshot. */
export type DownloadedSourceKind = "pdf" | "web-snapshot";

/** A request about a card, with the version of the card the user saw; the app refuses it when the card changed since. */
export interface CardVersionRequest {
  cardVersion?: string;
}

export interface AddSuggestedPaperRequest extends CardVersionRequest {
  /** When true, saves a readable non-PDF web page as a Markdown snapshot even when paywall/short-page checks would otherwise ask for a file. */
  allowWebSnapshot?: boolean;
}

/** Result of pressing "Add as source" on a suggested paper or web resource card: either a PDF or web snapshot was saved and a run requested, or the window must ask the user for the file. */
export type AddSuggestedPaperResponse =
  | { status: "added"; sourceName: string; sourceKind: DownloadedSourceKind; board: BoardReport }
  | { status: "needs-file"; reason: string; canSaveWebSnapshot?: boolean };

/** Progress text shown when a run starts before the agent program reports its own progress. */
export const FIRST_PROGRESS = "Starting the agent program";

/** A run that is going. */
export interface RunReport {
  /** When the run started, as an ISO date. */
  startedAt: string;
  /** What the agent program last reported it is doing. */
  progress: string;
  /** One more run was asked for during this run, by a prompt for example; it starts when this run ends. */
  isNextRunWaiting: boolean;
  /** The agent program, model and effort level this run uses, read from the board as it starts; null until then. */
  agentProgramChoice: AgentProgramChoice | null;
}

/** Kind of targeted subagent run that works concurrently without waiting behind unrelated runs. */
export type TargetedRunKind = "remake-card" | "redo-cards" | "web-search" | "prompt" | "source-ingest" | "interest-profile" | "findings-rebuild" | "spec" | "start-up-questions";

/** An active or queued targeted subagent run on a board. */
export interface TargetedRunReport {
  id: string;
  kind: TargetedRunKind;
  /** The card this targeted run operates on, when tied to a specific card. */
  targetCardId?: string;
  /** Source file name being ingested when `kind` is `"source-ingest"`. */
  sourceName?: string;
  /** The spec this run carries out when `kind` is `"spec"`. */
  specId?: string;
  /** When `kind` is `"spec"` and the run has gone on for 3 times the upper end of its estimate: since when, as an ISO date. */
  overtimeSince?: string;
  /** Human-readable title or label shown in the Running section of the Jobs dropdown. */
  label: string;
  /** When the targeted run started, as an ISO date; omitted while waiting in a FIFO queue. */
  startedAt?: string;
  /** What the agent program last reported it is doing (or `"Waiting"` while queued). */
  progress: string;
  /** True when the targeted run is waiting in a queue behind a concurrency ceiling. */
  isWaiting?: boolean;
  /** The agent program, model and effort level this run uses, read from the board as it starts; null until then. */
  agentProgramChoice: AgentProgramChoice | null;
}

/** Badge kind shown for an active process in the Running section of the Jobs dropdown. */
export type ActiveProcessKind = "run" | "export";

/** Underlying source of an active process on a board. */
export type ActiveProcessSource = "board-run" | "targeted-run" | "export";

/** One active process on a board (general board run, targeted subagent run, or export). */
export interface ActiveProcessReport {
  /** Stable key across SSE updates. */
  id: string;
  kind: ActiveProcessKind;
  source: ActiveProcessSource;
  /** Targeted run id when `source` is "targeted-run". */
  runId?: string;
  /** Card id when linked to a card on the board. */
  cardId?: string;
  /** Human-readable title/label shown in the dropdown. */
  title: string;
  /** Live status text (progress line, "Running", or "Waiting"). */
  status: string;
  /** ISO timestamp when execution started; omitted while waiting in a queue. */
  startedAt?: string;
  /** False while an optimistic client process has not yet been assigned a server id. */
  canStop?: boolean;
  /** True when the process is queued/waiting rather than actively executing. */
  isWaiting?: boolean;
}

/**
 * Where a spec stands: written by a run ("proposed"), changed by the user ("edited"), waiting to start ("queued"),
 * "running", ended ("done", "failed", or "stopped" by the user), or taken out of the queue by the user ("dismissed").
 */
export const JOB_STATES = ["proposed", "edited", "queued", "running", "done", "failed", "stopped", "dismissed"] as const;
export type JobState = (typeof JOB_STATES)[number];

/** Job states that wait for the user to run the spec, which the count on the Jobs button includes. */
export const WAITING_JOB_STATES: readonly JobState[] = ["proposed", "edited", "queued"];

/** Job states of a spec whose last run ended, listed under Finished in the Jobs dropdown. */
export const FINISHED_JOB_STATES: readonly JobState[] = ["done", "failed", "stopped"];

/** One spec of the Jobs dropdown, listed under Queued, Running or Finished by its state; dismissed specs are not reported. */
export interface QueuedJobReport {
  /** The spec id, which names its file in the board's jobs folder; stable across SSE updates. */
  id: string;
  title: string;
  /** The time range the spec's Estimate section gives; null when it names no time. */
  estimate: EstimateRange | null;
  /** True once the user edited the spec, since the estimate was written for the text before the edit. */
  estimateOutOfDate: boolean;
  state: JobState;
  /** The run of the spec that is going, or null when none is. */
  run: { id: string; startedAt: string; overtimeSince?: string } | null;
  /** The last ended run of the spec; null when none has ended. */
  lastRun: SpecRunReport | null;
}

/** The time range of a spec's Estimate section, such as 10 to 30 for "about 10-30 min". */
export interface EstimateRange {
  fromMinutes: number;
  /** Null when the estimate has no upper end, such as "10 min or longer". */
  toMinutes: number | null;
}

/** How a run of a spec ended. */
export type SpecRunOutcome = Extract<JobState, "done" | "failed" | "stopped">;

/** An ended run of a spec, as the analyses index lists it. */
export interface SpecRunReport {
  runId: string;
  outcome: SpecRunOutcome;
  /**
   * The cards the run made, which may have been removed since. Of a run that failed or was stopped, these are the cards
   * it made before it ended, which are not shown.
   */
  cardIds: string[];
  /** Why a run that failed failed; null when the app does not know. */
  reason: string | null;
}

/** The text of a spec, as Markdown. */
export interface SpecTextReport {
  text: string;
}

export interface WriteSpecRequest {
  text: string;
}

/**
 * What the user can do to one card; each is written to the board's log of interactions. "show-on-board" moves a card
 * from More results onto the board, or brings a card set aside back onto it.
 */
export const CARD_ACTIONS = ["thumbs-up", "withdraw-thumbs-up", "thumbs-down", "pin", "unpin", "show-on-board"] as const;
export type CardAction = (typeof CARD_ACTIONS)[number];

export interface CardActionRequest {
  action: CardAction;
}

/**
 * "Apply across the board" in the feedback box of a card: the reason or feedback states something for the whole board,
 * which the interest profile keeps as a stated line. Without it, it is about that card only.
 */
export interface AcrossBoardRequest {
  acrossBoard?: boolean;
}

export interface ThumbsDownRequest extends AcrossBoardRequest {
  reason?: string;
}

export interface SendToEndRequest extends AcrossBoardRequest {
  reason?: string;
}

/** The user's answer to a question card: one of its options or a line the user typed. */
export interface AnswerQuestionRequest extends CardVersionRequest {
  answer: string;
}

export interface EarlierAnswerChoiceRequest {
  choice: EarlierAnswerChoice;
}

export interface RemakeCardRequest extends AcrossBoardRequest {
  feedback: string;
}

export interface WebSearchRequest {
  query?: string;
}

export interface PromptRequest {
  text: string;
  /** The card the prompt is about, when it is sent from an enlarged card. */
  cardId?: string;
}

/**
 * One asked question recorded in the board's interaction log, paired with any currently shown cards it produced: a
 * prompt the user sent, or a question card the user answered, with its question as the text.
 */
export interface PromptHistoryItem {
  id: string;
  text: string;
  time: string;
  /** The card the prompt was asked about, when sent from an enlarged card. */
  cardId?: string;
  /** Currently shown card ids produced by this prompt. */
  outputCardIds: string[];
  /** The currently shown cards that already existed and that the prompt named as answers, each with its sentence; omitted when none. */
  namedCards?: Pick<NamedCard, "cardId" | "sentence">[];
  /** Present only for an answered question card. */
  answeredQuestion?: AnsweredQuestion;
}

/** A question card the user answered, with the latest answer, which the user can change. */
export interface AnsweredQuestion {
  cardId: string;
  answer: string;
  /** Undefined when the card record no longer holds the options; the user can then still type an answer. */
  question?: QuestionCardInfo;
  /**
   * After the user changed the answer: the computed and insight cards, on the board or under More results, that a run
   * made when it was given the earlier answer, until the user chooses Redo these or Keep them.
   */
  cardsOfEarlierAnswer?: CardOfEarlierAnswer[];
  /** True while a run of Redo these for the latest answer is going: the user chooses about the cards listed when it ends. */
  isRedoGoing?: boolean;
}

/** A card made with an earlier answer to a question card. */
export interface CardOfEarlierAnswer {
  id: string;
  /** The title the card file shows, when it has one. */
  title?: string;
}

/** What a run of Redo these did with the cards made with the earlier answer to a question. */
export interface RedoResult {
  /** The question whose answer the user changed. */
  question: string;
  /** How many cards were made with the earlier answer, the cards the run was given. */
  listedCount: number;
  /** The cards the run remade, which follow the changed answer now. */
  remadeCards: CardOfEarlierAnswer[];
  /** How many cards the run left as they were, because their results do not depend on the changed answer. */
  leftCount: number;
  /** The run's sentence on why their results do not depend on the changed answer; omitted when the run gave none, or one too long. */
  sentence?: string;
  /**
   * True when the app cannot tell that the cards left do not depend on the changed answer, because the run gave no
   * sentence it accepts or its list named a card it was not given: those cards are listed again.
   */
  isLeftListedAgain?: boolean;
}

/** What the user chose about the cards made with the earlier answer: remake those that depend on the answer, or keep them. */
export type EarlierAnswerChoice = "redo" | "keep";

/** The user's edit of the interest profile or the findings note: new text, or going back to the version with this number. */
/**
 * The user's change of a file of the board's memory: an edit of its text, going back to a version, or accepting a run's
 * proposal to change a stated line of the interest profile as it is in `version`, the number of its last version (0
 * before the first).
 */
export type MemoryFileRequest = { text: string } | { goBackTo: number } | { acceptProposal: string; version: number };

/** What made a version of the interest profile or the findings note. */
export type MemoryVersionCause =
  /** The file as it was when the app began keeping its versions. */
  | { by: "history-start" }
  /** The user's edit; `goBackTo` is the number of the version the user went back to. */
  | { by: "user"; goBackTo?: number }
  /**
   * A rewrite that the app accepted from one of the runs that may write the file: a board run, an interest profile
   * update, or a rebuild of the findings note from the cards. The run learned from the lines of the log after the
   * first `afterLine`, up to line `upToLine`.
   */
  | { by: "run"; runKind: "board" | "interest-profile" | "findings-rebuild"; agentProgram: string; model: string; afterLine: number; upToLine: number };

/** A version of the interest profile or the findings note that the app accepted. */
export interface MemoryVersion {
  /** Counts up from 1 for each file; the numbers of dropped versions are not reused. */
  number: number;
  /** When the version was accepted, as an ISO date. */
  time: string;
  cause: MemoryVersionCause;
  text: string;
  /**
   * The findings of the version before that this version of the findings note dropped and that named a card not shown
   * because a source it was made from was removed or replaced by another version; absent when there were none.
   */
  droppedWithSourceChangedCards?: number;
  /** The inferred open questions that this version of the interest profile, written by a run, took out; absent when there were none. */
  closedOpenQuestions?: ClosedOpenQuestion[];
}

/** The versions kept of a file of the board's memory, oldest first; the last one is the file's text. */
export interface MemoryVersionsReport {
  versions: MemoryVersion[];
}

/** The agent program, model and effort level that the runs of a board use. */
export interface AgentProgramChoice {
  agentProgram: string;
  model: string;
  /** Absent exactly when the model offers no effort level. */
  effort?: string;
}

/** Setup action the picker can run for an unavailable agent program. */
export const AGENT_PROGRAM_SETUP_ACTIONS = ["install", "sign-in"] as const;
export type AgentProgramSetupAction = (typeof AGENT_PROGRAM_SETUP_ACTIONS)[number];

export type AgentProgramSetupPhase = "running" | "waiting-for-browser" | "waiting-for-code" | "verifying" | "succeeded" | "failed" | "cancelled";

export interface StartAgentProgramSetupRequest {
  action: AgentProgramSetupAction;
}

export interface SubmitAgentProgramSetupCodeRequest {
  code: string;
}

/** Progress or result of installing or signing in to one agent program from the picker; never holds a sign-in link or code. */
export interface AgentProgramSetupReport {
  operationId: string;
  agentProgram: string;
  action: AgentProgramSetupAction;
  phase: AgentProgramSetupPhase;
  message: string;
  /** Exact command the user can run by hand when install or sign-in fails; null otherwise. */
  manualCommand: string | null;
}

/** An agent program as the picker shows it. */
export interface AgentProgramReport {
  name: string;
  /** Why the agent program cannot be run now, such as "not installed: codex was not found"; null when it can. */
  unavailableReason: string | null;
  /** Setup action offered in the picker when the agent program is not installed or not signed in; null otherwise. */
  setupAction: AgentProgramSetupAction | null;
  /** Its models with their effort levels, from low to high; empty when it is unavailable. */
  models: AgentModel[];
  /**
   * Its model and effort level for a new board that starts with this agent program; the picker gives its
   * effort level to a chosen model that does not offer the board's effort level.
   */
  defaultChoice: ModelChoice;
}

export interface BoardReport {
  id: string;
  /** Grows with every read of a board, so that the window keeps a report only when it was read after the one it shows. */
  revision: number;
  name: string;
  /** The text of the interest profile. */
  interestProfile: string;
  /** The text of the findings note. */
  findings: string;
  /** Per file of the board's memory, why the app did not accept the last rewrite by a run, until a rewrite is accepted or the user saves the file. */
  rejectedRewrites?: Partial<Record<MemoryFileKind, string>>;
  /** The files of the board's memory that a run which may not change them changed, and that were written back to their last accepted version, until the next version is accepted. */
  revertedChanges?: MemoryFileKind[];
  /** The runs' proposals to change stated lines of the interest profile that wait for the user, oldest first; absent when none waits. */
  statedLineProposals?: StatedLineProposal[];
  /** What the next run uses; a change during a run counts from the next run. */
  agentProgramChoice: AgentProgramChoice;
  /** The run that is going on the board, or null when none is. */
  run: RunReport | null;
  /** Active targeted subagent runs executing concurrently on the board. */
  targetedRuns: TargetedRunReport[];
  /** Unified list of all active processes on the board (general run, targeted runs, exports, and running/waiting analyses). */
  activeProcesses: ActiveProcessReport[];
  /** Jobs waiting for the user to run them, in the order they are shown. */
  queuedJobs: QueuedJobReport[];
  /** Outcome of the latest finished background export job on this board, if any (cleared on dismiss or restart). */
  lastExport?: ExportJobOutcome | null;
  /** What the last run reported at its end, such as why it failed or which sources it could not read; null when it reported nothing. */
  endOfRunMessage: string | null;
  /** The board runs, web searches and prompts that ended well without a new card since the last one started, one sentence per line; null when there were none. */
  nothingQualifiedMessage: string | null;
  /** The shown cards that prompts named as answers since the last board run, web search or prompt started; omitted when there are none. */
  namedCards?: NamedCard[];
  /** What the runs of Redo these did, since the last board run started; omitted when there were none. */
  redoResults?: RedoResult[];
  /**
   * The cards that are shown: the pinned cards, most recently pinned first, then the regular cards in the card order,
   * then the cards set aside. A regular card with `moreResults` is shown under More results, below the board, and a card
   * set aside under Set aside, below More results.
   */
  cards: CardView[];
  /** The pinned cards that are not shown, with why, such as a direction card whose results are gone; omitted when there are none. */
  hiddenPinnedCards?: HiddenPinnedCard[];
  /**
   * The stated findings of the findings note whose cards are all not shown because a source they were made from was
   * removed or replaced by another version: runs keep them word for word, so only the user can change them; omitted
   * when there are none.
   */
  statedFindingsWithSourceChangedCards?: string[];
  /** The findings that name a card remade since they were written; omitted when there are none. */
  findingsOnRemadeCards?: FindingOnRemadeCards[];
  /** Asked questions on this board, newest first (capped at 100), omitted when empty. */
  promptHistory?: PromptHistoryItem[];
  /** The start-up questions, most important first, while they are shown; omitted when none are. */
  startUpQuestions?: StartUpQuestionReport[];
  /** When the first analysis run starts by itself, while the start-up window waits for answers; omitted otherwise. */
  firstAnalysisStartsAt?: string;
  /**
   * Until the start-up questions become question cards: how many questions the app refused as too long to answer
   * quickly and left out, after the second try of the start-up questions run or without one; omitted when none.
   */
  leftOutStartUpQuestionCount?: number;
}

/**
 * What changed on a board since the user last left it, from the records the board keeps, as the line above the cards
 * lists it. Each list holds what is still so now, such as a new card that is still shown.
 */
export interface SinceLastVisitReport {
  /** The new cards shown on the board or waiting under More results, other than direction and question cards, in the order shown. */
  newCards: { cardId: string; title?: string; kind: CardKind; isInMoreResults: boolean }[];
  /**
   * The findings of the findings note, without the cards they name, that a run added, reworded, marked disputed or
   * dropped into the findings archive, each with whether it is marked disputed now, or was when it was archived.
   */
  findings: { text: string; change: "added" | "reworded" | "disputed" | "archived"; isDisputed: boolean }[];
  /** The current direction card, when a run made or rewrote it with another conclusion; absent otherwise. */
  direction?: { cardId: string; title?: string; conclusion?: string };
  /** The choices that came and wait for the user. */
  choices: SinceLastVisitChoice[];
  /** The runs of analysis plans whose saved outcome is failed, ended since. */
  failedRuns: FailedSpecRun[];
  /** The sentences of the end-of-run message, when it was written since, such as why a run failed or what it could not read. */
  messages: string[];
}

/** A run of an analysis plan that failed, as its saved record keeps it. */
export interface FailedSpecRun {
  specId: string;
  title: string;
  /** When the run ended, as an ISO date. */
  endedAt: string;
  reason: string | null;
}

/** A choice that waits for the user, with what opens the place where it is made. */
export type SinceLastVisitChoice =
  | { kind: "start-up-question"; cardId: string; question: string }
  | { kind: "question-card"; cardId: string; question: string }
  | { kind: "stated-line-proposal"; proposalId: string; statedLine: string }
  | { kind: "spec"; specId: string; title: string };

/** What the enlarged card shows of its card record. */
export interface CardRecordReport {
  /** One line on where the card came from, taken from the card record. */
  lineOfOrigin: string;
  /** The user prompt that generated this card, derived authoritatively from app-private state; omitted when not generated by a prompt. */
  askedPrompt?: string;
  /** The card record as it is in the board folder; it may lack fields. */
  record: Record<string, unknown>;
}

/** What the server reports about whether a newer GitHub Release is available for Deep Dive. */
export interface AppUpdateReport {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  checkedAt: string;
}

/** One remaining-quota window (for example 5h or 7d) reported by a provider CLI. */
export interface LimitBucketReport {
  id: string;
  label: string;
  /** Optional model-family subheading (for example "Gemini Models" or "Claude and GPT models"). */
  group?: string;
  /** Percentage of quota remaining (0–100), or null when the window is currently disabled. */
  remainingPercent: number | null;
  /** ISO-8601 timestamp when the window resets, or null when unavailable. */
  resetsAt: string | null;
  disabled?: boolean;
  detail?: string;
}

/** Remaining usage limits for one configured agent program; never carries emails, account IDs, or tokens. */
export interface ProviderLimitsReport {
  name: string;
  status: "ok" | "unavailable" | "error";
  plan?: string;
  statusNote?: string;
  unavailableReason?: string;
  buckets: LimitBucketReport[];
  updatedAt: string;
}

/** Combined live limits snapshot across all configured agent programs. */
export interface LimitsSnapshotReport {
  providers: ProviderLimitsReport[];
  updatedAt: string;
}

/** Message a card frame posts to the window when its content height changes. */
export const CARD_HEIGHT_MESSAGE = "deep-dive:card-height";
/** Message a card frame posts to the window when files are dragged into it, since the window does not see drags over a card. */
export const CARD_DRAG_MESSAGE = "deep-dive:card-drag";
/** Message a card frame posts to the window when the user presses Escape in it, to ask that the enlarged card be closed. */
export const CARD_CLOSE_MESSAGE = "deep-dive:card-close";
/** Message the window posts to a card frame when the theme changes. */
export const CARD_THEME_MESSAGE = "deep-dive:card-theme";
/** Message the window posts to a card frame when it is enlarged or returned to the board. */
export const CARD_ENLARGED_MESSAGE = "deep-dive:card-enlarged";
