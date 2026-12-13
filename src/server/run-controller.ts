// Starts and stops runs of the agent program on boards, keeps what each run reports, and tells
// listeners when a board changes.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, realpath, rm, unlink } from "node:fs/promises";
import { EventEmitter } from "node:events";
import path from "node:path";
import { RunCutShort, type AgentModel, type AgentProgram, type AgentRun } from "../agent-programs/agent-program.ts";
import { registerVerifiedRunLog } from "../agent-programs/warm-session.ts";
import {
  FIRST_PROGRESS,
  type ActiveProcessReport,
  type AgentProgramChoice,
  type CardOfEarlierAnswer,
  type ExportJobOutcome,
  type ExportPinnedResponse,
  type MemoryFileRequest,
  type MemoryVersionCause,
  type RunReport,
  type TargetedRunKind,
  type TargetedRunReport,
} from "../shared/api.ts";
import {
  BoardNotFound,
  CARDS_FOLDER,
  commitAcceptedMemoryVersion,
  countFindingsLines,
  countInterestProfileLines,
  clearRejectedRewrite,
  createRunLog,
  ensureConfinedFolder,
  createMemoryCandidateFolder,
  INTEREST_PROFILE_FILE,
  isValidCardId,
  JOBS_WORK_FOLDER,
  MEMORY_FILES,
  PROMINENT_CARDS_FILE,
  SOURCES_FOLDER,
  readAcceptedMemoryFile,
  filterShownCardIds,
  readBoardAtRunStart,
  readMemoryCheckCards,
  readPinnedAndThumbsUpCardIds,
  readRejectedReasons,
  readRejectedRewrite,
  recordRejectedRewrite,
  recordStatedLineProposals,
  readLastFinishedRun,
  readRemakeRequests,
  readRemovedCardIds,
  isRedoSentenceKept,
  MAX_RUN_SENTENCE_WORDS,
  readMemoryFile,
  readAgentProgramChoice,
  readConfinedFileResult,
  readConfinedTextFile,
  readCardRecordText,
  readShownCardRecords,
  readShownCardViews,
  readRemadeCardMarks,
  readSourceVersionsAtRunStart,
  readStatedLineProposalRecords,
  readTargetedOutcomes,
  readUnreadSources,
  readUserStatements,
  readUserCardIds,
  removeCardsToBringBack,
  removeConfinedTree,
  removeEndOfRunMessage,
  removeMemoryCandidateFolder,
  removeNamedCards,
  removeRedoResults,
  removeNothingQualifiedMessage,
  removeProminentCardsChoice,
  removeUnreadSources,
  RUN_LOGS_FOLDER,
  STATED_LINE_PROPOSALS_FILE,
  statConfinedPath,
  type BoardAtRunStart,
  type BoardStore,
  type PinnedAndThumbsUpCardIds,
  type RejectedRewrite,
  type RemakeOriginal,
  type RemadeCardMarks,
  type SourceVersionsAtRunStart,
  type TargetedCardOrderUpdate,
  readTooLongQuestionCardIds,
  tieRunCardsToSources,
  watchRunFiles,
  WORK_FOLDER,
  writeCardsBeforeRun,
  writeConfinedFile,
  writeEndOfRunMessage,
  writeLastFinishedRun,
} from "./board-store.ts";
import {
  CLOSED_OPEN_QUESTIONS_FILE,
  MAX_FINDINGS_LINES,
  MEMORY_FILE_KINDS,
  MEMORY_FILE_NAMES,
  parseMemoryFile,
  type ClosedOpenQuestion,
  type MemoryFileKind,
} from "../shared/board-memory.ts";
import {
  JobStore,
  parseJsonList,
  readReportedSpecRunEnd,
  SPEC_FILE_EXTENSION,
  SPEC_RUN_LOGS_FOLDER,
  specIdPrefix,
  type SpecRunEnding,
  type SpecRunWithoutCards,
} from "./job-store.ts";
import {
  MemoryRewriteRejected,
  parseStatedLineProposal,
  readClosedOpenQuestions,
  validateMemoryRewrite,
  type MemoryCheckCards,
  type StatedLineProposalChange,
} from "./memory-check.ts";
import { checkPdfToolsInstalled, installedPdfToolsFolder } from "./pdf-tools.ts";
import {
  BoardPythonManager,
  PYTHON_VERSION,
  UserNamespaceRefused,
  type UvSetup,
} from "./python-environment.ts";
import {
  createFindingsRebuildInstruction,
  createInterestProfileUpdateInstruction,
  createRunInstruction,
  createStartUpQuestionsInstruction,
  createTargetedRunInstruction,
  EXPORT_REPORT_FILE,
  EXPORT_REPORT_WORK_PATH,
  formatSourceIngestLabel,
  REMADE_CARD_FOLDER,
  promptCardIdPrefix,
  sourceIngestCardIdPrefix,
  specRunCardIdPrefix,
  TARGETED_RUN_OUTPUT_FILE,
  TARGETED_RUN_NO_REMAKE_REASON_FILE,
  TARGETED_RUN_REDO_SENTENCE_FILE,
  TARGETED_RUN_UNREAD_SOURCE_FILE,
  TARGETED_RUNS_WORK_FOLDER,
  type FindingsRebuild,
  type TargetedRunInstructionOptions,
} from "./run-instruction.ts";
import {
  nameStartUpQuestionCard,
  readStartUpQuestionsText,
  START_UP_QUESTIONS_FILE,
  type AnsweredStartUpQuestion,
  type StartUpQuestion,
  type TooLongStartUpQuestion,
} from "./start-up-questions.ts";

export const BOARD_CHANGED = "board-changed";

/** Default per-board concurrency ceiling for parallel per-source ingestion workers. */
export const MAX_CONCURRENT_SOURCE_INGESTS = 6;
/** How long the start-up window waits for answers before the first analysis run may start, counted from when the questions are shown or from the last saved answer, whichever is later. */
export const FIRST_ANALYSIS_WAIT_MS = 45_000;

export class RunAlreadyGoing extends Error {}
export class TargetedRunAlreadyGoing extends Error {}
export class BoardBeingDeleted extends Error {}
export class ExportSynthesisSecurityError extends Error {}

export type TargetedRunSpec =
  | { kind: "remake-card"; targetCardId: string; label: string; feedback: string; logLineNumber: number }
  | {
      kind: "redo-cards";
      /** The cards made with the earlier answer to `question`, which the run remakes when their result depends on the answer. */
      targetCards: CardOfEarlierAnswer[];
      label: string;
      question: string;
      answer: string;
      /** The number of the line of the log of interactions that holds `answer`: the answer whose choice of Redo these started the run. */
      answerLineNumber: number;
      /** For each of `targetCards` that rests on others of them, directly or through other cards: those cards. */
      restsOn: Record<string, string[]>;
      targetCardId?: undefined;
      logLineNumber?: undefined;
    }
  | { kind: "web-search"; targetCardId?: string; label: string; query?: string; logLineNumber: number }
  | { kind: "prompt"; targetCardId?: string; label: string; promptText: string; logLineNumber: number }
  | {
      kind: "source-ingest";
      sourceName: string;
      label: string;
      batchId: string;
      /** Set for a source ingest of a new board, whose first analysis run chooses the analyses with the start-up questions. */
      isNewBoard: boolean;
      targetCardId?: undefined;
      logLineNumber?: undefined;
    }
  | {
      kind: "interest-profile";
      label: string;
      /** The interest profile learns from the lines of the log after the first `learnedLines`, up to line `interactionLogLines`. */
      learnedLines: number;
      interactionLogLines: number;
      targetCardId?: undefined;
      logLineNumber?: undefined;
    }
  | { kind: "findings-rebuild"; label: string; targetCardId?: undefined; logLineNumber?: undefined }
  | {
      kind: "start-up-questions";
      label: string;
      /** In the second try: the questions of the first try that the app refused as too long, which it writes again. */
      tooLongQuestions?: TooLongStartUpQuestion[];
      targetCardId?: undefined;
      logLineNumber?: undefined;
    }
  | {
      kind: "spec";
      specId: string;
      label: string;
      /** Board-relative path of the run's own folder. */
      runFolder: string;
      estimateOutOfDate: boolean;
      /** How long the run may go before the user is asked whether to keep going; "Keep going" gives it as long again. */
      overtimeAfterMs: number;
      /** Records the end of the run, however it ended, before the run leaves the list. */
      recordEnd(ending: SpecRunEnding): Promise<void>;
      targetCardId?: undefined;
      logLineNumber?: undefined;
    };

/** Longest delay a timer takes; a longer one would fire at once. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const MAX_EXPORT_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_TARGETED_MANIFEST_BYTES = 256 * 1024;

export type ExportSynthesisResult =
  /** `sourcesProblem` says why the writer's workspace holds none of the sources, when copying them failed. */
  | { ok: true; markdown: string; sourcesProblem?: string }
  | { ok: false; reason: string };

/** A pinned card as an export copied it out of the board: what the writer of the export's report is given. */
export interface ExportSynthesisCard {
  id: string;
  html: string;
  recordText: string;
}

interface BoardRun {
  report: RunReport;
  /** Set by a stop, so that a run stopped before its agent program started never starts it. */
  isStopRequested: boolean;
  /** Aborted by a stop, so that a run waiting for a download stops waiting at once. */
  stopping: AbortController;
  /** What the board held when the run took it, and when the last finished run took it; undefined until the run is prepared. */
  boardAtStart: BoardAtRunStart | undefined;
  lastFinishedRun: BoardAtRunStart | undefined;
  /** The interest profile and the findings note as the run found them; undefined until the run is prepared. */
  memoryAtStart: MemorySnapshot[] | undefined;
  /** The run's own folder for its rewrites of them (see `createMemoryCandidateFolder`); undefined until the run is prepared. */
  memoryCandidateFolder?: string;
  /** The removed cards this run has brought back so far. */
  broughtBackCardIds: Set<string>;
  /** Targeted card-order updates completed while this general board run was active, replayed after it finishes so card-order.json never drops them. */
  concurrentTargetedUpdates: TargetedCardOrderUpdate[];
  /** Set synchronously right before finalizing card-order.json so later targeted/user updates mirror directly instead of queuing behind an already-finished replay. */
  hasFinalizedCardOrder: boolean;
  /** 1-based interaction log lines skipped by this general run because targeted runs were active for them. */
  skippedTargetedLogLines: number[];
  /** Failure messages from concurrent targeted runs that occurred while this general run was active, preserved when this run ends cleanly. */
  concurrentTargetedFailures: string[];
  /** The agent program's run; undefined when the run was stopped before the agent program started. */
  agentRun: Promise<AgentRun | undefined>;
  /** Resolves when the run has ended, however it ended. */
  ended: Promise<void>;
  /** Why the board's Python environment could not be brought to the packages of its computed cards, as a sentence of the end-of-run message. */
  environmentSentence?: string;
  /** True when this general run is a lightweight post-batch cross-source synthesis pass. */
  synthesisOnly: boolean;
  /** True when a waiting next run was queued specifically as a post-batch cross-source synthesis pass. */
  nextRunSynthesisOnly: boolean;
  /** Unread/failure sentences accumulated for a waiting next run. */
  nextRunUnreadSentences: string[];
  /** Set when this run stopped the rebuild of the findings note that the user asked for, which it then carries out. */
  isFindingsRebuildAsked: boolean;
  /**
   * Set for the first analysis run of a new board, which is given the start-up questions with their answers, and for a
   * board run on a board with sources on which no board run has finished, which is given the first-analysis task.
   */
  isFirstAnalysis: boolean;
  /** True when a waiting next run was queued as the first analysis run of a new board. */
  isNextRunFirstAnalysis: boolean;
  /** The runs of specs that ended by themselves with no card, whose summaries this run records in the findings note; taken when the run is prepared. */
  specRunsWithoutCards: SpecRunWithoutCards[];
  /** The version of each card shown when the run was prepared, by card id; undefined until then. */
  shownCardVersionsAtStart?: ReadonlyMap<string, string>;
  /** The sources and the cards when the run was prepared; undefined until then. */
  sourceVersionsAtStart?: SourceVersionsAtRunStart;
  /** The cards and findings marked as resting on a remade card when the run was prepared, which the run is asked to check; undefined until then. */
  remadeCardMarksAtStart?: RemadeCardMarks;
  /** The card record of each card shown when the run was prepared, by card id; undefined until then. */
  shownCardRecordsAtStart?: ReadonlyMap<string, string | undefined>;
  /** The candidates that earlier runs made and that this run chooses among, with the cards it makes; taken when the run is prepared. */
  waitingCandidateIds: string[];
  /** The start of the ids of the specs this run writes; undefined until its run log is made. */
  specIdPrefix?: string;
  /** The run's log, once the agent program is about to start. */
  runLogFile?: string;
}

interface ActiveTargetedRun {
  spec: TargetedRunSpec;
  report: TargetedRunReport;
  startedAt: string;
  stopGeneration: number;
  isStopRequested: boolean;
  stopping: AbortController;
  broughtBackCardIds: Set<string>;
  agentRun: Promise<AgentRun | undefined>;
  ended: Promise<void>;
  /** For a run of a spec: the timer that asks the user whether to keep going. */
  overtimeTimer?: NodeJS.Timeout;
  /** For a run of a spec: gives back its hold on the board's Python environment. */
  releaseEnvLease?: () => Promise<void>;
  /** For interest-profile and findings-rebuild runs: the accepted snapshot and private candidate target. */
  memoryAtStart?: MemorySnapshot;
  /** For interest-profile and findings-rebuild runs: the run's own folder for its rewrite (see `createMemoryCandidateFolder`). */
  memoryCandidateFolder?: string;
  /** The run's log, once the agent program is about to start. */
  runLogFile?: string;
}

interface QueuedSourceIngest {
  id: string;
  boardFolder: string;
  spec: Extract<TargetedRunSpec, { kind: "source-ingest" }>;
  stopGeneration: number;
  report: TargetedRunReport;
}

interface PendingSourceSynthesis {
  boardFolder: string;
  /** The source ingests that made cards or specs. */
  succeededCount: number;
  /** The source ingests that read their source, with or without a result. */
  readCount: number;
  errorSentences: string[];
  preserveCardsBeforeRun: boolean;
  /** Whether a source ingest failed because the system refused the sandbox a user namespace. */
  isUserNamespaceRefused?: boolean;
}

const MAX_CONCURRENT_PROMPTS = 16;

/**
 * The start-up questions of a new board, from the start of the start-up questions run until they are made into
 * question cards. The first analysis run starts once the source ingests and the start-up questions run have ended, at
 * once when no question is open or the wait for answers is over, else when it is over. The questions become question
 * cards once the first analysis run has ended or will not start, or once they are written, if that is later. When the app
 * refuses questions of the start-up questions run as too long, the run starts once more, the second try, to write them
 * again within the limits, unless the first analysis run has started; the first analysis run waits for it within the wait
 * for answers, and does not wait for it once that is over.
 */
interface StartUpQuestions {
  boardFolder: string;
  /** Undefined while the start-up questions run is going. */
  questions: StartUpQuestion[] | undefined;
  /** When the start-up questions run wrote them, in ms since the epoch; undefined until then. */
  askedAt: number | undefined;
  /** The agent program, model and effort level of the start-up questions run, which the question cards name. */
  choice: AgentProgramChoice | undefined;
  /** What the first analysis run starts with, from the end of the source ingests until it starts; undefined otherwise. */
  firstAnalysis: PendingSourceSynthesis | undefined;
  /** When the wait for answers is over, in ms since the epoch: the wait after the questions were shown or after the last saved answer; undefined until they are shown. */
  answersDueAt: number | undefined;
  /** While the source ingests have ended and the window still waits for answers: when the first analysis run starts by itself, and the timer that starts it. */
  wait: { startsAt: string; timer: NodeJS.Timeout } | undefined;
  /** Set once the first analysis run has been asked for: it is going, or waiting for the board run going before it. */
  isFirstAnalysisStarted: boolean;
  /** Set once the first analysis run has ended or will not start. */
  isStartUpOver: boolean;
  /** Set once they are being made into question cards. */
  isBeingMadeIntoCards: boolean;
  /** While the second try of the start-up questions run is going: its run id, and the questions it writes again. */
  secondTry: { runId: string; tooLong: TooLongStartUpQuestion[] } | undefined;
  /** How many questions the app refused as too long and did not get again within the limits, which the window says. */
  leftOutCount: number;
  /** Set when the second try ended after the wait was recorded, whose record then lacks the questions it wrote. */
  isWaitRecordOutdated: boolean;
}

interface ActiveExportJob {
  id: string;
  label: string;
  startedAt: string;
  progress: string;
  stopping: AbortController;
  isStopRequested: boolean;
  ended: Promise<void>;
}

/** The run request's folder of the app's installed PDF tools, when the app runs its own. */
function pdfToolsFolderOfRun(): { pdfToolsFolder?: string } {
  const pdfToolsFolder = installedPdfToolsFolder();
  return pdfToolsFolder === undefined ? {} : { pdfToolsFolder };
}

export class RunController {
  /** Takes the cards a run brings back out of the list of removed cards, in order with the user's actions; holds the default choice. */
  readonly store: BoardStore;
  /** The agent programs a board can choose from, in the order the picker lists them. */
  readonly agentPrograms: AgentProgram[];
  /** How often the cards, card order and interest profile of a board are checked for changes during a run. */
  readonly cardCheckIntervalMs: number;
  /** Where uv is found or put, and where the package cache folder is. */
  readonly uvSetup: UvSetup;
  /** Shared coordinator for uv, Python 3.12, and per-board Python environment mutations. */
  readonly python: BoardPythonManager;
  /** The package cache folder of the app, shared by all boards. */
  readonly packageCacheFolder: string;
  /** The specs of the boards' Jobs queues and the records of their runs. */
  readonly jobs: JobStore;
  /** The Pythons folder of the app, read-only to runs. */
  readonly pythonsFolder: string;
  /**
   * Emits BOARD_CHANGED with the board id when a run starts, reports progress, changes the cards or the
   * interest profile, gets a run waiting after it, or ends; the server also emits it when the user acts on
   * a card or saves the interest profile.
   */
  readonly events = new EventEmitter();
  private readonly runs = new Map<string, BoardRun>();
  private readonly targetedRuns = new Map<string, Map<string, ActiveTargetedRun>>();
  private readonly queuedSourceIngests = new Map<string, QueuedSourceIngest[]>();
  private readonly pendingSourceSyntheses = new Map<string, PendingSourceSynthesis>();
  private readonly startUpQuestions = new Map<string, StartUpQuestions>();
  private readonly maxConcurrentSourceIngests: number;
  private readonly firstAnalysisWaitMs: number;
  private readonly claimedTargetedCardIds = new Map<string, Map<string, string>>();
  private readonly boardStopGenerations = new Map<string, number>();
  private readonly exportSyntheses = new Map<string, { stop(): Promise<void> }>();
  private readonly reservedExportSyntheses = new Set<string>();
  private readonly exportJobs = new Map<string, Map<string, ActiveExportJob>>();
  private readonly lastExports = new Map<string, ExportJobOutcome>();
  private readonly deletingBoards = new Set<string>();
  /** Per board, the latest log line of a finished user request (see `readUserRequestLine`) that an interest profile update is yet to learn from. */
  private readonly interestProfileDueLines = new Map<string, number>();
  /**
   * Per file of the board's memory and per board, the user's save in progress. A board run waits for it before it
   * reads the board, and no interest profile update starts during a save of the interest profile.
   */
  private readonly memorySaves: Record<MemoryFileKind, Map<string, Promise<void>>> = { "interest-profile": new Map(), findings: new Map() };
  /** Runs that are ending and may start an interest profile update; they do not hold one back. */
  private readonly endingRuns = new Set<BoardRun | ActiveTargetedRun>();
  /** Set once the runs are being stopped for good; no run starts after that. */
  private isClosing = false;
  private stoppingAll: Promise<void> | undefined;

  constructor(
    store: BoardStore,
    agentPrograms: AgentProgram[],
    cardCheckIntervalMs: number,
    uvSetup: UvSetup,
    python = new BoardPythonManager(uvSetup),
    maxConcurrentSourceIngests = MAX_CONCURRENT_SOURCE_INGESTS,
    firstAnalysisWaitMs = FIRST_ANALYSIS_WAIT_MS,
  ) {
    this.store = store;
    this.agentPrograms = agentPrograms;
    this.cardCheckIntervalMs = cardCheckIntervalMs;
    this.uvSetup = uvSetup;
    this.python = python;
    this.maxConcurrentSourceIngests = Math.max(1, Math.floor(maxConcurrentSourceIngests));
    this.firstAnalysisWaitMs = firstAnalysisWaitMs;
    this.packageCacheFolder = python.packageCacheFolder;
    this.pythonsFolder = python.pythonsFolder;
    this.jobs = new JobStore(store, uvSetup.dataFolder);
  }

  isRunning(boardId: string): boolean {
    return this.runs.has(boardId);
  }

  hasActiveTargetedRuns(boardId: string): boolean {
    return (this.targetedRuns.get(boardId)?.size ?? 0) > 0 || (this.queuedSourceIngests.get(boardId)?.length ?? 0) > 0;
  }

  hasActiveTargetedRunForCard(boardId: string, cardId: string): boolean {
    const active = this.targetedRuns.get(boardId);
    if (active === undefined) return false;
    for (const entry of active.values()) {
      if (entry.spec.kind !== "prompt" && listTargetCardIds(entry.spec).includes(cardId)) return true;
    }
    return false;
  }

  /** The card id prefixes of the prompt runs, source ingests and runs of specs of the board that still work. */
  private readActiveTargetedCardIdPrefixes(boardId: string): string[] {
    return [...(this.targetedRuns.get(boardId)?.entries() ?? [])].flatMap(([runId, entry]) =>
      entry.spec.kind === "prompt"
        ? [promptCardIdPrefix(runId)]
        : entry.spec.kind === "source-ingest"
          ? [sourceIngestCardIdPrefix(runId)]
          : entry.spec.kind === "spec"
            ? [specRunCardIdPrefix(runId)]
            : [],
    );
  }

  hasAnyActiveTargetedRunOfKind(boardId: string, kind: TargetedRunKind): boolean {
    if (kind === "source-ingest" && (this.queuedSourceIngests.get(boardId)?.length ?? 0) > 0) return true;
    const active = this.targetedRuns.get(boardId);
    if (active === undefined) return false;
    for (const entry of active.values()) {
      if (entry.spec.kind === kind) return true;
    }
    return false;
  }

  hasActiveExportSynthesis(boardId: string): boolean {
    return this.exportSyntheses.has(boardId) || this.reservedExportSyntheses.has(boardId);
  }

  readStopGeneration(boardId: string): number {
    return this.boardStopGenerations.get(boardId) ?? 0;
  }

  hasActiveExportJobs(boardId: string): boolean {
    return (this.exportJobs.get(boardId)?.size ?? 0) > 0;
  }

  /** Returns active background export jobs on `boardId` formatted as unified active processes. */
  readActiveExportProcesses(boardId: string): ActiveProcessReport[] {
    const active = this.exportJobs.get(boardId);
    if (active === undefined) return [];
    return [...active.values()].map((job) => ({
      id: job.id,
      kind: "export",
      source: "export",
      title: job.label,
      status: job.progress,
      startedAt: job.startedAt,
      canStop: true,
    }));
  }

  /** Returns the latest finished/failed background export outcome on `boardId`, or null when none exists. */
  readLastExport(boardId: string): ExportJobOutcome | null {
    const outcome = this.lastExports.get(boardId);
    return outcome === undefined ? null : { ...outcome };
  }

  /** Clears the cached completion banner for `boardId`'s last background export (if any). */
  dismissLastExport(boardId: string): void {
    if (this.lastExports.delete(boardId)) {
      this.events.emit(BOARD_CHANGED, boardId);
    }
  }

  /** Marks `boardId` as being deleted so no run, waiting run, export, or synthesis can start on it. */
  markBoardDeleting(boardId: string): void {
    this.deletingBoards.add(boardId);
  }

  /** Clears the deleting guard for `boardId` once deletion has finished. */
  clearBoardDeleting(boardId: string): void {
    this.deletingBoards.delete(boardId);
  }

  /**
   * Starts a background export job on `boardId` so the modal can close immediately while progress
   * appears in the Running processes dropdown and completion surfaces in `board.lastExport`.
   */
  startBackgroundExport(
    boardId: string,
    label: string,
    execute: (signal: AbortSignal, reportProgress: (message: string) => void) => Promise<ExportPinnedResponse>,
    onCreated?: (exportFolder: string) => void,
    synthesizeReport = false,
  ): string {
    if (this.isClosing) throw new Error(`No export starts on board "${boardId}": the server is closing.`);
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    if (synthesizeReport) {
      if (this.hasActiveExportSynthesis(boardId)) {
        throw new RunAlreadyGoing("An export narrative synthesis is already running for this board.");
      }
      this.reservedExportSyntheses.add(boardId);
    }
    const jobId = `exp-${randomBytes(6).toString("hex")}`;
    const stopping = new AbortController();
    const emitBoardChanged = () => this.events.emit(BOARD_CHANGED, boardId);
    let hasEnded = false;
    const job: ActiveExportJob = {
      id: jobId,
      label,
      startedAt: new Date().toISOString(),
      progress: "Exporting pinned cards…",
      stopping,
      isStopRequested: false,
      ended: Promise.resolve(),
    };
    const reportProgress = (message: string) => {
      if (hasEnded) return;
      job.progress = message;
      emitBoardChanged();
    };
    let boardExports = this.exportJobs.get(boardId);
    if (boardExports === undefined) {
      boardExports = new Map();
      this.exportJobs.set(boardId, boardExports);
    }
    boardExports.set(jobId, job);

    job.ended = execute(stopping.signal, reportProgress)
      .then((result) => {
        hasEnded = true;
        if (job.isStopRequested || this.isClosing || this.deletingBoards.has(boardId)) {
          void rm(result.exportFolder, { recursive: true, force: true }).catch(() => {});
          return;
        }
        onCreated?.(result.exportFolder);
        this.lastExports.set(boardId, {
          id: jobId,
          title: label,
          status: "succeeded",
          finishedAt: new Date().toISOString(),
          result,
        });
      })
      .catch((error: unknown) => {
        hasEnded = true;
        if (job.isStopRequested || this.isClosing || this.deletingBoards.has(boardId)) return;
        const message = error instanceof Error ? error.message : String(error);
        this.lastExports.set(boardId, {
          id: jobId,
          title: label,
          status: "failed",
          finishedAt: new Date().toISOString(),
          error: message,
        });
      })
      .finally(() => {
        if (synthesizeReport) this.reservedExportSyntheses.delete(boardId);
        const current = this.exportJobs.get(boardId);
        current?.delete(jobId);
        if (current !== undefined && current.size === 0) this.exportJobs.delete(boardId);
        emitBoardChanged();
      });

    emitBoardChanged();
    return jobId;
  }

  /** Stops one active background export job on `boardId` by `jobId`. */
  async stopExportJob(boardId: string, jobId: string): Promise<boolean> {
    const job = this.exportJobs.get(boardId)?.get(jobId);
    if (job === undefined) return false;
    job.isStopRequested = true;
    job.stopping.abort();
    await job.ended;
    return true;
  }

  /** True while a general run is still active and has not yet finalized `card-order.json`. */
  isDeferringCardOrderMirror(boardId: string): boolean {
    const activeRun = this.runs.get(boardId);
    return activeRun !== undefined && !activeRun.hasFinalizedCardOrder;
  }

  /** Registers a user-created card on any active general run so finishing the run keeps it at the top of `card-order.json`. */
  async recordConcurrentUserCard(boardId: string, cardId: string, skippedBoardMirror = false): Promise<void> {
    const orderUpdate: TargetedCardOrderUpdate = { outputCardIds: [cardId], targetRemoved: false };
    const activeRun = this.runs.get(boardId);
    if (activeRun !== undefined && !activeRun.hasFinalizedCardOrder) {
      activeRun.concurrentTargetedUpdates.push(orderUpdate);
      return;
    }
    if (skippedBoardMirror) {
      try {
        const boardFolder = await this.store.boardFolder(boardId);
        await this.store.updateCardOrderForTargetedRun(boardFolder, orderUpdate, { skipBoardMirror: false });
      } catch (error) {
        if (error instanceof BoardNotFound) return;
        throw error;
      }
    }
  }

  hasAnyActiveRun(boardId: string): boolean {
    return this.isRunning(boardId) || this.hasActiveTargetedRuns(boardId);
  }

  /** Returns what the run going on the board reports now, or null when no run is going. */
  readRunReport(boardId: string): RunReport | null {
    const report = this.runs.get(boardId)?.report;
    // A copy, so that a board read that takes a while does not report progress from after it started.
    return report === undefined ? null : { ...report };
  }

  /** Returns copies of all currently active and queued targeted runs on `boardId`, oldest first. */
  readTargetedRunReports(boardId: string): TargetedRunReport[] {
    const active = this.targetedRuns.get(boardId);
    const queued = this.queuedSourceIngests.get(boardId);
    const reports: TargetedRunReport[] = [];
    if (active !== undefined) {
      for (const entry of active.values()) reports.push({ ...entry.report });
    }
    if (queued !== undefined) {
      for (const item of queued) reports.push({ ...item.report });
    }
    return reports;
  }

  /**
   * Starts a run, or, when a run is going on the board, has one more run start when that run ends, also
   * when it was stopped or failed. Every request during one run leads to that one waiting run; what the
   * waiting run is for, such as a prompt, is already in the board folder when it starts. Does nothing when Stop all
   * was pressed on the board since the request came, at the stop generation `expectedStopGeneration`.
   */
  async requestRun(boardId: string, boardFolder: string, expectedStopGeneration: number): Promise<void> {
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    if (this.readStopGeneration(boardId) !== expectedStopGeneration) return;
    if (this.takeRunRequestForFirstAnalysis(boardId)) return;
    const run = this.runs.get(boardId);
    if (run === undefined) return this.startRun(boardId, boardFolder);
    run.report.isNextRunWaiting = true;
    run.nextRunSynthesisOnly = false;
    this.events.emit(BOARD_CHANGED, boardId);
  }

  /**
   * Starts a run with no time limit. Resolves once the end-of-run message of the last run is removed
   * and the cards made before the run are recorded, so that the board read afterwards shows them as no
   * longer New; rejects, and starts no run, when that fails. Starts nothing when Stop all was pressed on the board since
   * the request came, at the stop generation `expectedStopGeneration`.
   */
  async startRun(boardId: string, boardFolder: string, expectedStopGeneration?: number): Promise<void> {
    if (expectedStopGeneration !== undefined && this.readStopGeneration(boardId) !== expectedStopGeneration) return;
    if (this.takeRunRequestForFirstAnalysis(boardId)) return;
    await this.startBoardRun(boardId, boardFolder, undefined);
  }

  /**
   * Has a request for a board run on a new board whose first analysis run has not started lead to that run, so that no
   * other board run starts before it: while the start-up window waits for answers it starts at once, else it follows the
   * source ingests and the start-up questions run as it would. Returns whether the request was taken so.
   */
  private takeRunRequestForFirstAnalysis(boardId: string): boolean {
    const state = this.startUpQuestions.get(boardId);
    if (state === undefined || state.isStartUpOver || state.isFirstAnalysisStarted) return false;
    this.startFirstAnalysisNow(boardId);
    return true;
  }

  /**
   * Starts a run. A run that fails or is cut short, or whose agent program could not read a source, leaves an
   * end-of-run message in the board folder, one sentence per line. A waiting run gets the sentences
   * about the sources that the runs before it could not read: it keeps the end-of-run message until it
   * ends and then puts those sentences into its own. Any other run (`earlierUnreadSentences` undefined)
   * removes the end-of-run message as it starts.
   */
  private async startBoardRun(
    boardId: string,
    boardFolder: string,
    earlierUnreadSentences: string[] | undefined,
    options: { preserveCardsBeforeRun?: boolean; synthesisOnly?: boolean; isFirstAnalysis?: boolean } = {},
  ): Promise<void> {
    if (this.isClosing) throw new Error(`No run starts on board "${boardId}": the runs are being stopped for good.`);
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    // The board is taken at once, so that a second start is refused while the first one gets ready.
    if (this.isRunning(boardId)) throw new RunAlreadyGoing(`A run is already going on board "${boardId}".`);
    const report: RunReport = { startedAt: new Date().toISOString(), progress: FIRST_PROGRESS, isNextRunWaiting: false, agentProgramChoice: null };
    const emitBoardChanged = () => this.events.emit(BOARD_CHANGED, boardId);
    let hasEnded = false;
    const reportProgress = (message: string) => {
      // Progress that comes after the run has ended belongs to no run.
      if (hasEnded) return;
      report.progress = message;
      emitBoardChanged();
    };
    const boardRun: BoardRun = {
      report,
      isStopRequested: false,
      stopping: new AbortController(),
      boardAtStart: undefined,
      lastFinishedRun: undefined,
      memoryAtStart: undefined,
      broughtBackCardIds: new Set(),
      concurrentTargetedUpdates: [],
      hasFinalizedCardOrder: false,
      skippedTargetedLogLines: [],
      concurrentTargetedFailures: [],
      agentRun: Promise.resolve(undefined),
      ended: Promise.resolve(),
      synthesisOnly: options.synthesisOnly ?? false,
      nextRunSynthesisOnly: false,
      nextRunUnreadSentences: [],
      isFindingsRebuildAsked: false,
      isFirstAnalysis: options.isFirstAnalysis ?? false,
      isNextRunFirstAnalysis: false,
      specRunsWithoutCards: [],
      waitingCandidateIds: [],
    };
    const bringBackCards = () =>
      this.store
        .bringBackCards(boardFolder, boardRun.broughtBackCardIds)
        .catch((error: unknown) => console.error(`Bringing back the cards that the run on board "${boardId}" asked for failed:`, error));
    let isPrepared = false;
    const prepared = (async () => {
      // The run learns from every line that the interest profile update would learn from, and is the one writer of the interest profile.
      await this.stopInterestProfileUpdate(boardId);
      // The run is the one writer of the findings note, so it carries out a rebuild that it stops.
      if (await this.stopFindingsRebuild(boardId)) boardRun.isFindingsRebuildAsked = true;
      await Promise.all(Object.values(this.memorySaves).map((saves) => saves.get(boardId)?.catch(() => {})));
      // Read when the run takes the board, so that what comes during the checks before the agent program starts is new to the next run.
      await this.store.syncMirrorsBeforeRun(boardFolder);
      await this.jobs.refreshAnalysesIndex(boardFolder);
      boardRun.boardAtStart = await readBoardAtRunStart(boardFolder, this.store.appDataFolder);
      boardRun.lastFinishedRun = await readLastFinishedRun(boardFolder, this.store.appDataFolder);
      // A first analysis run that was stopped, failed or never started leaves its task to the first board run that finishes.
      if (boardRun.lastFinishedRun === undefined && boardRun.boardAtStart.sources.length > 0) boardRun.isFirstAnalysis = true;
      const lines = boardRun.boardAtStart.interactionLogLines;
      boardRun.specRunsWithoutCards = await this.jobs.readUnrecordedSummaries(boardFolder);
      await this.restoreUnacceptedMemoryChanges(boardId, boardFolder);
      const memoryCandidateFolder = await createMemoryCandidateFolder(boardFolder, this.store.appDataFolder, this.uvSetup.dataFolder);
      boardRun.memoryCandidateFolder = memoryCandidateFolder;
      boardRun.memoryAtStart = await Promise.all([
        snapshotMemoryFile(
          boardFolder,
          "interest-profile",
          countInterestProfileLines(boardRun.lastFinishedRun, lines),
          lines,
          this.store.appDataFolder,
          memoryCandidateFolder,
        ),
        snapshotMemoryFile(
          boardFolder,
          "findings",
          countFindingsLines(boardRun.lastFinishedRun, lines),
          lines,
          this.store.appDataFolder,
          memoryCandidateFolder,
        ),
      ]);
      if (earlierUnreadSentences === undefined) await removeEndOfRunMessage(boardFolder, this.store.appDataFolder);
      await removeNothingQualifiedMessage(boardFolder, this.store.appDataFolder);
      await removeNamedCards(boardFolder, this.store.appDataFolder);
      await removeRedoResults(boardFolder, this.store.appDataFolder);
      await removeUnreadSources(boardFolder, this.store.appDataFolder);
      // Also removed here, for a run that the app did not see end (unless a prompt run is actively using it).
      if (!this.hasAnyActiveTargetedRunOfKind(boardId, "prompt")) {
        await removeCardsToBringBack(boardFolder, this.store.appDataFolder);
      }
      const shownCards = options.preserveCardsBeforeRun
        ? await readShownCardViews(boardFolder, this.store.appDataFolder)
        : await writeCardsBeforeRun(boardFolder, this.store.appDataFolder);
      boardRun.shownCardVersionsAtStart = new Map(shownCards.map((card) => [card.id, card.version]));
      boardRun.remadeCardMarksAtStart = await readRemadeCardMarks(boardFolder, this.store.appDataFolder);
      boardRun.sourceVersionsAtStart = await readSourceVersionsAtRunStart(boardFolder, this.store.appDataFolder, lines);
      boardRun.shownCardRecordsAtStart = new Map(await Promise.all(shownCards.map(async (card) => [card.id, await readCardRecordText(boardFolder, card.id)] as const)));
      await removeProminentCardsChoice(boardFolder, this.store.appDataFolder);
      boardRun.waitingCandidateIds = await this.store.readWaitingCandidates(boardFolder);
      isPrepared = true;
      return readAgentProgramChoice(boardFolder, this.store.defaultAgentProgramChoice, this.store.appDataFolder);
    })();
    let stopWatching = () => {};
    boardRun.agentRun = prepared.then((choice) => {
      report.agentProgramChoice = choice;
      stopWatching = watchRunFiles(boardFolder, this.cardCheckIntervalMs, () => void bringBackCards().then(emitBoardChanged));
      return this.startAgentRun(boardId, boardRun, boardFolder, choice, reportProgress);
    });
    let unreadSentences = earlierUnreadSentences ?? [];
    boardRun.ended = boardRun.agentRun
      .then((run) => run?.done)
      .then(
        () => undefined,
        (error: unknown) => {
          if (error instanceof RunCutShort) return makeSentence("The run was cut short", error.message) + startAgainAfterCutShort("board");
          console.error(`The run on board "${boardId}" failed:`, error);
          return makeSentence("The run failed", error instanceof Error ? error.message : String(error));
        },
      )
      .then(async (failure) => {
        hasEnded = true;
        stopWatching();
        // A run that was not prepared did not remove the file of an earlier run, which must bring nothing back.
        // Nothing reads the file after it is removed: the check of the run's files has stopped, and its last
        // bring-back is ahead of this one in the store's queue.
        if (isPrepared) {
          await bringBackCards();
          if (!this.hasAnyActiveTargetedRunOfKind(boardId, "prompt")) {
            await removeCardsToBringBack(boardFolder, this.store.appDataFolder);
          }
        }
        boardRun.hasFinalizedCardOrder = true;
        const replayUpdates = boardRun.concurrentTargetedUpdates.splice(0);
        if (isPrepared && failure === undefined && !boardRun.isStopRequested) {
          await this.store.acceptProposedCardOrderFromRun(boardFolder, replayUpdates);
        } else if (replayUpdates.length > 0) {
          for (const targetedUpdate of replayUpdates) {
            await this.store.updateCardOrderForTargetedRun(boardFolder, targetedUpdate);
          }
        }
        let tooLongQuestionCardCount = 0;
        // A targeted run that still works may have written cards that it has not yet reported; they are not this run's.
        const activeCardIdPrefixes = this.readActiveTargetedCardIdPrefixes(boardId);
        const isOfActiveTargetedRun = (cardId: string) => activeCardIdPrefixes.some((prefix) => cardId.startsWith(prefix));
        if (isPrepared && !this.deletingBoards.has(boardId)) {
          // The run made the cards new since it was prepared, other than the cards of targeted runs.
          const atStart = boardRun.sourceVersionsAtStart!;
          const targetedOutputCardIds = new Set(replayUpdates.flatMap((update) => update.outputCardIds));
          const isMadeByRun = (cardId: string) => !atStart.cardVersions.has(cardId) && !targetedOutputCardIds.has(cardId) && !isOfActiveTargetedRun(cardId);
          await tieRunCardsToSources(boardFolder, this.store.appDataFolder, atStart, isMadeByRun);
          tooLongQuestionCardCount = (await readTooLongQuestionCardIds(boardFolder, this.store.appDataFolder, isMadeByRun)).length;
          // The cards made from a source added from a suggestion card are written by the board run, or before it by the source's ingest.
          await this.store.retireFulfilledSuggestionCards(boardFolder);
        }
        const rejectedRewrites: Partial<Record<MemoryFileKind, RejectedRewrite>> = {};
        // The choice is read just before the agent program starts; without it, a change of the files is not this run's.
        const choice = report.agentProgramChoice;
        const isSuccessfulCompletion = failure === undefined && !boardRun.isStopRequested && !this.isClosing;
        const targetedCardIds = new Set([...replayUpdates.flatMap((update) => update.outputCardIds), ...boardRun.broughtBackCardIds]);
        if (isSuccessfulCompletion && boardRun.runLogFile !== undefined) {
          // The run's own cards are those new since it was prepared, other than the cards of targeted runs and the cards brought back for a prompt.
          const ownCardIds = (await readShownCardViews(boardFolder, this.store.appDataFolder))
            .map((card) => card.id)
            .filter((cardId) => !boardRun.shownCardVersionsAtStart!.has(cardId) && !targetedCardIds.has(cardId) && !isOfActiveTargetedRun(cardId));
          await this.store.applyProminentCardsChoice(boardFolder, [...boardRun.waitingCandidateIds, ...ownCardIds], [PROMINENT_CARDS_FILE], boardRun.runLogFile);
        }
        try {
          if (choice !== null && isSuccessfulCompletion) {
            // The findings note first, since an open question leaves the profile only for a finding of the note as the app keeps it.
            const snapshots = [...(boardRun.memoryAtStart ?? [])].sort((a, b) => Number(a.kind !== "findings") - Number(b.kind !== "findings"));
            for (const snapshot of snapshots) {
              rejectedRewrites[snapshot.kind] = await acceptMemoryRewrite(boardFolder, snapshot, { runKind: "board", choice }, this.store.appDataFolder);
              if (snapshot.kind === "interest-profile") await receiveStatedLineProposals(boardFolder, snapshot, this.store.appDataFolder);
            }
          } else if (!this.deletingBoards.has(boardId)) {
            const ownKinds = (boardRun.memoryAtStart ?? []).map((snapshot) => snapshot.kind);
            if (ownKinds.length > 0) {
              await this.store.restoreAcceptedMemoryFiles(boardFolder, () => ownKinds, { recordNotice: false });
            }
          }
        } finally {
          // The agent program has ended here, and no spare session holds the folder (see `RunRequest.extraWritableFolders`).
          if (boardRun.memoryCandidateFolder !== undefined) await removeMemoryCandidateFolder(boardRun.memoryCandidateFolder).catch(reportCandidateFolderLeft);
        }
        await this.restoreUnacceptedMemoryChanges(boardId, boardFolder);
        // A run may withdraw a question that its findings note or interest profile settles, so only when both were accepted.
        if (isSuccessfulCompletion && boardRun.runLogFile !== undefined && Object.values(rejectedRewrites).every((rejected) => rejected === undefined)) {
          await this.withdrawQuestionCards(boardId, boardFolder, boardRun.runLogFile);
        }
        if (isSuccessfulCompletion && boardRun.runLogFile !== undefined && boardRun.remadeCardMarksAtStart !== undefined) {
          await this.store.takeOffCheckedRemadeCardMarks(boardFolder, boardRun.remadeCardMarksAtStart, boardRun.shownCardRecordsAtStart!, boardRun.runLogFile);
        }
        if (!this.deletingBoards.has(boardId)) await this.takeOffRefusedQuestionCards(boardId, boardFolder);
        // A summary counts as recorded when the findings note names its run; else the next run is given it once more.
        if (isSuccessfulCompletion && choice !== null && !shouldLearnAgain(rejectedRewrites.findings) && boardRun.specRunsWithoutCards.length > 0) {
          await this.jobs.settleSummaries(boardFolder, boardRun.specRunsWithoutCards, await readAcceptedMemoryFile(boardFolder, "findings", this.store.appDataFolder));
        }
        const unreadSources = await readUnreadSources(boardFolder);
        const ownUnreadSentences = unreadSources.map(({ source, reason }) => makeSentence(`"${source}" could not be read`, reason));
        unreadSentences = [...new Set([...unreadSentences, ...ownUnreadSentences])];
        // A run that is not stopped and does not fail takes the lines of the log; a Remake request among them that no Remake run handled would be lost.
        const unhandledRemakeSentences =
          failure === undefined && !boardRun.isStopRequested
            ? await this.endUnhandledRemakeRequests(boardId, boardFolder, boardRun.lastFinishedRun, boardRun.boardAtStart!.interactionLogLines)
            : [];
        const sentences = [
          ...boardRun.concurrentTargetedFailures,
          ...unhandledRemakeSentences,
          failure,
          boardRun.environmentSentence,
          ...unreadSentences,
          describeTooLongQuestionCards(tooLongQuestionCardCount),
        ].filter((sentence): sentence is string => sentence !== undefined);
        if (sentences.length > 0) await writeEndOfRunMessage(boardFolder, [...new Set(sentences)].join("\n"), this.store.appDataFolder);
        else await removeEndOfRunMessage(boardFolder, this.store.appDataFolder);
        if (isSuccessfulCompletion && choice !== null && !(await this.hasBoardRunMadeSomethingNew(boardFolder, boardRun, targetedCardIds, isOfActiveTargetedRun))) {
          await this.store.appendNothingQualifiedMessage(boardFolder, makeSentence("Update board", NOTHING_NEW_QUALIFIED));
        }
        // A stopped, failed or cut short run may not have followed what the user did, so the next run takes it as new.
        // A run that was not stopped and did not fail or end early has been prepared and has run its agent program.
        if (failure === undefined && !boardRun.isStopRequested) {
          const interactionLogLines = boardRun.boardAtStart!.interactionLogLines;
          const activeTargetedLines = [...(this.targetedRuns.get(boardId)?.values() ?? [])]
            .map((entry) => entry.spec.logLineNumber)
            .filter((line): line is number => line !== undefined);
          const outcomes = await readTargetedOutcomes(boardFolder, this.store.appDataFolder);
          const settledTargetedLines = new Set<number>([
            ...outcomes.handledLines,
            ...Object.values(outcomes.remakes).map((outcome) => outcome.lineNumber),
            ...Object.values(outcomes.webSearches).map((outcome) => outcome.lineNumber),
            ...Object.values(outcomes.prompts).map((outcome) => outcome.lineNumber),
          ]);
          const unsettledTargetedLines = [
            ...new Set([
              ...activeTargetedLines,
              ...boardRun.skippedTargetedLogLines.filter((line) => !settledTargetedLines.has(line)),
            ]),
          ]
            .filter((line) => line >= 1 && line <= interactionLogLines)
            .sort((a, b) => a - b);
          const afterLineOf = (kind: MemoryFileKind) => boardRun.memoryAtStart!.find((snapshot) => snapshot.kind === kind)!.afterLine;
          await writeLastFinishedRun(
            boardFolder,
            {
              interactionLogLines,
              sources: boardRun.boardAtStart!.sources,
              ...(unsettledTargetedLines.length > 0 ? { unsettledTargetedLines } : {}),
              ...(shouldLearnAgain(rejectedRewrites["interest-profile"]) ? { interestProfileLines: afterLineOf("interest-profile") } : {}),
              ...(shouldLearnAgain(rejectedRewrites.findings) ? { findingsLines: afterLineOf("findings") } : {}),
            },
            this.store.appDataFolder,
          );
        }
        if (boardRun.isFirstAnalysis) await this.endStartUp(boardId);
      })
      .catch((error: unknown) => console.error(`Recording the end of the run on board "${boardId}" failed:`, error))
      .finally(async () => {
        // Started before this run leaves the board, so that the board never shows a moment with neither of them.
        this.endingRuns.add(boardRun);
        await this.updateInterestProfileWhenDue(boardId, boardFolder);
        this.runs.delete(boardId);
        this.endingRuns.delete(boardRun);
        // The waiting run takes the board at once and reports it once the cards before it are recorded.
        // One that fails to start is reported where it ends, as every run is.
        if (report.isNextRunWaiting && !this.isClosing && !this.deletingBoards.has(boardId)) {
          const nextUnread = [...new Set([...unreadSentences, ...boardRun.nextRunUnreadSentences])];
          await this.startBoardRun(boardId, boardFolder, nextUnread, {
            synthesisOnly: boardRun.nextRunSynthesisOnly,
            isFirstAnalysis: boardRun.isNextRunFirstAnalysis,
          }).catch(() => {});
        } else {
          emitBoardChanged();
        }
      });
    this.runs.set(boardId, boardRun);
    // A run that cannot start has ended, and left its end-of-run message, before the caller hears of it.
    await prepared.catch(async (error: unknown) => {
      await boardRun.ended;
      throw error;
    });
    emitBoardChanged();
  }

  /**
   * The choice a new board starts with: the choice made last in the picker when the app runs its agent
   * program, that agent program is available and it offers the model and effort level; that agent program
   * with its default model and effort level when it is available and does not offer them; else the first
   * available agent program with its default; else undefined, when no agent program is available.
   */
  async chooseForNewBoard(lastChoice: AgentProgramChoice | undefined): Promise<AgentProgramChoice | undefined> {
    // Asked all at once, so that the wait is at most one limit. Any failure to list the models makes an
    // agent program unavailable here, as in the picker.
    const modelLists = await Promise.all(this.agentPrograms.map((agentProgram) => agentProgram.listModels().catch(() => undefined)));
    const defaultChoiceOf = (index: number) => ({ agentProgram: this.agentPrograms[index]!.name, ...this.agentPrograms[index]!.defaultChoice });
    const lastIndex = this.agentPrograms.findIndex((agentProgram) => agentProgram.name === lastChoice?.agentProgram);
    const lastModels = modelLists[lastIndex];
    if (lastChoice !== undefined && lastModels !== undefined) {
      return findModelChoiceProblem(lastChoice, lastModels) === undefined ? lastChoice : defaultChoiceOf(lastIndex);
    }
    const firstIndex = modelLists.findIndex((models) => models !== undefined);
    return firstIndex === -1 ? undefined : defaultChoiceOf(firstIndex);
  }

  /**
   * Launches a parallel batch of per-source ingestion workers (up to `maxConcurrentSourceIngests`
   * active concurrently, with FIFO queueing for any remainder). As each worker completes, its cards
   * are spliced immediately onto the board; once all workers finish (with at least one success and
   * no `Stop all` cancellation), a single lightweight cross-source synthesis run starts automatically. Starts nothing
   * when Stop all was pressed on the board since the request came, at the stop generation `expectedStopGeneration`.
   */
  async startSourceIngestionBatch(
    boardId: string,
    boardFolder: string,
    sourceNames: readonly string[],
    expectedStopGeneration: number,
  ): Promise<TargetedRunReport[]> {
    if (this.isClosing) throw new Error(`No source ingestion starts on board "${boardId}": the runs are being stopped for good.`);
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    const stopGen = expectedStopGeneration;
    if (sourceNames.length === 0 || this.readStopGeneration(boardId) !== stopGen) return [];
    let preserveCardsBeforeRun = false;
    if (!this.isRunning(boardId) && !this.hasAnyActiveTargetedRunOfKind(boardId, "source-ingest")) {
      await removeEndOfRunMessage(boardFolder, this.store.appDataFolder);
      await writeCardsBeforeRun(boardFolder, this.store.appDataFolder);
      preserveCardsBeforeRun = true;
      if (this.isClosing || this.deletingBoards.has(boardId) || this.readStopGeneration(boardId) !== stopGen) return [];
    }
    const existingSynthesis = this.pendingSourceSyntheses.get(boardId);
    if (existingSynthesis !== undefined) {
      existingSynthesis.boardFolder = boardFolder;
      existingSynthesis.preserveCardsBeforeRun = existingSynthesis.preserveCardsBeforeRun || preserveCardsBeforeRun;
    } else {
      this.pendingSourceSyntheses.set(boardId, {
        boardFolder,
        succeededCount: 0,
        readCount: 0,
        errorSentences: [],
        preserveCardsBeforeRun,
      });
    }

    const batchId = `sb-${randomBytes(6).toString("hex")}`;
    const isNewBoard = this.startUpQuestions.get(boardId)?.isStartUpOver === false;
    const reports: TargetedRunReport[] = [];
    const initialPrepared: Promise<unknown>[] = [];
    for (const sourceName of sourceNames) {
      const runId = this.allocateTargetedRunId(boardId);
      const spec: Extract<TargetedRunSpec, { kind: "source-ingest" }> = {
        kind: "source-ingest",
        sourceName,
        label: formatSourceIngestLabel(sourceName),
        batchId,
        isNewBoard,
      };
      if (this.activeSourceIngestCount(boardId) < this.maxConcurrentSourceIngests) {
        const launched = this.launchTargetedRun(boardId, boardFolder, spec, {
          preallocatedRunId: runId,
          stopGeneration: stopGen,
          emitOnStart: false,
        });
        reports.push(launched.report);
        initialPrepared.push(launched.prepared);
      } else {
        const report: TargetedRunReport = {
          id: runId,
          kind: "source-ingest",
          sourceName,
          label: spec.label,
          progress: "Waiting",
          isWaiting: true,
          agentProgramChoice: null,
        };
        let queue = this.queuedSourceIngests.get(boardId);
        if (queue === undefined) {
          queue = [];
          this.queuedSourceIngests.set(boardId, queue);
        }
        queue.push({ id: runId, boardFolder, spec, stopGeneration: stopGen, report });
        reports.push({ ...report });
      }
    }
    this.events.emit(BOARD_CHANGED, boardId);
    await Promise.all(initialPrepared);
    return reports;
  }

  /**
   * Starts the start-up questions run of a new board, beside its source ingests. Does nothing when the board has no
   * sources. The first analysis run waits for it, and the questions are shown until that run has ended, and then become
   * question cards (see `StartUpQuestions`).
   */
  async startStartUpQuestions(boardId: string, boardFolder: string): Promise<void> {
    if (this.isClosing) throw new Error(`No start-up questions run starts on board "${boardId}": the runs are being stopped for good.`);
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    if ((await readBoardAtRunStart(boardFolder, this.store.appDataFolder)).sources.length === 0) return;
    if (this.isClosing || this.deletingBoards.has(boardId)) return;
    this.startUpQuestions.set(boardId, {
      boardFolder,
      questions: undefined,
      askedAt: undefined,
      choice: undefined,
      firstAnalysis: undefined,
      answersDueAt: undefined,
      wait: undefined,
      isFirstAnalysisStarted: false,
      isStartUpOver: false,
      isBeingMadeIntoCards: false,
      secondTry: undefined,
      leftOutCount: 0,
      isWaitRecordOutdated: false,
    });
    const launched = this.launchTargetedRun(
      boardId,
      boardFolder,
      { kind: "start-up-questions", label: "Preparing questions about your sources" },
      { stopGeneration: this.readStopGeneration(boardId), emitOnStart: true },
    );
    void launched.prepared.catch(() => {});
  }

  /**
   * After the app started, before any run on the board: ends the Remake requests that an earlier app left unhandled,
   * because it closed or ended during their runs (see `endUnhandledRemakeRequests`), and the runs of Redo these it did
   * not see end, which leave the cards as they were and list them again, in the end-of-run message.
   */
  async endRemakesLeftUnhandled(boardId: string, boardFolder: string): Promise<void> {
    const sentences = await this.endUnhandledRemakeRequests(boardId, boardFolder, await readLastFinishedRun(boardFolder, this.store.appDataFolder), undefined);
    for (const label of await this.store.endRedosLeftUnfinished(boardFolder)) {
      sentences.push(makeSentence(`"${label}" did not finish, so the cards stay as they were`, "Asked questions lists them again"));
    }
    for (const sentence of sentences) await this.store.appendEndOfRunMessage(boardFolder, sentence);
  }

  /**
   * Records as ended without a card each Remake request that a board run takes as new (after the lines that the last
   * finished run `lastFinishedRun` took, or among its unsettled targeted lines), up to line `upToLine` of the log of
   * interactions, and that no Remake run handled or handles now and the app did not refuse: its run did not start, or
   * its end could not be recorded. Only a Remake run carries out a Remake request. Returns, for each whose card is still
   * shown, the sentence that says that Remake on the card starts it again.
   */
  private async endUnhandledRemakeRequests(
    boardId: string,
    boardFolder: string,
    lastFinishedRun: BoardAtRunStart | undefined,
    upToLine: number | undefined,
  ): Promise<string[]> {
    const earlierLines = lastFinishedRun?.interactionLogLines ?? 0;
    const unsettledEarlierLines = new Set(lastFinishedRun?.unsettledTargetedLines ?? []);
    const outcomes = await readTargetedOutcomes(boardFolder, this.store.appDataFolder);
    const settledLines = new Set([
      ...outcomes.handledLines,
      ...outcomes.refusedLines,
      ...Object.values(outcomes.remakes).map((outcome) => outcome.lineNumber),
      ...[...(this.targetedRuns.get(boardId)?.values() ?? [])].map((entry) => entry.spec.logLineNumber),
    ]);
    const unhandled = (await readRemakeRequests(boardFolder, 0, upToLine, this.store.appDataFolder)).filter(
      ({ lineNumber }) => (lineNumber > earlierLines || unsettledEarlierLines.has(lineNumber)) && !settledLines.has(lineNumber),
    );
    const sentences: string[] = [];
    for (const { cardId, lineNumber } of unhandled) {
      await this.store.recordTargetedRemakeOutcome(boardFolder, cardId, { lineNumber, outputCardIds: [] });
      let title: string | undefined;
      try {
        title = await this.store.readRemakeCardTitle(boardId, cardId);
      } catch (error) {
        // A card that is no longer shown is not remade.
        if (error instanceof BoardNotFound) continue;
        throw error;
      }
      sentences.push(makeSentence(`Remaking "${title ?? cardId}" did not finish`, "Remake on the card starts it again"));
    }
    return sentences;
  }

  /**
   * After the app started, before any run on the board: keeps the start-up questions of a new board that an earlier app
   * showed when it closed or ended. When its window waited for answers and no first analysis run took the board, they
   * are shown again, with the answers and declines in the log of interactions, and the wait for answers starts again
   * from now. Otherwise, when the source ingests had not ended or the first analysis run had started, they become
   * question cards, and no first analysis run starts. No start-up questions run starts.
   */
  async resumeStartUpWait(boardId: string, boardFolder: string): Promise<void> {
    const wait = await this.store.readStartUpWait(boardFolder);
    if (wait === undefined) return;
    const { errorSentences, preserveCardsBeforeRun } = wait;
    const isFirstAnalysisTaken =
      (await readLastFinishedRun(boardFolder, this.store.appDataFolder)) !== undefined || (await this.store.readFirstAnalysisRun(boardFolder)) !== undefined;
    if (isFirstAnalysisTaken || errorSentences === undefined || preserveCardsBeforeRun === undefined) {
      await this.makeStartUpQuestionsIntoCards(boardId, {
        boardFolder,
        questions: wait.questions,
        askedAt: wait.askedAt,
        choice: wait.choice,
        firstAnalysis: undefined,
        answersDueAt: undefined,
        wait: undefined,
        isFirstAnalysisStarted: isFirstAnalysisTaken,
        isStartUpOver: true,
        isBeingMadeIntoCards: false,
        // A second try that was going when the earlier app closed does not start again.
        secondTry: undefined,
        leftOutCount: wait.leftOutQuestionCount ?? 0,
        isWaitRecordOutdated: false,
      });
      return;
    }
    this.startUpQuestions.set(boardId, {
      boardFolder,
      questions: wait.questions,
      askedAt: wait.askedAt,
      choice: wait.choice,
      firstAnalysis: { boardFolder, succeededCount: 0, readCount: 0, errorSentences, preserveCardsBeforeRun },
      answersDueAt: Date.now() + this.firstAnalysisWaitMs,
      wait: undefined,
      isFirstAnalysisStarted: false,
      isStartUpOver: false,
      isBeingMadeIntoCards: false,
      // A second try that was going when the earlier app closed does not start again: its questions are left out.
      secondTry: undefined,
      leftOutCount: wait.leftOutQuestionCount ?? 0,
      isWaitRecordOutdated: false,
    });
    await this.startFirstAnalysisWhenDue(boardId);
  }

  /** The start-up questions of the board while they are shown, most important first; empty when none are. */
  readStartUpQuestions(boardId: string): StartUpQuestion[] {
    return this.startUpQuestions.get(boardId)?.questions ?? [];
  }

  /** How many start-up questions the app refused as too long and left out, while the start-up questions are shown; 0 otherwise. */
  readLeftOutStartUpQuestionCount(boardId: string): number {
    return this.startUpQuestions.get(boardId)?.leftOutCount ?? 0;
  }

  /** When the start-up questions shown on the board were asked, in ms since the epoch; undefined while none are shown. */
  readStartUpQuestionsAskedAt(boardId: string): number | undefined {
    return this.startUpQuestions.get(boardId)?.askedAt;
  }

  /** When the first analysis run starts by itself, while the start-up window waits for answers; undefined otherwise. */
  readFirstAnalysisStart(boardId: string): string | undefined {
    return this.startUpQuestions.get(boardId)?.wait?.startsAt;
  }

  /** Called once the user answered start-up questions: the wait for answers starts again from now, and the first analysis run starts when it is due. */
  async receiveStartUpAnswers(boardId: string): Promise<void> {
    const state = this.startUpQuestions.get(boardId);
    if (state?.questions === undefined || state.isStartUpOver) return;
    state.answersDueAt = Date.now() + this.firstAnalysisWaitMs;
    await this.startFirstAnalysisWhenDue(boardId);
  }

  /** Starts the first analysis run at once, while the start-up window waits for answers; does nothing otherwise. */
  startFirstAnalysisNow(boardId: string): void {
    if (this.startUpQuestions.get(boardId)?.wait !== undefined) this.startFirstAnalysis(boardId);
  }

  /** The first analysis run while the start-up window waits for answers, as a waiting process that Stop cancels; none otherwise. */
  readFirstAnalysisWaitProcesses(boardId: string): ActiveProcessReport[] {
    if (this.startUpQuestions.get(boardId)?.wait === undefined) return [];
    return [{ id: "first-analysis", kind: "run", source: "board-run", title: "First analysis", status: "Waiting for answers", isWaiting: true }];
  }

  /**
   * Starts an independent targeted subagent run (card remake, web search, prompt,
   * or source ingestion) concurrently alongside any general board run and other targeted runs.
   * Rejects with TargetedRunAlreadyGoing (409) when a targeted run is already active for the same `targetCardId`.
   */
  async startTargetedRun(
    boardId: string,
    boardFolder: string,
    spec: TargetedRunSpec,
    options: { expectedStopGeneration?: number; runId?: string } = {},
  ): Promise<TargetedRunReport> {
    if (this.isClosing) throw new Error(`No targeted run starts on board "${boardId}": the runs are being stopped for good.`);
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    const refusal = this.readTargetedRunRefusal(boardId, spec, options.expectedStopGeneration);
    if (refusal !== undefined) {
      // The request is already in the log, so its line is marked refused: no run acts on it and the interest profile does not learn from it.
      if (spec.logLineNumber !== undefined) {
        await this.store.recordRefusedRequest(boardFolder, spec.logLineNumber);
        // A window that already lists a refused prompt in its prompt history drops it.
        this.events.emit(BOARD_CHANGED, boardId);
      }
      throw new TargetedRunAlreadyGoing(refusal);
    }
    const launched = this.launchTargetedRun(boardId, boardFolder, spec, {
      ...(options.runId === undefined ? {} : { preallocatedRunId: options.runId }),
      stopGeneration: this.readStopGeneration(boardId),
      emitOnStart: true,
    });
    await launched.prepared;
    return launched.report;
  }

  /** Returns why the targeted run `spec` cannot start on the board now, or undefined when it can. */
  private readTargetedRunRefusal(boardId: string, spec: TargetedRunSpec, expectedStopGeneration: number | undefined): string | undefined {
    if (expectedStopGeneration !== undefined && this.readStopGeneration(boardId) !== expectedStopGeneration) {
      return `Processes on board "${boardId}" were stopped while starting this task.`;
    }
    const busyCardId = spec.kind === "prompt" ? undefined : listTargetCardIds(spec).find((cardId) => this.hasActiveTargetedRunForCard(boardId, cardId));
    if (busyCardId !== undefined) {
      return `A targeted run for card "${busyCardId}" is already running on board "${boardId}".`;
    }
    if (spec.kind === "prompt") {
      let activePrompts = 0;
      for (const existing of this.targetedRuns.get(boardId)?.values() ?? []) {
        if (existing.spec.kind === "prompt") activePrompts++;
      }
      if (activePrompts >= MAX_CONCURRENT_PROMPTS) {
        return `At most ${MAX_CONCURRENT_PROMPTS} prompts can run at once on board "${boardId}". Wait for one to finish or stop one first.`;
      }
    }
    return undefined;
  }

  /** For the run of the spec going on the board that asks whether to keep going: lets it go on as long again. Returns whether there was one. */
  keepSpecRunGoing(boardId: string, specId: string): boolean {
    for (const entry of this.targetedRuns.get(boardId)?.values() ?? []) {
      if (entry.spec.kind !== "spec" || entry.spec.specId !== specId || entry.report.overtimeSince === undefined) continue;
      delete entry.report.overtimeSince;
      this.askBeforeOvertime(boardId, entry, entry.spec.overtimeAfterMs);
      this.events.emit(BOARD_CHANGED, boardId);
      return true;
    }
    return false;
  }

  /** Marks the run as gone on too long after `afterMs`, which the Jobs dropdown shows as a question; the run itself goes on. */
  private askBeforeOvertime(boardId: string, entry: ActiveTargetedRun, afterMs: number): void {
    clearTimeout(entry.overtimeTimer);
    entry.overtimeTimer = setTimeout(() => {
      entry.report.overtimeSince = new Date().toISOString();
      this.events.emit(BOARD_CHANGED, boardId);
    }, Math.min(afterMs, MAX_TIMER_DELAY_MS));
    entry.overtimeTimer.unref();
  }

  private launchTargetedRun(
    boardId: string,
    boardFolder: string,
    spec: TargetedRunSpec,
    options: { preallocatedRunId?: string; stopGeneration: number; emitOnStart: boolean },
  ): { report: TargetedRunReport; prepared: Promise<void> } {
    const runId = options.preallocatedRunId ?? this.allocateTargetedRunId(boardId);
    const startedAt = new Date().toISOString();
    const report: TargetedRunReport = {
      id: runId,
      kind: spec.kind,
      ...(spec.targetCardId === undefined ? {} : { targetCardId: spec.targetCardId }),
      ...(spec.kind === "source-ingest" ? { sourceName: spec.sourceName } : {}),
      ...(spec.kind === "spec" ? { specId: spec.specId } : {}),
      label: spec.label,
      startedAt,
      progress: FIRST_PROGRESS,
      agentProgramChoice: null,
    };
    const emitBoardChanged = () => this.events.emit(BOARD_CHANGED, boardId);
    let hasEnded = false;
    const reportProgress = (message: string) => {
      if (hasEnded) return;
      report.progress = message;
      emitBoardChanged();
    };
    const entry: ActiveTargetedRun = {
      spec,
      report,
      startedAt,
      stopGeneration: options.stopGeneration,
      isStopRequested: false,
      stopping: new AbortController(),
      broughtBackCardIds: new Set(),
      agentRun: Promise.resolve(undefined),
      ended: Promise.resolve(),
    };
    const bringBackCards = () =>
      this.store
        .bringBackCards(boardFolder, entry.broughtBackCardIds)
        .catch((error: unknown) => console.error(`Bringing back cards for targeted run "${runId}" on board "${boardId}" failed:`, error));
    let boardTargeted = this.targetedRuns.get(boardId);
    if (boardTargeted === undefined) {
      boardTargeted = new Map();
      this.targetedRuns.set(boardId, boardTargeted);
    }
    // Registered synchronously before any await so duplicate requests and concurrency caps never race.
    boardTargeted.set(runId, entry);
    if (spec.kind === "spec") this.askBeforeOvertime(boardId, entry, spec.overtimeAfterMs);

    let cardIdsBefore = new Set<string>();
    let sourceVersionsAtStart: SourceVersionsAtRunStart | undefined;
    let remakeOriginal: RemakeOriginal | undefined;
    /** For a run that redoes the cards made with an earlier answer: the cards it may remake, as they were before it. */
    let redoOriginals: RemakeOriginal[] = [];
    const prepared = (async () => {
      // The cards of a run of an analysis plan stay off the board until it reports that it succeeded.
      if (spec.kind === "spec") await this.store.withholdAnalysisCards(boardFolder, specRunCardIdPrefix(runId));
      await this.store.syncMirrorsBeforeRun(boardFolder, { skipCardOrderMirror: this.isRunning(boardId) });
      await this.jobs.refreshAnalysesIndex(boardFolder);
      cardIdsBefore = await listCardFileIds(boardFolder);
      const { interactionLogLines } = await readBoardAtRunStart(boardFolder, this.store.appDataFolder);
      sourceVersionsAtStart = await readSourceVersionsAtRunStart(boardFolder, this.store.appDataFolder, interactionLogLines);
      if (spec.kind === "web-search" || spec.kind === "prompt") {
        await removeNothingQualifiedMessage(boardFolder, this.store.appDataFolder);
        await removeNamedCards(boardFolder, this.store.appDataFolder);
      }
      if (spec.kind === "remake-card") remakeOriginal = await this.store.readRemakeOriginal(boardFolder, spec.targetCardId);
      if (spec.kind === "redo-cards") {
        const originals = await Promise.all(spec.targetCards.map((card) => this.store.readRemakeOriginal(boardFolder, card.id)));
        redoOriginals = originals.filter((original): original is RemakeOriginal => original !== undefined);
      }
      await this.restoreUnacceptedMemoryChanges(boardId, boardFolder);
      if (spec.kind === "interest-profile") {
        entry.memoryCandidateFolder = await createMemoryCandidateFolder(boardFolder, this.store.appDataFolder, this.uvSetup.dataFolder);
        entry.memoryAtStart = await snapshotMemoryFile(
          boardFolder,
          "interest-profile",
          spec.learnedLines,
          spec.interactionLogLines,
          this.store.appDataFolder,
          entry.memoryCandidateFolder,
        );
      }
      if (spec.kind === "findings-rebuild") {
        // A rebuild learns from no line of the log; it waits for the user's save in progress, which it would overwrite.
        await this.memorySaves.findings.get(boardId)?.catch(() => {});
        const { interactionLogLines } = await readBoardAtRunStart(boardFolder, this.store.appDataFolder);
        entry.memoryCandidateFolder = await createMemoryCandidateFolder(boardFolder, this.store.appDataFolder, this.uvSetup.dataFolder);
        entry.memoryAtStart = await snapshotMemoryFile(
          boardFolder,
          "findings",
          interactionLogLines,
          interactionLogLines,
          this.store.appDataFolder,
          entry.memoryCandidateFolder,
        );
      }
      return readAgentProgramChoice(boardFolder, this.store.defaultAgentProgramChoice, this.store.appDataFolder);
    })();
    let stopWatching = () => {};
    entry.agentRun = prepared.then((choice) => {
      report.agentProgramChoice = choice;
      stopWatching = watchRunFiles(boardFolder, this.cardCheckIntervalMs, () => {
        if (spec.kind === "prompt") {
          void bringBackCards().then(emitBoardChanged);
        } else {
          emitBoardChanged();
        }
      });
      return this.startTargetedAgentRun(boardFolder, entry, choice, reportProgress);
    });

    const manifestRelativePath = `${TARGETED_RUNS_WORK_FOLDER}/${runId}/${TARGETED_RUN_OUTPUT_FILE}`;
    // Kept for the end of a run of a spec, which is recorded however the run ended; failed until the run reported success and its cards were checked.
    let specRunFailure: string | undefined = SPEC_RUN_END_UNCHECKED;
    let specRunCardIds: string[] = [];
    /** Why the run of a spec failed, as the end-of-run message gives it after the spec's name. */
    let specRunReason: string | undefined;
    const unreadSourceRelativePath = `${TARGETED_RUNS_WORK_FOLDER}/${runId}/${TARGETED_RUN_UNREAD_SOURCE_FILE}`;
    const recordTargetedFailure = async (failure: string): Promise<string> => {
      const sentence =
        spec.kind === "remake-card"
          ? makeSentence(`Remaking "${spec.label}" failed`, failure)
          : spec.kind === "redo-cards" || spec.kind === "web-search" || spec.kind === "source-ingest" || spec.kind === "interest-profile" || spec.kind === "findings-rebuild" || spec.kind === "spec" || spec.kind === "start-up-questions"
            ? makeSentence(`"${spec.label}" failed`, failure)
            : makeSentence(`Prompt "${spec.label}" failed`, failure);
      if (spec.kind === "spec") specRunReason = failure;
      this.runs.get(boardId)?.concurrentTargetedFailures.push(sentence);
      await this.store.appendEndOfRunMessage(boardFolder, sentence);
      return sentence;
    };
    let isUserNamespaceRefused = false;
    entry.ended = entry.agentRun
      .then((run) => run?.done)
      .then(
        () => undefined,
        (error: unknown) => {
          if (entry.isStopRequested || this.isClosing) return undefined;
          isUserNamespaceRefused = error instanceof UserNamespaceRefused;
          if (error instanceof RunCutShort) return makeSentence("The run was cut short", error.message) + startAgainAfterCutShort(spec.kind);
          console.error(`Targeted run "${runId}" (${spec.kind}) on board "${boardId}" failed:`, error);
          return makeSentence("The run failed", error instanceof Error ? error.message : String(error));
        },
      )
      .then(async (failure) => {
        hasEnded = true;
        stopWatching();
        if (failure !== undefined) specRunFailure = failure;
        if (spec.kind === "prompt") {
          await bringBackCards();
          const otherPromptRunning = [...(this.targetedRuns.get(boardId)?.entries() ?? [])].some(
            ([id, other]) => id !== runId && other.spec.kind === "prompt",
          );
          if (!this.isRunning(boardId) && !otherPromptRunning) {
            await removeCardsToBringBack(boardFolder, this.store.appDataFolder);
          }
        }
        const choice = report.agentProgramChoice;
        const isSuccessfulCompletion = failure === undefined && !entry.isStopRequested && !this.isClosing;
        const memoryAtStart = entry.memoryAtStart;
        let rejectedRewrite: RejectedRewrite | undefined;
        try {
          rejectedRewrite =
            !isSuccessfulCompletion || memoryAtStart === undefined || choice === null || (spec.kind !== "interest-profile" && spec.kind !== "findings-rebuild")
              ? undefined
              : await acceptMemoryRewrite(boardFolder, memoryAtStart, { runKind: spec.kind, choice }, this.store.appDataFolder);
          if (isSuccessfulCompletion && choice !== null && spec.kind === "interest-profile" && memoryAtStart !== undefined) {
            await receiveStatedLineProposals(boardFolder, memoryAtStart, this.store.appDataFolder);
          }
          if (!isSuccessfulCompletion && memoryAtStart !== undefined && !this.deletingBoards.has(boardId)) {
            const kind = memoryAtStart.kind;
            await this.store.restoreAcceptedMemoryFiles(boardFolder, () => [kind], { recordNotice: false });
          }
        } finally {
          // The agent program has ended here, and no spare session holds the folder (see `RunRequest.extraWritableFolders`).
          if (entry.memoryCandidateFolder !== undefined) await removeMemoryCandidateFolder(entry.memoryCandidateFolder).catch(reportCandidateFolderLeft);
        }
        await this.restoreUnacceptedMemoryChanges(boardId, boardFolder);
        if (spec.kind === "start-up-questions") {
          if (failure !== undefined && !entry.isStopRequested && !this.isClosing && !this.deletingBoards.has(boardId)) {
            console.warn(`Start-up questions run on board "${boardId}" failed: ${failure}`);
          }
          const written = failure === undefined && !entry.isStopRequested ? await readStartUpQuestionsFile(boardFolder, runId, this.store.appDataFolder) : { questions: [], tooLong: [] };
          if (spec.tooLongQuestions === undefined) await this.receiveStartUpQuestions(boardId, written, choice);
          else await this.receiveStartUpQuestionsAgain(boardId, runId, written.questions, choice);
          return;
        }
        if (remakeOriginal !== undefined && (failure !== undefined || entry.isStopRequested) && !this.deletingBoards.has(boardId)) {
          // A remake that failed or was stopped leaves no half-written card in place of the original.
          await this.store.restoreRemakeOriginal(boardFolder, remakeOriginal);
        }
        if (spec.kind === "redo-cards" && (failure !== undefined || entry.isStopRequested) && !this.deletingBoards.has(boardId)) {
          for (const original of redoOriginals) await this.store.restoreRemakeOriginal(boardFolder, original);
          // The cards are listed again, so that the user can choose again; a closing app leaves that to its next start.
          if (!this.isClosing) {
            await this.store.endEarlierAnswerRedo(boardFolder, spec.answerLineNumber, false);
            if (failure === undefined) await this.store.appendEndOfRunMessage(boardFolder, `"${spec.label}" was stopped, so the cards stay as they were.`);
          }
        }
        if (failure === undefined && !entry.isStopRequested) {
          if (spec.kind === "findings-rebuild") return;
          if (spec.kind === "redo-cards") {
            await this.settleRedo(boardFolder, runId, spec, redoOriginals, sourceVersionsAtStart!, entry.runLogFile, recordTargetedFailure);
            return;
          }
          if (spec.kind === "interest-profile") {
            // A question the new interest profile settles stays when the profile was not accepted.
            if (entry.runLogFile !== undefined && rejectedRewrite === undefined) await this.withdrawQuestionCards(boardId, boardFolder, entry.runLogFile);
            const lastFinishedRun = await readLastFinishedRun(boardFolder, this.store.appDataFolder);
            if (lastFinishedRun !== undefined && !shouldLearnAgain(rejectedRewrite)) {
              await writeLastFinishedRun(boardFolder, { ...lastFinishedRun, interestProfileLines: spec.interactionLogLines }, this.store.appDataFolder);
            }
            return;
          }
          const userRequestLine = readUserRequestLine(spec);
          if (userRequestLine !== undefined) {
            this.interestProfileDueLines.set(boardId, Math.max(this.interestProfileDueLines.get(boardId) ?? 0, userRequestLine));
          }
          const unreadReport =
            spec.kind === "source-ingest" ? await readTargetedUnreadSource(boardFolder, unreadSourceRelativePath) : undefined;
          const reportedSpecRunEnd = spec.kind === "spec" ? await readReportedSpecRunEnd(boardFolder, spec.runFolder) : undefined;
          if (spec.kind === "spec" && reportedSpecRunEnd?.outcome === "done" && !this.isClosing) {
            await this.store.showAnalysisCards(boardFolder, specRunCardIdPrefix(runId));
          }
          const { cardIds: claimedOutputCardIds, list: outputList } = await resolveTargetedOutputCardIds(
            boardFolder,
            manifestRelativePath,
            spec.kind === "prompt" || spec.kind === "source-ingest" ? undefined : spec.targetCardId,
            cardIdsBefore,
            spec.kind === "source-ingest" ? sourceIngestCardIdPrefix(runId) : spec.kind === "spec" ? specRunCardIdPrefix(runId) : undefined,
          );
          await tieRunCardsToSources(boardFolder, this.store.appDataFolder, sourceVersionsAtStart!, (cardId) => claimedOutputCardIds.includes(cardId));
          // A prompt names an existing card instead of making its crop again.
          const { refusedCardIds, repeatedCardIds } =
            spec.kind === "prompt" && entry.runLogFile !== undefined
              ? await this.store.refuseRepeatedCrops(boardFolder, claimedOutputCardIds.filter((cardId) => !cardIdsBefore.has(cardId)), entry.runLogFile)
              : { refusedCardIds: [], repeatedCardIds: [] };
          // A source ingest and a run of a spec count only the cards that are shown, which decide whether a synthesis run follows.
          const rawOutputCardIds =
            spec.kind === "source-ingest" || spec.kind === "spec"
              ? await filterShownCardIds(boardFolder, claimedOutputCardIds, this.store.appDataFolder)
              : claimedOutputCardIds.filter((cardId) => !refusedCardIds.includes(cardId));
          if (spec.kind === "source-ingest" && (entry.isStopRequested || this.deletingBoards.has(boardId))) {
            return;
          }
          // Reject output card ids already claimed by another active targeted run on this board.
          let boardClaims = this.claimedTargetedCardIds.get(boardId);
          if (boardClaims === undefined) {
            boardClaims = new Map();
            this.claimedTargetedCardIds.set(boardId, boardClaims);
          }
          const outputCardIds: string[] = [];
          for (const cardId of rawOutputCardIds) {
            const owner = boardClaims.get(cardId);
            if (owner !== undefined && owner !== runId && this.targetedRuns.get(boardId)?.has(owner)) {
              continue;
            }
            boardClaims.set(cardId, runId);
            outputCardIds.push(cardId);
          }
          const reportedOutputIds = [
            ...new Set([...outputCardIds, ...(spec.kind === "prompt" ? [...entry.broughtBackCardIds] : [])]),
          ];
          // Of a remake, too, only the cards that are shown count, and the app decides whether the original stays.
          const remakeSettlement =
            remakeOriginal === undefined
              ? undefined
              : await this.store.settleRemake(
                  boardFolder,
                  remakeOriginal,
                  reportedOutputIds,
                  [...TARGETED_RUNS_WORK_FOLDER.split("/"), runId, REMADE_CARD_FOLDER],
                  sourceVersionsAtStart!,
                );
          const mergedOutputIds = remakeSettlement?.shownCardIds ?? reportedOutputIds;
          if (spec.kind === "remake-card" && mergedOutputIds.includes(spec.targetCardId)) await this.store.markCardsRestingOnRemade(boardFolder, [spec.targetCardId]);
          specRunCardIds = mergedOutputIds;
          const targetRemoved =
            remakeSettlement?.isOriginalRetired === true ||
            (spec.kind !== "prompt" &&
              spec.kind !== "source-ingest" &&
              spec.targetCardId !== undefined &&
              !(await isCardPresentOnDisk(boardFolder, spec.targetCardId)));
          if (spec.kind === "source-ingest" && (entry.isStopRequested || this.deletingBoards.has(boardId))) {
            return;
          }
          if (mergedOutputIds.length > 0 || targetRemoved) {
            await this.updateCardOrderBesideBoardRun(boardId, boardFolder, {
              ...(spec.kind === "prompt" || spec.kind === "source-ingest" || spec.targetCardId === undefined
                ? {}
                : { targetCardId: spec.targetCardId }),
              outputCardIds: mergedOutputIds,
              targetRemoved,
            });
          }
          if (spec.kind === "source-ingest" && (entry.isStopRequested || this.deletingBoards.has(boardId))) {
            return;
          }
          if (spec.kind === "source-ingest" || spec.kind === "spec") await this.store.addWaitingCandidates(boardFolder, mergedOutputIds);
          let namedCards: { cardId: string; sentence: string }[] = [];
          if (spec.kind === "prompt" && entry.runLogFile !== undefined) {
            const choiceSegments = [...TARGETED_RUNS_WORK_FOLDER.split("/"), runId, PROMINENT_CARDS_FILE];
            // A prompt chooses among the new cards it made: a card it names that was on the board before it started is not its own.
            await this.store.applyProminentCardsChoice(
              boardFolder,
              outputCardIds.filter((cardId) => !cardIdsBefore.has(cardId)),
              choiceSegments,
              entry.runLogFile,
              spec.promptText,
            );
            namedCards = await this.store.applyNamedCards(boardFolder, choiceSegments, cardIdsBefore, repeatedCardIds, entry.runLogFile, spec.label);
          }
          if (spec.kind === "remake-card") {
            // A remake that named no card while the card is still on the board did not do what was asked, unless it said why.
            const isLeftWithoutCard =
              remakeSettlement !== undefined &&
              reportedOutputIds.length === 0 &&
              mergedOutputIds.length === 0 &&
              !(await readRemovedCardIds(boardFolder, this.store.appDataFolder)).includes(spec.targetCardId);
            await this.store.recordTargetedRemakeOutcome(boardFolder, spec.targetCardId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: mergedOutputIds.length > 0 ? mergedOutputIds : isLeftWithoutCard ? [] : [spec.targetCardId],
            });
            if (mergedOutputIds.length === 0 && reportedOutputIds.length > 0) {
              await recordTargetedFailure("No remade card passed the check, so the card stays as it was");
            }
            if (isLeftWithoutCard) {
              const reason = await readNoRemakeReason(boardFolder, runId);
              const sentence =
                reason === undefined
                  ? makeSentence(`Remaking "${spec.label}" did not finish`, "Remake on the card starts it again")
                  : makeSentence(`Remaking "${spec.label}" left the card as it was`, reason);
              this.runs.get(boardId)?.concurrentTargetedFailures.push(sentence);
              await this.store.appendEndOfRunMessage(boardFolder, sentence);
            }
            if (remakeSettlement?.isOriginalRestedOn === true) {
              const sentence = makeSentence(`Remaking "${spec.label}"`, "the original stays, because other cards rest on it");
              this.runs.get(boardId)?.concurrentTargetedFailures.push(sentence);
              await this.store.appendEndOfRunMessage(boardFolder, sentence);
            }
          } else if (spec.kind === "web-search") {
            await this.store.recordTargetedWebSearchOutcome(boardFolder, runId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: mergedOutputIds,
            });
            if ((await filterShownCardIds(boardFolder, mergedOutputIds, this.store.appDataFolder)).length === 0) {
              if (outputList === "empty") await this.store.appendNothingQualifiedMessage(boardFolder, makeSentence(`"${spec.label}"`, NOTHING_NEW_QUALIFIED));
              else await recordTargetedFailure(describeOutputWithoutResult(outputList));
            }
          } else if (spec.kind === "prompt") {
            await this.store.recordTargetedPromptOutcome(boardFolder, runId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: mergedOutputIds,
              ...(namedCards.length === 0 ? {} : { namedCards }),
            });
            if (
              namedCards.length === 0 &&
              (await filterShownCardIds(boardFolder, mergedOutputIds, this.store.appDataFolder)).length === 0 &&
              (await this.jobs.readSpecIdsStartingWith(boardFolder, specIdPrefix(runId))).length === 0
            ) {
              if (outputList === "empty") await this.store.appendNothingQualifiedMessage(boardFolder, makeSentence(`Prompt "${spec.label}"`, NOTHING_NEW_QUALIFIED));
              else await recordTargetedFailure(describeOutputWithoutResult(outputList));
            }
          } else if (spec.kind === "spec") {
            const reportedEnd = reportedSpecRunEnd;
            if (reportedEnd?.outcome !== "done") {
              specRunFailure = await recordTargetedFailure(reportedEnd === undefined ? "the agent program did not report how the analysis ended" : (reportedEnd.summary ?? "the agent program reported that the analysis failed"));
            } else if (mergedOutputIds.length === 0 && reportedEnd.summary === null) {
              // What a run without a card found reaches the findings note only through its summary.
              specRunFailure = await recordTargetedFailure("the agent program reported that the analysis was done, but it made no card and wrote no summary of what it found");
            } else {
              specRunFailure = undefined;
            }
          } else if (spec.kind === "source-ingest") {
            // A source that was read gave cards, only specs, or an empty list of cards; any other ending was not processed.
            const hasResults =
              unreadReport === undefined &&
              (mergedOutputIds.length > 0 || (await this.jobs.readSpecIdsStartingWith(boardFolder, specIdPrefix(runId))).length > 0);
            const isReadWithoutResults = unreadReport === undefined && !hasResults && outputList === "empty";
            if (hasResults || isReadWithoutResults) {
              await this.store.recordTargetedSourceIngestOutcome(boardFolder, runId, {
                sourceName: spec.sourceName,
                outputCardIds: mergedOutputIds,
              });
              if (entry.stopGeneration === this.readStopGeneration(boardId)) {
                const pending = this.pendingSourceSyntheses.get(boardId);
                if (pending !== undefined) pending.readCount++;
              }
            }
            if (hasResults) {
              if (entry.stopGeneration === this.readStopGeneration(boardId)) {
                const pending = this.pendingSourceSyntheses.get(boardId);
                if (pending !== undefined) pending.succeededCount++;
              }
            } else {
              const sentence =
                unreadReport !== undefined
                  ? makeSentence(`"${spec.sourceName}" could not be read`, unreadReport.reason)
                  : isReadWithoutResults
                    ? makeSentence(`"${spec.sourceName}" was read`, "it gave no result for a card")
                    : makeSentence(`"${spec.sourceName}" could not be processed`, "No cards were created.");
              this.runs.get(boardId)?.concurrentTargetedFailures.push(sentence);
              await this.store.appendEndOfRunMessage(boardFolder, sentence);
              if (entry.stopGeneration === this.readStopGeneration(boardId)) {
                this.pendingSourceSyntheses.get(boardId)?.errorSentences.push(sentence);
              }
            }
          }
        } else if (entry.isStopRequested && !this.isClosing) {
          if (spec.kind === "remake-card") {
            // A stopped remake was explicitly cancelled by the user; do not let a later general board run re-run it.
            await this.store.recordTargetedRemakeOutcome(boardFolder, spec.targetCardId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: [],
            });
          } else if (spec.kind === "web-search") {
            // A stopped web search was explicitly cancelled by the user; do not let a later general board run re-run it.
            await this.store.recordTargetedWebSearchOutcome(boardFolder, runId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: [],
            });
          } else if (spec.kind === "prompt") {
            await this.store.recordTargetedPromptOutcome(boardFolder, runId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: [],
            });
          }
        } else if (failure !== undefined && !this.isClosing && !entry.isStopRequested && !this.deletingBoards.has(boardId)) {
          if (spec.kind === "remake-card") {
            await this.store.recordTargetedRemakeOutcome(boardFolder, spec.targetCardId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: [],
            });
            await recordTargetedFailure(failure);
          } else if (spec.kind === "web-search") {
            await this.store.recordTargetedWebSearchOutcome(boardFolder, runId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: [],
            });
            await recordTargetedFailure(failure);
          } else if (spec.kind === "prompt") {
            await this.store.recordTargetedPromptOutcome(boardFolder, runId, {
              lineNumber: spec.logLineNumber,
              outputCardIds: [],
            });
            await recordTargetedFailure(failure);
          } else if (spec.kind === "source-ingest") {
            const sentence = await recordTargetedFailure(failure);
            const pending = entry.stopGeneration === this.readStopGeneration(boardId) ? this.pendingSourceSyntheses.get(boardId) : undefined;
            if (pending !== undefined) {
              pending.errorSentences.push(sentence);
              pending.isUserNamespaceRefused ||= isUserNamespaceRefused;
            }
          } else if (spec.kind === "interest-profile" || spec.kind === "findings-rebuild" || spec.kind === "spec" || spec.kind === "redo-cards") {
            await recordTargetedFailure(failure);
          }
        }
      })
      .catch(async (error: unknown) => {
        console.error(`Recording the end of targeted run "${runId}" on board "${boardId}" failed:`, error);
        if (spec.kind !== "spec" || entry.isStopRequested || this.isClosing || this.deletingBoards.has(boardId)) return;
        specRunFailure = await recordTargetedFailure(makeSentence(SPEC_RUN_END_UNCHECKED, error instanceof Error ? error.message : String(error))).catch(() => specRunFailure);
      })
      .finally(async () => {
        // A board run that goes on may yet withdraw a question card to make room for its own; it takes them off as it ends.
        if (!this.isRunning(boardId) && !this.deletingBoards.has(boardId)) await this.takeOffRefusedQuestionCards(boardId, boardFolder);
        if (spec.kind === "spec") await this.endSpecRun(boardId, boardFolder, entry, spec, specRunFailure, specRunCardIds, specRunReason, cardIdsBefore);
        await removeConfinedTree(boardFolder, [WORK_FOLDER, "targeted-runs", runId], this.store.appDataFolder).catch(() => {});
        // Started before this run leaves the list, so that the board never shows a moment with neither of them.
        this.endingRuns.add(entry);
        // A stopped interest profile update starts no other one: the user, or a board run that learns its lines, stopped it.
        if (spec.kind !== "interest-profile" || !entry.isStopRequested) await this.updateInterestProfileWhenDue(boardId, boardFolder);
        const active = this.targetedRuns.get(boardId);
        active?.delete(runId);
        this.endingRuns.delete(entry);
        if (active !== undefined && active.size === 0) {
          this.targetedRuns.delete(boardId);
          this.claimedTargetedCardIds.delete(boardId);
        }
        if (spec.kind === "source-ingest" && !this.isClosing) {
          const sameGeneration = entry.stopGeneration === this.readStopGeneration(boardId);
          this.drainSourceIngestQueueAndMaybeSynthesize(boardId, sameGeneration);
        }
        emitBoardChanged();
      });

    const settledPrepared = prepared.then(
      () => {
        if (options.emitOnStart) emitBoardChanged();
      },
      async (error: unknown) => {
        await entry.ended;
        throw error;
      },
    );
    return { report: { ...report }, prepared: settledPrepared };
  }

  /**
   * After a run that redoes the cards made with an earlier answer ended well: puts each card it remade in the place of
   * its card, as a remake does, and leaves the others as they were before the run. A card counts as remade when the
   * run's list names it; a remade card that the list does not name is not put in place. A listed card comes after the
   * listed cards it rests on, and is put in place only when each of them was put in place or left with a reason the app
   * accepts: a sentence it keeps, and a list that names no card the run was not given. The remade card keeps the card's
   * earlier answers to the other questions. Records what it did, with the run's sentence on why the cards it left do
   * not depend on the changed answer, for the user to read; says so instead when the run wrote no valid list of the
   * cards it remade, and lists the cards again. Lists again the cards not put in place, saying why, and the cards left
   * without a reason the app accepts.
   */
  private async settleRedo(
    boardFolder: string,
    runId: string,
    spec: Extract<TargetedRunSpec, { kind: "redo-cards" }>,
    originals: readonly RemakeOriginal[],
    sourceVersionsAtStart: SourceVersionsAtRunStart,
    runLogFile: string | undefined,
    recordTargetedFailure: (failure: string) => Promise<string>,
  ): Promise<void> {
    const manifest = await readTargetedOutputManifest(boardFolder, `${TARGETED_RUNS_WORK_FOLDER}/${runId}/${TARGETED_RUN_OUTPUT_FILE}`);
    const remadeFolder = [...TARGETED_RUNS_WORK_FOLDER.split("/"), runId, REMADE_CARD_FOLDER];
    const titleOf = (cardId: string) => spec.targetCards.find((card) => card.id === cardId)?.title ?? cardId;
    const sentenceText = await readConfinedTextFile(boardFolder, [...TARGETED_RUNS_WORK_FOLDER.split("/"), runId, TARGETED_RUN_REDO_SENTENCE_FILE], MAX_TARGETED_MANIFEST_BYTES);
    const hasUnknownCardIds = manifest !== undefined && (manifest.hasUnknownCardIds || manifest.cardIds.some((cardId) => !spec.targetCards.some((card) => card.id === cardId)));
    const isLeftAccepted = !hasUnknownCardIds && isRedoSentenceKept(sentenceText);
    const hasRemadeFile = async (cardId: string) =>
      (await Promise.all([".html", ".json"].map((extension) => statConfinedPath(boardFolder, [...remadeFolder, cardId + extension])))).some((stat) => stat !== undefined);
    const remadeCardIds: string[] = [];
    const notPutInPlaceCardIds: string[] = [];
    const leftCardIds: string[] = [];
    const failures: string[] = [];
    // The listed cards a card rests on are listed cards that rest on fewer of them, so they come first.
    const restedOnCount = (original: RemakeOriginal) => spec.restsOn[original.cardId]?.length ?? 0;
    for (const original of [...originals].sort((a, b) => restedOnCount(a) - restedOnCount(b))) {
      if (manifest?.cardIds.includes(original.cardId) !== true) {
        await this.store.restoreRemakeOriginal(boardFolder, original);
        if (manifest === undefined || !(await hasRemadeFile(original.cardId))) {
          leftCardIds.push(original.cardId);
          continue;
        }
        notPutInPlaceCardIds.push(original.cardId);
        failures.push(`the remade card "${titleOf(original.cardId)}" was not put in place, because the run did not name it in its list of the cards it remade, so the card stays as it was and Asked questions lists it again`);
        continue;
      }
      const failedRestedOn = spec.restsOn[original.cardId]?.find((cardId) => notPutInPlaceCardIds.includes(cardId));
      const unacceptedRestedOn = isLeftAccepted ? undefined : spec.restsOn[original.cardId]?.find((cardId) => leftCardIds.includes(cardId));
      if (failedRestedOn !== undefined || unacceptedRestedOn !== undefined) {
        await this.store.restoreRemakeOriginal(boardFolder, original);
        notPutInPlaceCardIds.push(original.cardId);
        failures.push(
          failedRestedOn !== undefined
            ? `the remade card "${titleOf(original.cardId)}" was not put in place, because it rests on "${titleOf(failedRestedOn)}", whose remade card was not put in place, so the card stays as it was and Asked questions lists it again`
            : `the remade card "${titleOf(original.cardId)}" was not put in place, because it rests on "${titleOf(unacceptedRestedOn!)}", which the run left as it was without a reason the app accepts, so the card stays as it was and Asked questions lists it again`,
        );
        continue;
      }
      const settlement = await this.store.settleRemake(boardFolder, original, [original.cardId], remadeFolder, sourceVersionsAtStart, spec.answerLineNumber);
      if (settlement.shownCardIds.length > 0) remadeCardIds.push(original.cardId);
      else {
        notPutInPlaceCardIds.push(original.cardId);
        failures.push(`the remade card "${titleOf(original.cardId)}" did not pass the check, so the card stays as it was and Asked questions lists it again`);
      }
    }
    if (manifest === undefined) {
      await this.store.endEarlierAnswerRedo(boardFolder, spec.answerLineNumber, false);
      await recordTargetedFailure(describeOutputWithoutResult("invalid"));
      return;
    }
    await this.store.markCardsRestingOnRemade(boardFolder, remadeCardIds);
    const result = { question: spec.question, listedCount: spec.targetCards.length, remadeCardIds, leftCount: leftCardIds.length };
    const isLeftListedAgain = await this.store.recordRedoResult(boardFolder, result, sentenceText, runLogFile, hasUnknownCardIds);
    await this.store.endEarlierAnswerRedo(boardFolder, spec.answerLineNumber, true, [...notPutInPlaceCardIds, ...(isLeftListedAgain ? leftCardIds : [])]);
    for (const failure of failures) await recordTargetedFailure(failure);
  }


  /**
   * Stops the scripts that the run of a spec started with the board's background command and that still run, gives back
   * the Python environment, and records how the run ended, unless its board is being deleted. A run that ended by itself
   * has a synthesis board run follow, so that what it found reaches the findings note and the interest profile: its cards,
   * or its summary when it made none. When its private record could not be saved, the next board run takes it in instead.
   */
  private async endSpecRun(
    boardId: string,
    boardFolder: string,
    entry: ActiveTargetedRun,
    spec: Extract<TargetedRunSpec, { kind: "spec" }>,
    failure: string | undefined,
    cardIds: string[],
    reason: string | undefined,
    cardIdsBefore: ReadonlySet<string>,
  ): Promise<void> {
    clearTimeout(entry.overtimeTimer);
    await this.python.stopBackgroundRun(boardFolder, entry.report.id).catch((error: unknown) =>
      console.error(`Stopping the scripts left by the run of spec "${spec.specId}" on board "${boardId}" failed:`, error),
    );
    await entry.releaseEnvLease?.();
    if (this.deletingBoards.has(boardId)) return;
    const outcome = entry.isStopRequested || this.isClosing ? "stopped" : failure !== undefined ? "failed" : "done";
    // The cards of a run that did not succeed stay off the board; Jobs counts the cards it made.
    const cardIdPrefix = specRunCardIdPrefix(entry.report.id);
    const otherCardIds = outcome === "done" ? [] : await this.findNewCardsOfNoOtherRun(boardId, boardFolder, entry.report.id, cardIdsBefore);
    if (outcome !== "done") await this.store.withholdAnalysisCards(boardFolder, cardIdPrefix, otherCardIds);
    const madeCardIds =
      outcome === "done" ? cardIds : [...[...(await listCardFileIds(boardFolder))].filter((cardId) => cardId.startsWith(cardIdPrefix)), ...otherCardIds].sort();
    const isRecorded = await spec
      .recordEnd({
        runId: entry.report.id,
        startedAt: entry.startedAt,
        outcome,
        agentProgram: entry.report.agentProgramChoice?.agentProgram ?? null,
        model: entry.report.agentProgramChoice?.model ?? null,
        cardIds: madeCardIds,
        ...(outcome === "failed" && reason !== undefined ? { reason } : {}),
      })
      .then(
        () => true,
        async (error: unknown) => {
          console.error(`Recording the end of the run of spec "${spec.specId}" on board "${boardId}" failed:`, error);
          // Jobs keeps the record and saves it at its next read, before the next board run reads the analyses index.
          const reason = `${error instanceof Error ? error.message : String(error)} The next board run takes in what it found.`;
          await this.store.appendEndOfRunMessage(boardFolder, makeSentence(`The record of the run of "${spec.label}" could not be saved`, reason)).catch(console.error);
          return false;
        },
      );
    if (outcome !== "done") return;
    // A run with no card can still have found something, such as a dead end, which its summary says: its record keeps it
    // for the next board run (see `JobStore.readUnrecordedSummaries`).
    if (!isRecorded) return;
    // Its cards stay New through the synthesis run, which a Stop all during the recording cancels.
    const isStoppedSince = entry.isStopRequested || entry.stopGeneration !== this.readStopGeneration(boardId) || this.isClosing;
    if (!isStoppedSince) this.requestSynthesisRun(boardId, { boardFolder, succeededCount: 0, readCount: 0, errorSentences: [], preserveCardsBeforeRun: true });
  }

  /**
   * The cards new since `cardIdsBefore`, when the run `runId` of an analysis plan started, under ids without a run's
   * prefix, that no other run reported, in the card order, among the candidates or claimed. While another run goes,
   * which may be making them, none.
   */
  private async findNewCardsOfNoOtherRun(boardId: string, boardFolder: string, runId: string, cardIdsBefore: ReadonlySet<string>): Promise<string[]> {
    if (this.isRunning(boardId) || [...(this.targetedRuns.get(boardId)?.keys() ?? [])].some((otherRunId) => otherRunId !== runId)) return [];
    const reported = await this.store.readReportedCardIds(boardFolder);
    const claims = this.claimedTargetedCardIds.get(boardId);
    return [...(await listCardFileIds(boardFolder))].filter(
      (cardId) => !cardIdsBefore.has(cardId) && !/^[rs]-[0-9a-f]{6}-/.test(cardId) && !reported.has(cardId) && (claims?.get(cardId) ?? runId) === runId,
    );
  }

  /** Updates the card order for cards made outside a board run; a board run going on the board replays the update when it ends. */
  private async updateCardOrderBesideBoardRun(boardId: string, boardFolder: string, orderUpdate: TargetedCardOrderUpdate): Promise<void> {
    const activeGeneralRun = this.runs.get(boardId);
    const deferBoardMirror = activeGeneralRun !== undefined && !activeGeneralRun.hasFinalizedCardOrder;
    if (deferBoardMirror) {
      activeGeneralRun.concurrentTargetedUpdates.push(orderUpdate);
    }
    await this.store.updateCardOrderForTargetedRun(boardFolder, orderUpdate, {
      skipBoardMirror: deferBoardMirror,
    });
  }

  /**
   * Keeps the questions the start-up questions run wrote, and makes them into question cards at once when the start-up is
   * over. With no question, the first analysis run starts at once once the source ingests have ended. The questions the
   * app refused as too long are written again by a second try, while the start-up is not over, else left out.
   */
  private async receiveStartUpQuestions(
    boardId: string,
    { questions, tooLong }: { questions: StartUpQuestion[]; tooLong: TooLongStartUpQuestion[] },
    choice: AgentProgramChoice | null,
  ): Promise<void> {
    const state = this.startUpQuestions.get(boardId);
    if (state === undefined) return;
    state.questions = choice === null ? [] : questions;
    state.askedAt = Date.now();
    state.choice = choice ?? undefined;
    state.answersDueAt = Date.now() + this.firstAnalysisWaitMs;
    if (choice !== null && tooLong.length > 0) {
      if (state.isStartUpOver || state.isFirstAnalysisStarted || this.isClosing || this.deletingBoards.has(boardId)) state.leftOutCount += tooLong.length;
      else {
        // Set before the first analysis run can start, which waits for it.
        const launched = this.launchTargetedRun(
          boardId,
          state.boardFolder,
          { kind: "start-up-questions", label: "Shortening questions about your sources", tooLongQuestions: tooLong },
          { stopGeneration: this.readStopGeneration(boardId), emitOnStart: true },
        );
        state.secondTry = { runId: launched.report.id, tooLong };
        void launched.prepared.catch(() => {});
      }
    }
    if (state.questions.length > 0 && state.choice !== undefined) {
      // Saved as soon as they appear, so that an app that closes before the wait for answers keeps them (see `resumeStartUpWait`).
      await this.saveStartUpQuestions(state);
      // They may have been made into question cards while the record was written.
      if (this.startUpQuestions.get(boardId) !== state) {
        await this.store.writeStartUpWait(state.boardFolder, null);
        return;
      }
    }
    if (state.isStartUpOver) await this.makeStartUpQuestionsIntoCards(boardId, state);
    else await this.startFirstAnalysisWhenDue(boardId);
  }

  /**
   * Saves the start-up questions `state` shows before the window waits for answers, with how many are left out,
   * counting those of a second try that is going, so that an app that closes before the wait keeps them.
   */
  private async saveStartUpQuestions(state: StartUpQuestions): Promise<void> {
    const leftOutQuestionCount = state.leftOutCount + (state.secondTry?.tooLong.length ?? 0);
    await this.store.writeStartUpWait(state.boardFolder, {
      questions: state.questions!,
      choice: state.choice!,
      askedAt: state.askedAt,
      ...(leftOutQuestionCount === 0 ? {} : { leftOutQuestionCount }),
    });
  }

  /**
   * Adds the questions that the second try of the start-up questions run `runId` wrote again within the limits after
   * the others, and counts the rest as left out; does nothing once the first analysis run has started, which left out
   * all of them. The wait for answers goes on as it was.
   */
  private async receiveStartUpQuestionsAgain(boardId: string, runId: string, questions: StartUpQuestion[], choice: AgentProgramChoice | null): Promise<void> {
    const state = this.startUpQuestions.get(boardId);
    if (state?.secondTry?.runId !== runId || state.questions === undefined || this.isClosing) return;
    const { tooLong } = state.secondTry;
    const writtenAgain = choice === null ? [] : questions.slice(0, tooLong.length);
    state.secondTry = undefined;
    state.questions = [...state.questions, ...writtenAgain];
    state.leftOutCount += tooLong.length - writtenAgain.length;
    state.isWaitRecordOutdated = state.wait !== undefined;
    this.events.emit(BOARD_CHANGED, boardId);
    // Before the wait for answers, the saved questions gain those written again.
    if (state.wait === undefined && state.questions.length > 0 && state.choice !== undefined) {
      await this.saveStartUpQuestions(state);
      if (this.startUpQuestions.get(boardId) !== state) {
        await this.store.writeStartUpWait(state.boardFolder, null);
        return;
      }
    }
    await this.startFirstAnalysisWhenDue(boardId);
  }

  /** Stops the second try of the start-up questions run, if one is going, and counts its questions as left out. */
  private endSecondTry(boardId: string, state: StartUpQuestions): void {
    if (state.secondTry === undefined) return;
    state.leftOutCount += state.secondTry.tooLong.length;
    const entry = this.targetedRuns.get(boardId)?.get(state.secondTry.runId);
    state.secondTry = undefined;
    if (entry !== undefined) void stopActiveTargetedRun(entry).catch((error: unknown) => console.error(`Stopping the second try of the start-up questions on board "${boardId}" failed:`, error));
  }

  /**
   * Once the source ingests and the start-up questions run have ended: starts the first analysis run when every
   * start-up question is answered or the wait for answers is over, else when it is over.
   */
  private async startFirstAnalysisWhenDue(boardId: string): Promise<void> {
    const state = this.startUpQuestions.get(boardId);
    if (state?.firstAnalysis === undefined || state.questions === undefined || state.answersDueAt === undefined) return;
    // Started before anything is awaited, so that the board never shows a moment with no run between the source ingests and it.
    if (state.questions.length === 0 && state.secondTry === undefined) {
      this.startFirstAnalysis(boardId);
      return;
    }
    const answers = await this.store.readStartUpAnswers(state.boardFolder);
    // The wait may have ended, or Stop all been pressed, while the answers were read.
    if (state.firstAnalysis === undefined) return;
    const waitLeftMs = state.answersDueAt - Date.now();
    if (waitLeftMs <= 0 || (state.secondTry === undefined && state.questions.every((_, index) => answers.has(nameStartUpQuestionCard(index))))) {
      this.startFirstAnalysis(boardId);
      return;
    }
    // With no question to keep, while the second try is going, there is nothing to record.
    if ((state.wait === undefined || state.isWaitRecordOutdated) && state.questions.length > 0) {
      state.isWaitRecordOutdated = false;
      const { questions, choice, firstAnalysis, askedAt } = state;
      const leftOutQuestionCount = state.leftOutCount + (state.secondTry?.tooLong.length ?? 0);
      await this.store.writeStartUpWait(state.boardFolder, {
        questions,
        choice: choice!,
        errorSentences: firstAnalysis.errorSentences,
        preserveCardsBeforeRun: firstAnalysis.preserveCardsBeforeRun,
        askedAt,
        // After a restart, the questions of a second try that is going are left out.
        ...(leftOutQuestionCount === 0 ? {} : { leftOutQuestionCount }),
      });
      // The questions may have been made into question cards while the record was written.
      if (this.startUpQuestions.get(boardId) !== state || state.isStartUpOver) {
        await this.store.writeStartUpWait(state.boardFolder, null);
        return;
      }
      if (state.firstAnalysis === undefined) return;
    }
    clearTimeout(state.wait?.timer);
    const timer = setTimeout(() => this.startFirstAnalysis(boardId), waitLeftMs);
    timer.unref();
    state.wait = { startsAt: new Date(state.answersDueAt).toISOString(), timer };
    this.events.emit(BOARD_CHANGED, boardId);
  }

  /** Starts the first analysis run of a new board, which ends its wait for answers. */
  private startFirstAnalysis(boardId: string): void {
    const state = this.startUpQuestions.get(boardId);
    const firstAnalysis = state?.firstAnalysis;
    if (state === undefined || firstAnalysis === undefined || this.isClosing || this.deletingBoards.has(boardId)) return;
    clearTimeout(state.wait?.timer);
    state.wait = undefined;
    state.firstAnalysis = undefined;
    state.isFirstAnalysisStarted = true;
    this.endSecondTry(boardId, state);
    this.requestSynthesisRun(boardId, firstAnalysis, true);
    this.events.emit(BOARD_CHANGED, boardId);
  }

  /**
   * The start-up questions that the first analysis run is given, each with the user's latest answer in the first
   * `interactionLogLines` lines of the log, the lines the run takes; records that count with the run, so that the window
   * can tell an answer the run was given from a later one.
   */
  private async readFirstAnalysisStartUpQuestions(boardId: string, boardFolder: string, interactionLogLines: number): Promise<AnsweredStartUpQuestion[]> {
    const questions = this.readStartUpQuestions(boardId);
    if (questions.length === 0) return [];
    await this.store.writeFirstAnalysisRun(boardFolder, { startUpAnswersLines: interactionLogLines });
    const answers = await this.store.readStartUpAnswers(boardFolder, interactionLogLines);
    return questions.map((question, index) => {
      const cardId = nameStartUpQuestionCard(index);
      const answer = answers.get(cardId);
      return { ...question, cardId, answer: answer !== undefined && "answer" in answer ? answer.answer : undefined, isDeclined: answer !== undefined && "isDeclined" in answer };
    });
  }

  /**
   * Called when the first analysis run has ended or will not start: ends any wait for answers, and the start-up
   * questions become question cards once they are written.
   */
  private async endStartUp(boardId: string): Promise<void> {
    const state = this.startUpQuestions.get(boardId);
    if (state === undefined) return;
    state.isStartUpOver = true;
    clearTimeout(state.wait?.timer);
    state.wait = undefined;
    state.firstAnalysis = undefined;
    this.endSecondTry(boardId, state);
    if (state.questions !== undefined) await this.makeStartUpQuestionsIntoCards(boardId, state);
  }

  /**
   * Writes the start-up questions as question cards, the answered ones straight into the list of removed cards, and
   * puts the unanswered ones first in the card order. The questions are shown until their cards are written.
   */
  private async makeStartUpQuestionsIntoCards(boardId: string, state: StartUpQuestions): Promise<void> {
    if (state.isBeingMadeIntoCards) return;
    state.isBeingMadeIntoCards = true;
    try {
      if (this.isClosing || this.deletingBoards.has(boardId) || state.questions!.length === 0) return;
      const shownCardIds = await this.store.writeStartUpQuestionCards(state.boardFolder, state.questions!, state.choice!);
      await this.store.writeStartUpWait(state.boardFolder, null);
      if (shownCardIds.length > 0) {
        await this.updateCardOrderBesideBoardRun(boardId, state.boardFolder, { outputCardIds: shownCardIds, targetRemoved: false });
      }
    } finally {
      this.startUpQuestions.delete(boardId);
      this.events.emit(BOARD_CHANGED, boardId);
    }
  }

  /** Returns an id for a new targeted run on the board whose first 6 hex digits no other targeted run on it shares. */
  allocateTargetedRunId(boardId: string): string {
    const usedPrefixes = new Set<string>();
    for (const id of this.targetedRuns.get(boardId)?.keys() ?? []) {
      usedPrefixes.add(id.replace(/^tr-/, "").slice(0, 6));
    }
    for (const item of this.queuedSourceIngests.get(boardId) ?? []) {
      usedPrefixes.add(item.id.replace(/^tr-/, "").slice(0, 6));
    }
    for (let attempt = 0; attempt < 32; attempt++) {
      const candidate = `tr-${randomBytes(6).toString("hex")}`;
      if (!usedPrefixes.has(candidate.replace(/^tr-/, "").slice(0, 6))) return candidate;
    }
    return `tr-${randomBytes(6).toString("hex")}`;
  }

  private activeSourceIngestCount(boardId: string): number {
    const currentStopGen = this.readStopGeneration(boardId);
    let count = 0;
    for (const entry of this.targetedRuns.get(boardId)?.values() ?? []) {
      if (
        entry.spec.kind === "source-ingest" &&
        entry.stopGeneration === currentStopGen &&
        !entry.isStopRequested
      ) {
        count++;
      }
    }
    return count;
  }

  private drainSourceIngestQueueAndMaybeSynthesize(boardId: string, allowSynthesis = true): void {
    const queue = this.queuedSourceIngests.get(boardId);
    if (queue !== undefined) {
      while (this.activeSourceIngestCount(boardId) < this.maxConcurrentSourceIngests && queue.length > 0) {
        const next = queue.shift()!;
        if (next.stopGeneration !== this.readStopGeneration(boardId) || this.isClosing || this.deletingBoards.has(boardId)) continue;
        const launched = this.launchTargetedRun(boardId, next.boardFolder, next.spec, {
          preallocatedRunId: next.id,
          stopGeneration: next.stopGeneration,
          emitOnStart: false,
        });
        void launched.prepared.catch(() => {});
      }
      if (queue.length === 0) this.queuedSourceIngests.delete(boardId);
    }
    if (!allowSynthesis) return;
    if (this.activeSourceIngestCount(boardId) > 0 || (this.queuedSourceIngests.get(boardId)?.length ?? 0) > 0) {
      return;
    }
    const pending = this.pendingSourceSyntheses.get(boardId);
    if (pending === undefined) return;
    this.pendingSourceSyntheses.delete(boardId);
    if (this.isClosing || this.deletingBoards.has(boardId)) return;
    const startUp = this.startUpQuestions.get(boardId);
    if (startUp === undefined || startUp.isStartUpOver) {
      if (pending.succeededCount > 0) this.requestSynthesisRun(boardId, pending);
      return;
    }
    // A new board: its first analysis run waits for the start-up questions too, and none starts when no source was read.
    if (pending.readCount <= 0) {
      if (pending.errorSentences.length > 0) {
        const nextStep = pending.isUserNamespaceRefused ? 'Follow the section "Ubuntu 24.04" of README.md' : "Fix the cause above";
        void this.store
          .appendEndOfRunMessage(pending.boardFolder, `No source could be read, so the first analysis of the board did not start. ${nextStep}, then click "Update board".`)
          .catch((error: unknown) => console.error(`Saving the end-of-run message of board "${boardId}" failed:`, error));
      }
      void this.endStartUp(boardId).catch((error: unknown) =>
        console.error(`Making the start-up questions of board "${boardId}" into question cards failed:`, error),
      );
      return;
    }
    startUp.firstAnalysis = pending;
    void this.startFirstAnalysisWhenDue(boardId).catch((error: unknown) =>
      console.error(`Starting the first analysis run on board "${boardId}" failed:`, error),
    );
  }

  private requestSynthesisRun(
    boardId: string,
    { boardFolder, errorSentences, preserveCardsBeforeRun }: PendingSourceSynthesis,
    isFirstAnalysis = false,
  ): void {
    const running = this.runs.get(boardId);
    if (running !== undefined) {
      if (!running.report.isNextRunWaiting) {
        running.report.isNextRunWaiting = true;
        running.nextRunSynthesisOnly = true;
      }
      running.isNextRunFirstAnalysis ||= isFirstAnalysis;
      running.nextRunUnreadSentences.push(...errorSentences);
      return;
    }
    const earlierUnread = errorSentences.length > 0 ? [...new Set(errorSentences)] : undefined;
    void this.startBoardRun(boardId, boardFolder, earlierUnread, {
      preserveCardsBeforeRun,
      synthesisOnly: true,
      isFirstAnalysis,
    }).catch((error: unknown) => {
      console.error(`Starting a synthesis run on board "${boardId}" failed:`, error);
    });
  }

  /**
   * Called as a run ends: starts an interest profile update when a finished user request left lines of the log that
   * the interest profile has not learned from, no save of the interest profile is in progress, no board run is waiting,
   * and no board run, user request or interest profile update is going other than runs that are ending. The update
   * records the lines it learned from in the record of the last finished run, so a board on which no run has finished
   * leaves them to its next board run.
   */
  private async updateInterestProfileWhenDue(boardId: string, boardFolder: string): Promise<void> {
    const canStart = () => {
      const boardRun = this.runs.get(boardId);
      return (
        this.interestProfileDueLines.has(boardId) &&
        !this.isClosing &&
        !this.deletingBoards.has(boardId) &&
        !this.memorySaves["interest-profile"].has(boardId) &&
        (boardRun === undefined || (this.endingRuns.has(boardRun) && !boardRun.report.isNextRunWaiting)) &&
        ![...(this.targetedRuns.get(boardId)?.values() ?? [])].some(
          (entry) => !this.endingRuns.has(entry) && (readUserRequestLine(entry.spec) !== undefined || entry.spec.kind === "interest-profile"),
        )
      );
    };
    if (!canStart()) return;
    const stopGeneration = this.readStopGeneration(boardId);
    let lastFinishedRun: BoardAtRunStart | undefined;
    let interactionLogLines: number;
    try {
      [lastFinishedRun, { interactionLogLines }] = await Promise.all([
        readLastFinishedRun(boardFolder, this.store.appDataFolder),
        readBoardAtRunStart(boardFolder, this.store.appDataFolder),
      ]);
    } catch (error) {
      console.error(`Reading what the interest profile of board "${boardId}" has learned from failed:`, error);
      return;
    }
    // Checked again: a run may have started, or the user stopped everything, while the files were read.
    if (!canStart() || this.readStopGeneration(boardId) !== stopGeneration) return;
    const dueLine = this.interestProfileDueLines.get(boardId)!;
    this.interestProfileDueLines.delete(boardId);
    const learnedLines = countInterestProfileLines(lastFinishedRun, interactionLogLines);
    if (lastFinishedRun === undefined || dueLine <= learnedLines) return;
    const launched = this.launchTargetedRun(
      boardId,
      boardFolder,
      { kind: "interest-profile", label: "Updating the interest profile", learnedLines, interactionLogLines },
      { stopGeneration, emitOnStart: true },
    );
    void launched.prepared.catch(() => {});
  }

  /** Takes off the board the question cards that a run withdrew in its log `runLogFile`; a failure is logged and leaves them. */
  private async withdrawQuestionCards(boardId: string, boardFolder: string, runLogFile: string): Promise<void> {
    await this.store
      .withdrawQuestionCards(boardFolder, runLogFile)
      .catch((error: unknown) => console.error(`Withdrawing the question cards that the run on board "${boardId}" settled failed:`, error));
  }

  /** Takes off the board the question cards that the board refuses (see `BoardStore.takeOffRefusedQuestionCards`); a failure is logged and leaves them. */
  private async takeOffRefusedQuestionCards(boardId: string, boardFolder: string): Promise<void> {
    await this.store
      .takeOffRefusedQuestionCards(boardFolder)
      .catch((error: unknown) => console.error(`Taking off the refused question cards on board "${boardId}" failed:`, error));
  }

  /**
   * Has the interest profile learn a statement the user made outside any run, such as an answer to a question card, at
   * line `lineNumber` of the log: an interest profile update starts once no run is going on the board, or, on a board on
   * which no run has finished, the next board run learns it. When Stop all was pressed on the board since the statement
   * came, at the stop generation `expectedStopGeneration`, no update starts for it and the next board run learns it.
   */
  async learnStatement(boardId: string, boardFolder: string, lineNumber: number, expectedStopGeneration?: number): Promise<void> {
    if (expectedStopGeneration !== undefined && this.readStopGeneration(boardId) !== expectedStopGeneration) return;
    this.interestProfileDueLines.set(boardId, Math.max(this.interestProfileDueLines.get(boardId) ?? 0, lineNumber));
    await this.updateInterestProfileWhenDue(boardId, boardFolder);
  }

  /**
   * Starts a run that only rebuilds the findings note from the cards. Refused while a board run is going, which
   * rewrites the findings note itself, and while a rebuild is going, and when Stop all was pressed on the board since the
   * request came, at the stop generation `expectedStopGeneration`.
   */
  async startFindingsRebuild(boardId: string, boardFolder: string, expectedStopGeneration?: number): Promise<TargetedRunReport> {
    if (this.isRunning(boardId)) throw new RunAlreadyGoing(`The ${MEMORY_FILE_NAMES.findings} can be rebuilt when the run has ended.`);
    if (this.hasAnyActiveTargetedRunOfKind(boardId, "findings-rebuild")) {
      throw new TargetedRunAlreadyGoing(`The ${MEMORY_FILE_NAMES.findings} is already being rebuilt on board "${boardId}".`);
    }
    return this.startTargetedRun(boardId, boardFolder, { kind: "findings-rebuild", label: "Rebuilding the findings note from the cards" }, { expectedStopGeneration });
  }

  /** Stops the rebuild of the findings note going on the board, if any, and waits until it has ended; returns whether one was going. */
  private async stopFindingsRebuild(boardId: string): Promise<boolean> {
    const rebuilds = [...(this.targetedRuns.get(boardId)?.values() ?? [])].filter((entry) => entry.spec.kind === "findings-rebuild");
    await Promise.all(rebuilds.map(stopActiveTargetedRun));
    return rebuilds.length > 0;
  }

  /**
   * Saves the user's edit of the interest profile or the findings note, refused while a board run is going, since
   * only board runs rewrite the findings note and a board run rewrites both, and for the findings note while it is
   * being rebuilt from the cards. A save of the interest profile stops the
   * interest profile update going on the board and starts none until the edit is written; the lines that update or a
   * finished user request would have taught the interest profile are learned by the next update or board run, on
   * top of the edit. A board run that starts meanwhile waits for the save before it reads the board.
   */
  async saveMemoryFile(boardId: string, kind: MemoryFileKind, edit: MemoryFileRequest): Promise<void> {
    if (this.isRunning(boardId)) throw new RunAlreadyGoing(`The ${MEMORY_FILE_NAMES[kind]} can be saved when the run has ended.`);
    if (kind === "findings" && this.hasAnyActiveTargetedRunOfKind(boardId, "findings-rebuild")) {
      throw new RunAlreadyGoing(`The ${MEMORY_FILE_NAMES.findings} can be saved when its rebuild has ended.`);
    }
    const saves = this.memorySaves[kind];
    const earlierSave = saves.get(boardId);
    const save = (async () => {
      await earlierSave?.catch(() => {});
      if (kind === "interest-profile") {
        this.interestProfileDueLines.delete(boardId);
        await this.stopInterestProfileUpdate(boardId);
      }
      await this.store.writeMemoryFile(boardId, kind, edit);
    })();
    saves.set(boardId, save);
    try {
      await save;
    } finally {
      if (saves.get(boardId) === save) saves.delete(boardId);
    }
  }

  /**
   * Says whether a board run that ended well made something new of its own: a shown card that it made or that it chose
   * among as a waiting candidate, an earlier card whose card record it changed, such as a remade card, or a spec. The
   * cards of targeted runs (`targetedCardIds`, and those for which `isOfActiveTargetedRun` holds) and a card whose
   * width alone changed are not its results.
   */
  private async hasBoardRunMadeSomethingNew(
    boardFolder: string,
    boardRun: BoardRun,
    targetedCardIds: ReadonlySet<string>,
    isOfActiveTargetedRun: (cardId: string) => boolean,
  ): Promise<boolean> {
    for (const card of await readShownCardViews(boardFolder, this.store.appDataFolder)) {
      if (targetedCardIds.has(card.id) || isOfActiveTargetedRun(card.id)) continue;
      const versionAtStart = boardRun.shownCardVersionsAtStart!.get(card.id);
      if (versionAtStart === undefined || boardRun.waitingCandidateIds.includes(card.id)) return true;
      if (versionAtStart !== card.version && (await readCardRecordText(boardFolder, card.id)) !== boardRun.shownCardRecordsAtStart!.get(card.id)) return true;
    }
    return (await this.jobs.readSpecIdsStartingWith(boardFolder, boardRun.specIdPrefix!)).length > 0;
  }

  /**
   * Writes back the version that the app accepted last of the interest profile and of the findings note, where the
   * file in the board folder was changed without the app accepting the change; called as every run starts and ends.
   * Authorized memory writers write to run-specific private candidate files instead of the board folder, so any
   * direct edit to the board-folder copies is always unaccepted and reverted immediately.
   */
  private async restoreUnacceptedMemoryChanges(boardId: string, boardFolder: string): Promise<void> {
    if (this.deletingBoards.has(boardId)) return;
    const restored = await this.store.restoreAcceptedMemoryFiles(boardFolder, () => [...MEMORY_FILE_KINDS]);
    // A memory writer going on may have made the change, so its submission is checked for it as it ends.
    const writerSnapshots = [
      ...(this.runs.get(boardId)?.memoryAtStart ?? []),
      ...[...(this.targetedRuns.get(boardId)?.values() ?? [])].flatMap((entry) => (entry.memoryAtStart === undefined ? [] : [entry.memoryAtStart])),
    ];
    for (const kind of restored) {
      console.warn(`Board folder "${boardFolder}": the ${MEMORY_FILE_NAMES[kind]} was changed without the app accepting it; the last accepted version was written back.`);
      for (const snapshot of writerSnapshots) if (snapshot.kind === kind) snapshot.isBoardCopyRestored = true;
    }
  }

  /** Stops the interest profile update going on the board, if any, and waits until it has ended. */
  async stopInterestProfileUpdate(boardId: string): Promise<void> {
    const updates = [...(this.targetedRuns.get(boardId)?.values() ?? [])].filter((entry) => entry.spec.kind === "interest-profile");
    await Promise.all(updates.map(stopActiveTargetedRun));
  }

  /** Stops the start-up questions run going on the board, if any, and waits until it has ended. */
  private async stopStartUpQuestions(boardId: string): Promise<void> {
    const runs = [...(this.targetedRuns.get(boardId)?.values() ?? [])].filter((entry) => entry.spec.kind === "start-up-questions");
    await Promise.all(runs.map(stopActiveTargetedRun));
  }

  /** Stops the run going on the board, if any, or cancels the first analysis run that waits for answers, and waits until it has ended. */
  async stopRun(boardId: string): Promise<void> {
    const run = this.runs.get(boardId);
    const firstAnalysisCancelled = this.startUpQuestions.get(boardId)?.wait === undefined ? undefined : this.endStartUp(boardId);
    await Promise.all([run === undefined ? undefined : stopBoardRun(run), this.stopStartUpQuestions(boardId), firstAnalysisCancelled]);
  }

  /** Stops one active or queued targeted run on `boardId` by `runId` and waits until it has ended. Returns whether it was active or queued. */
  async stopTargetedRun(boardId: string, runId: string): Promise<boolean> {
    const entry = this.targetedRuns.get(boardId)?.get(runId);
    if (entry !== undefined) {
      await stopActiveTargetedRun(entry);
      return true;
    }
    const queue = this.queuedSourceIngests.get(boardId);
    if (queue !== undefined) {
      const index = queue.findIndex((item) => item.id === runId);
      if (index !== -1) {
        queue.splice(index, 1);
        if (queue.length === 0) this.queuedSourceIngests.delete(boardId);
        if (!this.isClosing) {
          this.drainSourceIngestQueueAndMaybeSynthesize(boardId);
        }
        this.events.emit(BOARD_CHANGED, boardId);
        return true;
      }
    }
    return false;
  }

  /** Stops every active targeted run on `boardId` targeting `cardId` (for example on thumbs-down) and waits until each has ended. */
  async stopTargetedRunsForCard(boardId: string, cardId: string): Promise<void> {
    const active = this.targetedRuns.get(boardId);
    if (active === undefined) return;
    const matching = [...active.values()].filter((entry) => entry.spec.targetCardId === cardId);
    await Promise.all(matching.map(stopActiveTargetedRun));
  }

  /** Stops any active or queued `source-ingest` worker for `sourceName` (NFC-normalized) on `boardId` and waits until it has ended. */
  async stopSourceIngestForSource(boardId: string, sourceName: string): Promise<void> {
    const normalizedTarget = sourceName.normalize("NFC");
    const matchesSource = (candidate: string): boolean =>
      candidate === sourceName || candidate.normalize("NFC") === normalizedTarget;

    let removedQueued = false;
    const queue = this.queuedSourceIngests.get(boardId);
    if (queue !== undefined) {
      for (let index = queue.length - 1; index >= 0; index--) {
        if (matchesSource(queue[index]!.spec.sourceName)) {
          queue.splice(index, 1);
          removedQueued = true;
        }
      }
      if (queue.length === 0) this.queuedSourceIngests.delete(boardId);
    }

    const active = this.targetedRuns.get(boardId);
    const matching: ActiveTargetedRun[] = [];
    if (active !== undefined) {
      for (const entry of active.values()) {
        if (entry.spec.kind === "source-ingest" && matchesSource(entry.spec.sourceName)) {
          matching.push(entry);
        }
      }
    }

    if (matching.length > 0) {
      await Promise.all(matching.map(stopActiveTargetedRun));
    } else if (removedQueued) {
      if (!this.isClosing) {
        this.drainSourceIngestQueueAndMaybeSynthesize(boardId);
      }
      this.events.emit(BOARD_CHANGED, boardId);
    }
  }

  /** Stops the general board run (cancelling any queued next run), every active or queued targeted run, active export jobs, and any active export synthesis on `boardId`. */
  async stopAllBoardRuns(boardId: string): Promise<void> {
    this.boardStopGenerations.set(boardId, (this.boardStopGenerations.get(boardId) ?? 0) + 1);
    const startUpOver = this.endStartUp(boardId).catch((error: unknown) =>
      console.error(`Making the start-up questions of board "${boardId}" into question cards failed:`, error),
    );
    this.pendingSourceSyntheses.delete(boardId);
    this.interestProfileDueLines.delete(boardId);
    const hadQueuedSourceIngests = this.queuedSourceIngests.delete(boardId);
    const pending: Promise<void>[] = [];
    const run = this.runs.get(boardId);
    if (run !== undefined) {
      run.report.isNextRunWaiting = false;
      pending.push(stopBoardRun(run));
    }
    const targeted = this.targetedRuns.get(boardId);
    if (targeted !== undefined) {
      for (const entry of [...targeted.values()]) {
        pending.push(stopActiveTargetedRun(entry));
      }
    }
    const exportsForBoard = this.exportJobs.get(boardId);
    if (exportsForBoard !== undefined) {
      for (const job of [...exportsForBoard.values()]) {
        job.isStopRequested = true;
        job.stopping.abort();
        pending.push(job.ended);
      }
    }
    const synthesis = this.exportSyntheses.get(boardId);
    if (synthesis !== undefined) {
      pending.push(synthesis.stop());
    }
    await Promise.all([...pending, startUpOver]);
    if (hadQueuedSourceIngests && pending.length === 0) {
      this.events.emit(BOARD_CHANGED, boardId);
    }
  }

  /** Clears per-board cached state after a board is permanently deleted (keeping `boardStopGenerations` monotonic). */
  clearDeletedBoardState(boardId: string): void {
    this.lastExports.delete(boardId);
    this.claimedTargetedCardIds.delete(boardId);
    this.reservedExportSyntheses.delete(boardId);
    this.exportSyntheses.delete(boardId);
    this.exportJobs.delete(boardId);
    this.queuedSourceIngests.delete(boardId);
    this.pendingSourceSyntheses.delete(boardId);
    this.interestProfileDueLines.delete(boardId);
    this.startUpQuestions.delete(boardId);
  }

  /** Stops every run that is going, closes all warm provider sessions, and waits until each has ended; no run starts from now on. */
  async stopRuns(): Promise<void> {
    this.isClosing = true;
    this.stoppingAll ??= (async () => {
      // First: each run stops its own scripts only after its agent program has ended, which can take longer than quitting waits.
      const backgroundRunsStopped = this.python.stopAllBackgroundRuns().catch(() => {});
      this.pendingSourceSyntheses.clear();
      this.queuedSourceIngests.clear();
      for (const run of this.runs.values()) {
        run.report.isNextRunWaiting = false;
        run.isStopRequested = true;
        run.stopping.abort();
      }
      const allTargeted: ActiveTargetedRun[] = [];
      for (const boardMap of this.targetedRuns.values()) {
        for (const entry of boardMap.values()) {
          entry.isStopRequested = true;
          entry.stopping.abort();
          allTargeted.push(entry);
        }
      }
      const allExports: ActiveExportJob[] = [];
      for (const boardMap of this.exportJobs.values()) {
        for (const job of boardMap.values()) {
          job.isStopRequested = true;
          job.stopping.abort();
          allExports.push(job);
        }
      }
      await Promise.all([
        backgroundRunsStopped,
        ...[...this.runs.values()].map(stopBoardRun),
        ...allTargeted.map(stopActiveTargetedRun),
        ...allExports.map((job) => job.ended),
        ...[...this.exportSyntheses.values()].map((synthesis) => synthesis.stop()),
      ]);
      // Close every provider pool after all runs/targeted/exports/syntheses have settled so no warm spare can survive or respawn.
      await Promise.allSettled(this.agentPrograms.map((agentProgram) => agentProgram.close?.()));
    })();
    return this.stoppingAll;
  }

  /**
   * Runs the board's active agent program inside an isolated ephemeral sandbox folder under
   * `<boardFolder>/work/export-synthesis-<randomHex>` containing copies of only the pinned cards and
   * `interest-profile.md`. Because the OS write sandbox is scoped to that ephemeral directory, the agent
   * cannot modify any live board file and live board runs/prompts/sources/analyses are never blocked.
   */
  async runExportReportSynthesis(
    boardId: string,
    boardFolder: string,
    pinnedCards: readonly ExportSynthesisCard[],
    interestProfile: string,
    sourcePaths: readonly string[],
    instruction: string,
    signal?: AbortSignal,
    reportProgress?: (message: string) => void,
  ): Promise<ExportSynthesisResult> {
    if (this.isClosing) throw new Error("The server is closing.");
    if (this.deletingBoards.has(boardId)) throw new BoardBeingDeleted(`Board "${boardId}" is being deleted.`);
    if (this.exportSyntheses.has(boardId)) {
      throw new RunAlreadyGoing("An export narrative synthesis is already running for this board.");
    }
    const stopping = new AbortController();
    let isStopped = false;
    let activeAgentRun: AgentRun | undefined;
    let activeAgentProgram: AgentProgram | undefined;
    let ephemeralFolder: string | undefined;
    let endedResolve!: () => void;
    const ended = new Promise<void>((resolve) => {
      endedResolve = resolve;
    });
    const stop = async (): Promise<void> => {
      isStopped = true;
      stopping.abort();
      await activeAgentRun?.stop().catch(() => {});
      await ended;
    };
    const onExternalAbort = () => {
      void stop();
    };
    if (signal?.aborted) return { ok: false, reason: "Export narrative synthesis was cancelled." };
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    this.exportSyntheses.set(boardId, { stop });

    try {
      const choice = await readAgentProgramChoice(boardFolder, this.store.defaultAgentProgramChoice, this.store.appDataFolder);
      const { agentProgram: name, model, effort } = choice;
      const agentProgram = this.agentPrograms.find((candidate) => candidate.name === name);
      if (agentProgram === undefined) {
        return { ok: false, reason: `The board chose "${name}", which this app does not run.` };
      }
      activeAgentProgram = agentProgram;
      let models: AgentModel[];
      try {
        models = await agentProgram.listModels();
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      const problem = findModelChoiceProblem(choice, models);
      if (problem !== undefined) return { ok: false, reason: problem };
      if (isStopped) return { ok: false, reason: "Export narrative synthesis was cancelled." };

      const uv = await this.python.ensureUv(stopping.signal).catch(() => undefined);
      if (isStopped) return { ok: false, reason: "Export narrative synthesis was cancelled." };
      await Promise.all([
        mkdir(this.packageCacheFolder, { recursive: true }),
        mkdir(this.pythonsFolder, { recursive: true }),
      ]);

      // Keep the ephemeral synthesis workspace in app-private userData outside the live agent-writable board folder.
      const synthesisParent = path.join(this.uvSetup.dataFolder, "export-synthesis");
      await mkdir(synthesisParent, { recursive: true, mode: 0o700 });
      const synthesisParentStats = await lstat(synthesisParent);
      if (synthesisParentStats.isSymbolicLink() || !synthesisParentStats.isDirectory()) {
        throw new ExportSynthesisSecurityError(`"${synthesisParent}" is not a real folder, so the export's text was not written. Remove it and export again.`);
      }
      const realSynthesisParent = await realpath(synthesisParent);
      const workspace = await createEphemeralSynthesisWorkspace(realSynthesisParent, pinnedCards, interestProfile, sourcePaths);
      ephemeralFolder = workspace.folder;
      const runLogFile = await createExportSynthesisLog(ephemeralFolder);
      if (isStopped || this.isClosing) return { ok: false, reason: "Export narrative synthesis was cancelled." };

      try {
        activeAgentRun = agentProgram.startRun(
          {
            boardFolder: ephemeralFolder,
            instruction,
            model,
            effort,
            runLogFile,
            packageCacheFolder: this.packageCacheFolder,
            pythonsFolder: this.pythonsFolder,
            uvPath: uv ?? "",
          },
          (message) => reportProgress?.(message),
        );
        // Prevent warm session managers from pre-warming a long-lived spare for this ephemeral folder.
        void agentProgram.retireBoardSpare?.(ephemeralFolder).catch(() => {});
        await activeAgentRun.done;
      } catch (error) {
        if (isStopped) return { ok: false, reason: "Export narrative synthesis was cancelled." };
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, reason: detail };
      }
      if (isStopped) return { ok: false, reason: "Export narrative synthesis was cancelled." };
      const report = await readConfinedExportReport(ephemeralFolder);
      return report.ok && workspace.sourcesProblem !== undefined ? { ...report, sourcesProblem: workspace.sourcesProblem } : report;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (ephemeralFolder !== undefined) {
        await activeAgentProgram?.closeBoardSession?.(ephemeralFolder).catch(() => {});
        await removeEphemeralSynthesisWorkspace(ephemeralFolder).catch(() => {});
      }
      this.exportSyntheses.delete(boardId);
      endedResolve();
    }
  }

  /**
   * Retires any idle hot spares held for `boardFolder` and suppresses pending post-run pre-warms for any
   * currently active run on that board WITHOUT interrupting the active run (used on choice change or leaving a board).
   */
  async retireBoardSpares(boardFolder: string): Promise<void> {
    await Promise.allSettled(
      this.agentPrograms.map((agentProgram) => agentProgram.retireBoardSpare?.(boardFolder)),
    );
  }

  /** Closes all warm provider sessions and cancels pending replacement spawns for `boardFolder` (used when deleting a board). */
  async closeBoardSessions(boardFolder: string): Promise<void> {
    await Promise.allSettled(
      this.agentPrograms.map((agentProgram) =>
        agentProgram.closeBoardSession !== undefined
          ? agentProgram.closeBoardSession(boardFolder)
          : agentProgram.retireBoardSpare?.(boardFolder),
      ),
    );
  }

  /** Closes any warm provider sessions held for `boardFolder` when no run (general or targeted) is currently active on `boardId`. */
  async closeBoardSessionsIfIdle(boardId: string, boardFolder: string): Promise<void> {
    if (this.hasAnyActiveRun(boardId)) {
      await this.retireBoardSpares(boardFolder);
      return;
    }
    await Promise.allSettled(this.agentPrograms.map((agentProgram) => agentProgram.closeBoardSession?.(boardFolder)));
  }

  /**
   * Starts the agent program, model and effort level that the board chose as the run started, after checking
   * that the agent program offers them and that the PDF tools and uv, which the run instruction names, are
   * installed, and after bringing the board's Python environment to the packages of its computed cards.
   * Every run needs uv, also on a board without data files. Starts nothing when the run was stopped in the
   * meantime.
   */
  private async startAgentRun(
    boardId: string,
    boardRun: BoardRun,
    boardFolder: string,
    choice: AgentProgramChoice,
    reportProgress: (message: string) => void,
  ): Promise<AgentRun | undefined> {
    await checkPdfToolsInstalled();
    const uv = await this.python.ensureUv(boardRun.stopping.signal, () =>
      reportProgress(`Downloading uv ${this.uvSetup.uvDownload.version}, which the board's Python environment needs`),
    );
    if (uv === undefined) return undefined;
    try {
      await this.python.ensurePython(uv, boardRun.stopping.signal, () =>
        reportProgress(`Installing Python ${PYTHON_VERSION}, which the board's Python environment needs`),
      );
    } catch (error) {
      if (boardRun.isStopRequested) return undefined;
      throw error;
    }
    const { agentProgram: name, model, effort } = choice;
    const agentProgram = this.agentPrograms.find((candidate) => candidate.name === name);
    if (agentProgram === undefined) throw new Error(`The board chose the agent program "${name}", which this app does not run.`);
    const problem = findModelChoiceProblem(choice, await agentProgram.listModels());
    if (problem !== undefined) throw new Error(problem);
    // Checked before the run log and the board's uv command are made, so that a run stopped earlier leaves
    // neither, and again after them, with no wait before the start, so that a stop while they are made starts nothing either.
    if (boardRun.isStopRequested) return undefined;
    const [runLogFile] = await Promise.all([createRunLog(boardFolder, boardRun.report.startedAt), this.prepareUv(boardId, boardRun, boardFolder, uv, reportProgress)]);
    boardRun.specIdPrefix = specIdPrefix(path.relative(boardFolder, runLogFile));
    boardRun.runLogFile = runLogFile;
    if (boardRun.isStopRequested) return undefined;
    // Switching agent programs on a board tears down any idle warm session held by another agent program before starting the new one.
    await Promise.allSettled(
      this.agentPrograms
        .filter((candidate) => candidate !== agentProgram)
        .map((candidate) => candidate.retireBoardSpare?.(boardFolder)),
    );
    if (boardRun.isStopRequested) return undefined;
    const activeTargeted = [...(this.targetedRuns.get(boardId)?.values() ?? [])];
    const activeTargetedCardIds = activeTargeted.flatMap((entry) => listTargetCardIds(entry.spec));
    const activeTargetedLogLines = activeTargeted
      .map((entry) => entry.spec.logLineNumber)
      .filter((line): line is number => line !== undefined);
    boardRun.skippedTargetedLogLines = activeTargetedLogLines;
    const targetedOutcomes = await readTargetedOutcomes(boardFolder, this.store.appDataFolder);
    const verifiedUserCardIds = await readUserCardIds(boardFolder, this.store.appDataFolder);
    const ingestedSources = [...new Set(Object.values(targetedOutcomes.sourceIngests).map((outcome) => outcome.sourceName))];
    const currentStopGen = this.readStopGeneration(boardId);
    const activeIngestingSources = [
      ...new Set([
        ...activeTargeted
          .filter(
            (entry): entry is ActiveTargetedRun & { spec: Extract<TargetedRunSpec, { kind: "source-ingest" }> } =>
              entry.spec.kind === "source-ingest" && entry.stopGeneration === currentStopGen && !entry.isStopRequested,
          )
          .map((entry) => entry.spec.sourceName),
        ...(this.queuedSourceIngests.get(boardId) ?? []).map((item) => item.spec.sourceName),
      ]),
    ];
    const handledInteractionLines = [
      ...targetedOutcomes.handledLines,
      ...Object.values(targetedOutcomes.remakes).map((outcome) => outcome.lineNumber),
      ...Object.values(targetedOutcomes.webSearches).map((outcome) => outcome.lineNumber),
      ...Object.values(targetedOutcomes.prompts).map((outcome) => outcome.lineNumber),
      ...activeTargetedLogLines,
    ];
    const startUpQuestions = boardRun.isFirstAnalysis ? await this.readFirstAnalysisStartUpQuestions(boardId, boardFolder, boardRun.boardAtStart!.interactionLogLines) : undefined;
    const findingsAtStart = boardRun.memoryAtStart!.find((snapshot) => snapshot.kind === "findings")!.text ?? "";
    const isFindingsNoteFull = parseMemoryFile("findings", findingsAtStart).lines.length >= MAX_FINDINGS_LINES;
    const sourceChangedCardIds = await readSourceChangedCardsOfFindings(boardFolder, findingsAtStart, this.store.appDataFolder);
    const findingsRebuild: FindingsRebuild | undefined =
      boardRun.isFindingsRebuildAsked || isFindingsNoteFull
        ? { isAskedByUser: boardRun.isFindingsRebuildAsked, cards: await readFindingsHoldingCards(boardFolder, sourceChangedCardIds, this.store.appDataFolder) }
        : undefined;
    if (boardRun.isStopRequested || this.isClosing) return undefined;
    const memoryCandidatePaths: Partial<Record<MemoryFileKind, string>> = {};
    const extraWritableFolderSet = new Set<string>();
    for (const snapshot of boardRun.memoryAtStart ?? []) {
      memoryCandidatePaths[snapshot.kind] = snapshot.candidatePath;
      extraWritableFolderSet.add(snapshot.candidateFolder);
    }
    const extraWritableFolders = [...extraWritableFolderSet];
    const instruction = createRunInstruction(
      name,
      model,
      new Date(boardRun.report.startedAt),
      boardRun.boardAtStart!,
      boardRun.lastFinishedRun,
      path.relative(boardFolder, runLogFile),
      activeTargetedCardIds,
      handledInteractionLines,
      verifiedUserCardIds,
      ingestedSources,
      activeIngestingSources,
      boardRun.synthesisOnly,
      await readRejectedReasons(boardFolder, this.store.appDataFolder),
      findingsRebuild,
      memoryCandidatePaths,
      startUpQuestions,
      boardRun.specRunsWithoutCards,
      targetedOutcomes.refusedLines,
      await readStatedLineProposalRecords(boardFolder, this.store.appDataFolder),
      boardRun.waitingCandidateIds,
      sourceChangedCardIds,
      boardRun.remadeCardMarksAtStart,
    );
    const { packageCacheFolder, pythonsFolder } = this;
    return agentProgram.startRun(
      {
        boardFolder,
        instruction,
        model,
        effort,
        runLogFile,
        packageCacheFolder,
        pythonsFolder,
        uvPath: uv,
        ...pdfToolsFolderOfRun(),
        interactionLogLines: boardRun.boardAtStart!.interactionLogLines,
        activeTargetedCardIds,
        ...(extraWritableFolders.length > 0 ? { extraWritableFolders } : {}),
        ...(Object.keys(memoryCandidatePaths).length > 0 ? { memoryCandidatePaths } : {}),
      },
      reportProgress,
    );
  }

  private async startTargetedAgentRun(
    boardFolder: string,
    entry: ActiveTargetedRun,
    choice: AgentProgramChoice,
    reportProgress: (message: string) => void,
  ): Promise<AgentRun | undefined> {
    await checkPdfToolsInstalled();
    const uv = await this.python.ensureUv(entry.stopping.signal, () =>
      reportProgress(`Downloading uv ${this.uvSetup.uvDownload.version}, which the board's Python environment needs`),
    );
    if (uv === undefined) return undefined;
    try {
      await this.python.ensurePython(uv, entry.stopping.signal, () =>
        reportProgress(`Installing Python ${PYTHON_VERSION}, which the board's Python environment needs`),
      );
    } catch (error) {
      if (entry.isStopRequested) return undefined;
      throw error;
    }
    const { agentProgram: name, model, effort } = choice;
    const agentProgram = this.agentPrograms.find((candidate) => candidate.name === name);
    if (agentProgram === undefined) throw new Error(`The board chose the agent program "${name}", which this app does not run.`);
    const problem = findModelChoiceProblem(choice, await agentProgram.listModels());
    if (problem !== undefined) throw new Error(problem);
    if (entry.isStopRequested) return undefined;
    const [runLogFile] = await Promise.all([
      createRunLog(boardFolder, entry.startedAt, `targeted-${entry.report.id}`),
      this.python.writeCommands(boardFolder, uv, entry.stopping.signal),
      ensureConfinedFolder(boardFolder, [WORK_FOLDER, "targeted-runs", entry.report.id]),
    ]);
    const runLogRelativePath = path.relative(boardFolder, runLogFile);
    entry.runLogFile = runLogFile;
    if (entry.isStopRequested) return undefined;
    try {
      // The app makes the board's Python environment before the agent program starts, so runs started together never make it at once.
      await this.python.ensureEnvironment(boardFolder, uv, entry.stopping.signal);
    } catch (error) {
      if (entry.isStopRequested) return undefined;
      throw error;
    }
    if (entry.isStopRequested) return undefined;
    await Promise.allSettled(
      this.agentPrograms
        .filter((candidate) => candidate !== agentProgram)
        .map((candidate) => candidate.retireBoardSpare?.(boardFolder)),
    );
    if (entry.isStopRequested) return undefined;
    let backgroundChannelFolder: string | undefined;
    if (entry.spec.kind === "spec") {
      // Held for the whole run, so that no other run clears the environment or changes a version its scripts use.
      entry.releaseEnvLease = await this.python.prepareForAnalysis(boardFolder, entry.stopping.signal);
      if (entry.isStopRequested) return undefined;
      backgroundChannelFolder = await this.python.registerBackgroundRun(boardFolder, entry.report.id, `${entry.spec.runFolder}/${SPEC_RUN_LOGS_FOLDER}`);
      if (entry.isStopRequested) return undefined;
    }
    const outputManifestPath = `${TARGETED_RUNS_WORK_FOLDER}/${entry.report.id}/${TARGETED_RUN_OUTPUT_FILE}`;
    const verifiedUserCardIds = await readUserCardIds(boardFolder, this.store.appDataFolder);
    if (entry.isStopRequested || this.isClosing) return undefined;
    let instruction: string;
    if (entry.spec.kind === "start-up-questions") {
      instruction = createStartUpQuestionsInstruction(`${TARGETED_RUNS_WORK_FOLDER}/${entry.report.id}/${START_UP_QUESTIONS_FILE}`, entry.spec.tooLongQuestions);
    } else if (entry.spec.kind === "interest-profile") {
      instruction = createInterestProfileUpdateInstruction(
        entry.spec.learnedLines,
        entry.spec.interactionLogLines,
        runLogRelativePath,
        (await readRejectedRewrite(boardFolder, "interest-profile", this.store.appDataFolder))?.reason,
        entry.memoryAtStart?.candidatePath,
        (await readTargetedOutcomes(boardFolder, this.store.appDataFolder)).refusedLines,
        await readStatedLineProposalRecords(boardFolder, this.store.appDataFolder),
      );
    } else if (entry.spec.kind === "findings-rebuild") {
      const sourceChangedCardIds = await readSourceChangedCardsOfFindings(boardFolder, entry.memoryAtStart?.text ?? "", this.store.appDataFolder);
      instruction = createFindingsRebuildInstruction(
        await readFindingsHoldingCards(boardFolder, sourceChangedCardIds, this.store.appDataFolder),
        sourceChangedCardIds,
        (await readRejectedRewrite(boardFolder, "findings", this.store.appDataFolder))?.reason,
        entry.memoryAtStart?.candidatePath,
      );
    } else {
      const instructionOptions: TargetedRunInstructionOptions =
        entry.spec.kind === "remake-card"
          ? {
              kind: "remake-card",
              runId: entry.report.id,
              targetCardId: entry.spec.targetCardId,
              feedback: entry.spec.feedback,
              outputManifestPath,
            }
          : entry.spec.kind === "redo-cards"
            ? {
                kind: "redo-cards",
                runId: entry.report.id,
                targetCardIds: entry.spec.targetCards.map((card) => card.id),
                question: entry.spec.question,
                answer: entry.spec.answer,
                restsOn: entry.spec.restsOn,
                outputManifestPath,
              }
          : entry.spec.kind === "prompt"
            ? {
                kind: "prompt",
                runId: entry.report.id,
                promptText: entry.spec.promptText,
                ...(entry.spec.targetCardId === undefined ? {} : { targetCardId: entry.spec.targetCardId }),
                outputManifestPath,
              }
            : entry.spec.kind === "source-ingest"
              ? {
                  kind: "source-ingest",
                  runId: entry.report.id,
                  sourceName: entry.spec.sourceName,
                  isNewBoard: entry.spec.isNewBoard,
                  cardIdPrefix: sourceIngestCardIdPrefix(entry.report.id),
                  outputManifestPath,
                }
              : entry.spec.kind === "spec"
                ? {
                    kind: "spec",
                    runId: entry.report.id,
                    specId: entry.spec.specId,
                    specFile: `${JOBS_WORK_FOLDER}/${entry.spec.specId}${SPEC_FILE_EXTENSION}`,
                    runFolder: entry.spec.runFolder,
                    estimateOutOfDate: entry.spec.estimateOutOfDate,
                    cardIdPrefix: specRunCardIdPrefix(entry.report.id),
                    outputManifestPath,
                  }
                : {
                    kind: "web-search",
                    runId: entry.report.id,
                    ...(entry.spec.query === undefined ? {} : { query: entry.spec.query }),
                    ...(entry.spec.targetCardId === undefined ? {} : { targetCardId: entry.spec.targetCardId }),
                    outputManifestPath,
                  };
      instruction = createTargetedRunInstruction(
        name,
        model,
        new Date(entry.startedAt),
        runLogRelativePath,
        instructionOptions,
        verifiedUserCardIds,
      );
    }
    const memoryCandidatePaths =
      entry.memoryAtStart === undefined ? undefined : { [entry.memoryAtStart.kind]: entry.memoryAtStart.candidatePath };
    const extraWritableFolders = [
      ...(entry.memoryAtStart === undefined ? [] : [entry.memoryAtStart.candidateFolder]),
      ...(backgroundChannelFolder === undefined ? [] : [backgroundChannelFolder]),
    ];
    return agentProgram.startRun(
      {
        boardFolder,
        instruction,
        model,
        effort,
        runLogFile,
        packageCacheFolder: this.packageCacheFolder,
        pythonsFolder: this.pythonsFolder,
        uvPath: uv,
        ...pdfToolsFolderOfRun(),
        ...(entry.spec.kind === "interest-profile" ? { interactionLogLines: entry.spec.interactionLogLines } : {}),
        ...(extraWritableFolders.length === 0 ? {} : { extraWritableFolders }),
        ...(memoryCandidatePaths === undefined ? {} : { memoryCandidatePaths }),
      },
      reportProgress,
    );
  }

  /**
   * Writes the board's commands, makes the board's Python environment when it does not exist yet, and brings it to the packages of its
   * computed cards (skipped while any targeted run, such as a spec run, is active on the board so
   * `python/env` is never destroyed under a working process). A failure of the trim does not stop the
   * run: it becomes a sentence of the run's end-of-run message, and the agent program installs what it
   * needs. A stop cancels the restoration without recording a failure.
   */
  private async prepareUv(boardId: string, boardRun: BoardRun, boardFolder: string, uv: string, reportProgress: (message: string) => void): Promise<void> {
    try {
      await this.python.writeCommands(boardFolder, uv, boardRun.stopping.signal);
    } catch (error) {
      if (boardRun.isStopRequested) return;
      throw error;
    }
    try {
      await this.python.ensureEnvironment(boardFolder, uv, boardRun.stopping.signal);
    } catch (error) {
      if (boardRun.isStopRequested) return;
      console.error(`Making the Python environment of "${boardFolder}" failed:`, error);
      boardRun.environmentSentence = makeSentence("The board's Python environment could not be made", (error as Error).message);
      return;
    }
    try {
      await this.python.trimForRun(
        boardFolder,
        await readShownCardRecords(boardFolder, this.store.appDataFolder),
        boardRun.stopping.signal,
        () => this.hasActiveTargetedRuns(boardId),
        () => reportProgress("Restoring the board's Python environment"),
      );
    } catch (error) {
      if (boardRun.isStopRequested) return;
      console.error(`Trimming the Python environment of "${boardFolder}" failed:`, error);
      const start = "The board's Python environment could not be brought to the packages of its computed cards";
      boardRun.environmentSentence = makeSentence(start, (error as Error).message);
    }
  }
}

/** Why the agent program, whose models are `models`, cannot run the model and effort level of the choice; undefined when it can. */
function findModelChoiceProblem({ agentProgram, model, effort }: AgentProgramChoice, models: AgentModel[]): string | undefined {
  const offered = models.find((candidate) => candidate.name === model);
  if (offered === undefined) return `${agentProgram} does not offer the model ${model}.`;
  if (effort === undefined ? offered.efforts.length > 0 : !offered.efforts.includes(effort)) {
    return `${agentProgram} offers the effort levels [${offered.efforts.join(", ")}] for ${model}, not ${effort ?? "none"}.`;
  }
  return undefined;
}

/** Maximum size accepted for a run-specific staged memory candidate file (matches MAX_CARD_RECORD_BYTES). */
const MAX_MEMORY_CANDIDATE_BYTES = 4 * 1024 * 1024;

/** The interest profile or the findings note as a run found it, with its isolated candidate file and log range. */
interface MemorySnapshot {
  kind: MemoryFileKind;
  /** Undefined when no accepted version existed yet. */
  text: string | undefined;
  /** The run's own folder for its rewrites, outside the board folder (see `createMemoryCandidateFolder`). */
  candidateFolder: string;
  /** The file name of the rewrite inside `candidateFolder`. */
  candidateFileName: string;
  /** Absolute path to the candidate file inside `candidateFolder`. */
  candidatePath: string;
  /** The run learns from the lines of the log after the first `afterLine`, up to line `upToLine`. */
  afterLine: number;
  upToLine: number;
  /** Set when the app wrote back a change of the file in the board folder while the run went on. */
  isBoardCopyRestored: boolean;
}

async function snapshotMemoryFile(
  boardFolder: string,
  kind: MemoryFileKind,
  afterLine: number,
  upToLine: number,
  appDataFolder: string | undefined,
  candidateFolder: string,
): Promise<MemorySnapshot> {
  const text = await readAcceptedMemoryFile(boardFolder, kind, appDataFolder);
  const candidateFileName = MEMORY_FILES[kind];
  return {
    kind,
    text,
    candidateFolder,
    candidateFileName,
    candidatePath: path.join(candidateFolder, candidateFileName),
    afterLine,
    upToLine,
    isBoardCopyRestored: false,
  };
}

/** The cards that the findings note, `findingsText`, names and that are not shown because a source they were made from changed. */
async function readSourceChangedCardsOfFindings(boardFolder: string, findingsText: string, appDataFolder: string | undefined): Promise<string[]> {
  const { sourceChangedCardIds } = await readMemoryCheckCards(boardFolder, appDataFolder);
  const namedCardIds = new Set(parseMemoryFile("findings", findingsText).lines.flatMap((line) => line.cardIds));
  return [...namedCardIds].filter((cardId) => sourceChangedCardIds.has(cardId));
}

/** The pinned and thumbs-up cards that a rebuild of the findings note goes through first; a pinned card in `sourceChangedCardIds` holds no finding. */
async function readFindingsHoldingCards(boardFolder: string, sourceChangedCardIds: readonly string[], appDataFolder: string | undefined): Promise<PinnedAndThumbsUpCardIds> {
  const { pinnedCardIds, thumbsUpCardIds } = await readPinnedAndThumbsUpCardIds(boardFolder, appDataFolder);
  return { pinnedCardIds: pinnedCardIds.filter((cardId) => !sourceChangedCardIds.includes(cardId)), thumbsUpCardIds };
}

/** Logs a run's folder for its rewrites that could not be removed; the app removes it when it next starts. */
function reportCandidateFolderLeft(error: unknown): void {
  console.error("A run's folder for its rewrites of the board's memory could not be removed:", error);
}

/** Rewrites not accepted in a row over the same lines of the log after which the learned position moves on, so that a rewrite the agent program keeps getting wrong does not hold the memory back or cost a run on every prompt. */
const REJECTED_REWRITES_BEFORE_MOVING_ON = 2;

/** The run whose rewrite of a file of the board's memory is checked: its kind, and the agent program, model and effort level it ran with. */
interface MemoryWriter {
  runKind: Extract<MemoryVersionCause, { by: "run" }>["runKind"];
  choice: AgentProgramChoice;
}

/** What the check of a run's rewrite of a file of the board's memory found; see `checkMemoryRewrite`. */
type MemoryRewriteCheck =
  | { status: "unchanged" }
  /** `cards` are the cards as the check saw them; `closedOpenQuestions` the inferred open questions a rewrite of the interest profile took out. */
  | { status: "accepted"; newText: string; cards: MemoryCheckCards; closedOpenQuestions: ClosedOpenQuestion[] }
  /** A rewrite that broke a rule, or one that was not received where the run was told to write it. */
  | { status: "rejected" | "not-received"; reason: string };

/**
 * Checks the run's isolated candidate rewrite against the accepted snapshot as the run found it. A failed submission is
 * rejected too: a candidate that cannot be read, or no candidate while the file in the board folder was changed, which
 * is never taken as the run's rewrite. Unchanged when the run wrote no candidate and left the board folder's file
 * alone, or left the text unchanged.
 */
async function checkMemoryRewrite(boardFolder: string, snapshot: MemorySnapshot, appDataFolder: string | undefined): Promise<MemoryRewriteCheck> {
  const candidate = await readConfinedFileResult(snapshot.candidateFolder, [snapshot.candidateFileName], MAX_MEMORY_CANDIDATE_BYTES);
  if (candidate.status !== "ok") {
    // No rewrite and the board folder's file left alone: the run had nothing to change.
    if (
      candidate.status === "missing" &&
      !snapshot.isBoardCopyRestored &&
      ((await readMemoryFile(boardFolder, snapshot.kind)) ?? "") === (await readAcceptedMemoryFile(boardFolder, snapshot.kind, appDataFolder))
    ) {
      return { status: "unchanged" };
    }
    const reason =
      candidate.status === "missing"
        ? `${MEMORY_FILES[snapshot.kind]} in the board folder was changed, and no rewrite was written where the run was told to write it.`
        : candidate.status === "too_large"
          ? `the rewrite where the run was told to write it is larger than ${MAX_MEMORY_CANDIDATE_BYTES / (1024 * 1024)} MiB.`
          : "the rewrite where the run was told to write it is not a single regular file.";
    console.warn(`Board folder "${boardFolder}": the run's rewrite of the ${MEMORY_FILE_NAMES[snapshot.kind]} was not received: ${reason}`);
    return { status: "not-received", reason };
  }
  const newText = candidate.data.toString("utf8");
  if (newText === (snapshot.text ?? "")) return { status: "unchanged" };
  const cards = await readMemoryCheckCards(boardFolder, appDataFolder);
  const userStatements = await readUserStatements(boardFolder, snapshot.afterLine, snapshot.upToLine, appDataFolder);
  try {
    validateMemoryRewrite({
      kind: snapshot.kind,
      previousText: snapshot.text ?? "",
      newText,
      userStatements,
      ...cards,
      pinnedCardIds: new Set((await readPinnedAndThumbsUpCardIds(boardFolder, appDataFolder)).pinnedCardIds),
    });
    const closedOpenQuestions =
      snapshot.kind === "interest-profile"
        ? readClosedOpenQuestions(
            snapshot.text ?? "",
            newText,
            await readClosedOpenQuestionsFile(snapshot),
            await readAcceptedMemoryFile(boardFolder, "findings", appDataFolder),
            userStatements,
          )
        : [];
    return { status: "accepted", newText, cards, closedOpenQuestions };
  } catch (error) {
    if (!(error instanceof MemoryRewriteRejected)) throw error;
    return { status: "rejected", reason: error.message };
  }
}

/** The run's list of the open questions its rewrite of the interest profile took out, parsed; undefined when it wrote none. */
async function readClosedOpenQuestionsFile(snapshot: MemorySnapshot): Promise<unknown> {
  const file = await readConfinedFileResult(snapshot.candidateFolder, [CLOSED_OPEN_QUESTIONS_FILE], MAX_MEMORY_CANDIDATE_BYTES);
  if (file.status === "missing") return undefined;
  if (file.status !== "ok") throw new MemoryRewriteRejected(`${CLOSED_OPEN_QUESTIONS_FILE} is not a single regular file of at most ${MAX_MEMORY_CANDIDATE_BYTES / (1024 * 1024)} MiB.`);
  return parseJsonList(file.data.toString("utf8")) ?? null;
}

/**
 * The one place where a run's rewrite of a file of the board's memory is accepted: an accepted rewrite is kept as a
 * version, archived (for findings), and published to the board folder. A rejected one is not: the accepted text is
 * preserved, and the reason is recorded for the next run and the user. Returns that record, or undefined when the
 * rewrite is accepted or there was none.
 */
async function settleMemoryRewrite(
  boardFolder: string,
  snapshot: MemorySnapshot,
  writer: MemoryWriter,
  check: MemoryRewriteCheck,
  appDataFolder: string | undefined,
): Promise<RejectedRewrite | undefined> {
  if (check.status === "unchanged") return undefined;
  if (check.status !== "accepted") {
    if (check.status === "rejected") {
      console.warn(`Board folder "${boardFolder}": the run's rewrite of the ${MEMORY_FILE_NAMES[snapshot.kind]} was not accepted: ${check.reason}`);
      await writeConfinedFile(boardFolder, [], MEMORY_FILES[snapshot.kind], snapshot.text ?? "");
    }
    return recordRejectedRewrite(boardFolder, snapshot.kind, check.reason, snapshot.afterLine, appDataFolder);
  }
  const { runKind, choice } = writer;
  const { afterLine, upToLine } = snapshot;
  const cause: MemoryVersionCause = { by: "run", runKind, agentProgram: choice.agentProgram, model: choice.model, afterLine, upToLine };
  await commitAcceptedMemoryVersion(boardFolder, snapshot.kind, snapshot.text ?? "", check.newText, cause, check.cards, check.closedOpenQuestions, appDataFolder);
  await writeConfinedFile(boardFolder, [], MEMORY_FILES[snapshot.kind], check.newText);
  await clearRejectedRewrite(boardFolder, snapshot.kind, appDataFolder);
  return undefined;
}

/** Checks a run's rewrite of one file of the board's memory and accepts it or records why not; see `settleMemoryRewrite`. */
async function acceptMemoryRewrite(
  boardFolder: string,
  snapshot: MemorySnapshot,
  writer: MemoryWriter,
  appDataFolder: string | undefined,
): Promise<RejectedRewrite | undefined> {
  return settleMemoryRewrite(boardFolder, snapshot, writer, await checkMemoryRewrite(boardFolder, snapshot, appDataFolder), appDataFolder);
}

/**
 * Reads the proposals to change stated lines that a run which rewrote the interest profile wrote next to its rewrite,
 * and records those that pass the check; see `recordStatedLineProposals`, which also drops the open proposals that
 * the run's rewrite made stale. A proposal that breaks a rule is left out.
 */
async function receiveStatedLineProposals(boardFolder: string, snapshot: MemorySnapshot, appDataFolder: string | undefined): Promise<void> {
  const file = await readConfinedFileResult(snapshot.candidateFolder, [STATED_LINE_PROPOSALS_FILE], MAX_MEMORY_CANDIDATE_BYTES);
  const changes: StatedLineProposalChange[] = [];
  if (file.status === "ok") {
    const proposals = parseJsonList(file.data.toString("utf8"));
    if (proposals === undefined) console.warn(`Board folder "${boardFolder}": the run's ${STATED_LINE_PROPOSALS_FILE} is not a JSON list; its proposals were left out.`);
    const profileText = await readAcceptedMemoryFile(boardFolder, "interest-profile", appDataFolder);
    const userStatements = await readUserStatements(boardFolder, snapshot.afterLine, snapshot.upToLine, appDataFolder);
    for (const proposal of proposals ?? []) {
      try {
        changes.push(parseStatedLineProposal(proposal, profileText, userStatements));
      } catch (error) {
        if (!(error instanceof MemoryRewriteRejected)) throw error;
        console.warn(`Board folder "${boardFolder}": a run's proposal to change a stated line was left out: ${error.message}`);
      }
    }
  } else if (file.status !== "missing") {
    console.warn(`Board folder "${boardFolder}": the run's ${STATED_LINE_PROPOSALS_FILE} is not a single regular file of at most ${MAX_MEMORY_CANDIDATE_BYTES / (1024 * 1024)} MiB.`);
  }
  await recordStatedLineProposals(boardFolder, changes, snapshot, appDataFolder);
}

/** Whether a file of the board's memory learns again from the lines of a rewrite that was not accepted, rather than moving on. */
function shouldLearnAgain(rejected: RejectedRewrite | undefined): boolean {
  return rejected !== undefined && rejected.rejectionsInARow < REJECTED_REWRITES_BEFORE_MOVING_ON;
}

/** The cards a targeted run works on: the cards it remakes, or the card it is about. */
function listTargetCardIds(spec: TargetedRunSpec): string[] {
  if (spec.kind === "redo-cards") return spec.targetCards.map((card) => card.id);
  return spec.targetCardId === undefined ? [] : [spec.targetCardId];
}

/**
 * The line of the log handled by a targeted run in which the user asked for something in their own words, which an
 * interest profile update learns from: a prompt, a remake or a web search with a query. Undefined for any other run.
 */
function readUserRequestLine(spec: TargetedRunSpec): number | undefined {
  return spec.kind === "prompt" || spec.kind === "remake-card" || (spec.kind === "web-search" && spec.query !== undefined)
    ? spec.logLineNumber
    : undefined;
}

async function stopBoardRun(boardRun: BoardRun): Promise<void> {
  boardRun.isStopRequested = true;
  boardRun.stopping.abort();
  // A run whose agent program did not start has already been reported where it ended.
  const run = await boardRun.agentRun.catch(() => undefined);
  await run?.stop();
  await boardRun.ended;
}

async function stopActiveTargetedRun(entry: ActiveTargetedRun): Promise<void> {
  entry.isStopRequested = true;
  entry.stopping.abort();
  const run = await entry.agentRun.catch(() => undefined);
  await run?.stop();
  await entry.ended;
}

async function isCardPresentOnDisk(boardFolder: string, cardId: string): Promise<boolean> {
  if (!isValidCardId(cardId)) return false;
  const [htmlStat, jsonStat] = await Promise.all([
    statConfinedPath(boardFolder, [CARDS_FOLDER, `${cardId}.html`]),
    statConfinedPath(boardFolder, [CARDS_FOLDER, `${cardId}.json`]),
  ]);
  return htmlStat?.kind === "file" && jsonStat?.kind === "file";
}

/** The ids of the card files in the board's cards folder. */
async function listCardFileIds(boardFolder: string): Promise<Set<string>> {
  const entries = await readdir(path.join(boardFolder, CARDS_FOLDER)).catch(() => []);
  return new Set(entries.filter((name) => name.endsWith(".html")).map((name) => name.slice(0, -".html".length)));
}

function splitConfinedRelativePath(relativePath: string, expectedPrefixSegments: readonly string[]): string[] | undefined {
  if (relativePath === "" || relativePath.startsWith("/") || relativePath.includes("\\")) return undefined;
  const segments = relativePath.split("/");
  if (segments.length <= expectedPrefixSegments.length) return undefined;
  if (!expectedPrefixSegments.every((prefix, index) => segments[index] === prefix)) return undefined;
  return segments;
}

/** Reads the run's list of the cards it made: the ids it names of cards on disk, whether it is an empty list, and whether it names another id, such as a misspelled one; undefined when the run wrote no valid list. */
async function readTargetedOutputManifest(
  boardFolder: string,
  manifestRelativePath: string,
): Promise<{ cardIds: string[]; isEmpty: boolean; hasUnknownCardIds: boolean } | undefined> {
  const segments = splitConfinedRelativePath(manifestRelativePath, [WORK_FOLDER, "targeted-runs"]);
  if (segments === undefined) return undefined;
  const text = await readConfinedTextFile(boardFolder, segments, MAX_TARGETED_MANIFEST_BYTES);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return undefined;
    const unique: string[] = [];
    for (const cardId of parsed) {
      if (!isValidCardId(cardId) || unique.includes(cardId)) continue;
      if (await isCardPresentOnDisk(boardFolder, cardId)) unique.push(cardId);
    }
    return { cardIds: unique, isEmpty: parsed.length === 0, hasUnknownCardIds: parsed.some((cardId) => !unique.includes(cardId)) };
  } catch {
    return undefined;
  }
}

/** Reads the questions the start-up questions run `runId` wrote, and those the app refused as too long; none when it wrote no file. */
async function readStartUpQuestionsFile(
  boardFolder: string,
  runId: string,
  appDataFolder: string | undefined,
): Promise<{ questions: StartUpQuestion[]; tooLong: TooLongStartUpQuestion[] }> {
  const text = await readConfinedTextFile(boardFolder, [WORK_FOLDER, "targeted-runs", runId, START_UP_QUESTIONS_FILE], MAX_TARGETED_MANIFEST_BYTES);
  if (text === undefined) {
    console.warn(`Board folder "${boardFolder}": the start-up questions run wrote no ${START_UP_QUESTIONS_FILE}.`);
    return { questions: [], tooLong: [] };
  }
  return readStartUpQuestionsText(text, (await readBoardAtRunStart(boardFolder, appDataFolder)).sources);
}

async function readTargetedUnreadSource(
  boardFolder: string,
  unreadRelativePath: string,
): Promise<{ source: string; reason: string } | undefined> {
  const segments = splitConfinedRelativePath(unreadRelativePath, [WORK_FOLDER, "targeted-runs"]);
  if (segments === undefined) return undefined;
  const text = await readConfinedTextFile(boardFolder, segments, MAX_TARGETED_MANIFEST_BYTES);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as { source?: unknown }).source !== "string" ||
      typeof (parsed as { reason?: unknown }).reason !== "string"
    ) {
      return undefined;
    }
    const source = (parsed as { source: string }).source.trim();
    const reason = (parsed as { reason: string }).reason.trim();
    return source === "" ? undefined : { source, reason };
  } catch {
    return undefined;
  }
}

/** How a targeted run's list of the cards it made reads: an empty list, a list that names cards, or no valid list, absent or unreadable. */
type TargetedOutputList = "empty" | "named" | "invalid";

/** Why a web search or a prompt that ended without a shown card or a spec failed, when its list was not an empty list. */
function describeOutputWithoutResult(list: Exclude<TargetedOutputList, "empty">): string {
  return list === "invalid" ? "the agent program wrote no valid list of the cards it made" : "no card it made passed the check";
}

async function resolveTargetedOutputCardIds(
  boardFolder: string,
  manifestRelativePath: string,
  targetCardId: string | undefined,
  cardIdsBefore: ReadonlySet<string>,
  runCardIdPrefix?: string,
): Promise<{ cardIds: string[]; list: TargetedOutputList }> {
  const manifest = await readTargetedOutputManifest(boardFolder, manifestRelativePath);
  if (manifest !== undefined) {
    const cardIds = runCardIdPrefix === undefined ? manifest.cardIds : manifest.cardIds.filter((id) => id.startsWith(runCardIdPrefix));
    return { cardIds, list: manifest.isEmpty ? "empty" : "named" };
  }
  return { cardIds: await findTargetedOutputCardIdsWithoutList(boardFolder, targetCardId, cardIdsBefore, runCardIdPrefix), list: "invalid" };
}

async function findTargetedOutputCardIdsWithoutList(
  boardFolder: string,
  targetCardId: string | undefined,
  cardIdsBefore: ReadonlySet<string>,
  runCardIdPrefix: string | undefined,
): Promise<string[]> {
  // Without a targetCardId or run-scoped prefix, never claim unrelated cards created concurrently when output-cards.json is absent.
  if (targetCardId === undefined && runCardIdPrefix === undefined) return [];
  // Fallback when an agent omits the manifest: detect newly written cards matching targetCardId or this run's unique prefix.
  const entries = await readdir(path.join(boardFolder, CARDS_FOLDER)).catch(() => []);
  const afterIds = entries.filter((name) => name.endsWith(".html")).map((name) => name.slice(0, -".html".length)).sort();
  const newlyAdded = afterIds.filter((id) => isValidCardId(id) && !cardIdsBefore.has(id));
  const verifiedNew: string[] = [];
  for (const id of newlyAdded) {
    if (await isCardPresentOnDisk(boardFolder, id)) verifiedNew.push(id);
  }
  if (runCardIdPrefix !== undefined) {
    return verifiedNew.filter((id) => id.startsWith(runCardIdPrefix));
  }
  // Never claim unrelated new cards created by concurrent processes when output-cards.json is absent.
  return verifiedNew.filter((id) => id.startsWith(`${targetCardId}-`));
}

/** Makes one line of the end-of-run message, as "The run failed: no model offered." or, without a reason, "The run failed." */
/** What the nothing-qualified message says of a run that ended well without a new card or spec, after the run's name. */
const NOTHING_NEW_QUALIFIED = "nothing new qualified";

/**
 * The sentence in which the remake run `runId` said why it remade no card, with its spaces made single; undefined when
 * it wrote none, or one of more than MAX_RUN_SENTENCE_WORDS words.
 */
async function readNoRemakeReason(boardFolder: string, runId: string): Promise<string | undefined> {
  const text = await readConfinedTextFile(boardFolder, [...TARGETED_RUNS_WORK_FOLDER.split("/"), runId, TARGETED_RUN_NO_REMAKE_REASON_FILE], MAX_TARGETED_MANIFEST_BYTES);
  const reason = (text ?? "").replace(/\s+/g, " ").trim();
  return reason === "" || reason.split(" ").length > MAX_RUN_SENTENCE_WORDS ? undefined : reason;
}

/** Why a run of a spec failed when the app did not finish checking how it ended. */
const SPEC_RUN_END_UNCHECKED = "the app could not check how the analysis ended";

/** The sentence of the end-of-run message about the question cards of a board run that were not shown as too long; undefined for none. */
function describeTooLongQuestionCards(count: number): string | undefined {
  if (count === 0) return undefined;
  return count === 1
    ? "1 question card of this run was not shown because it was too long to answer quickly; later runs use their own judgment for it."
    : `${count} question cards of this run were not shown because they were too long to answer quickly; later runs use their own judgment for them.`;
}

/**
 * What the user does to start a run of the kind `kind` again after it was cut short, as a sentence that follows the
 * reason; empty for a kind that no single action of the user starts again.
 */
function startAgainAfterCutShort(kind: TargetedRunSpec["kind"] | "board"): string {
  switch (kind) {
    case "board":
      return ' "Update board" starts the run again.';
    case "remake-card":
      return " Remake on the card starts it again.";
    case "redo-cards":
      return ' "Redo these" starts it again.';
    case "spec":
      return ' "Run again" in Jobs starts the analysis plan again.';
    default:
      return "";
  }
}

function makeSentence(start: string, reason: string): string {
  const oneLineReason = reason.replace(/\s+/g, " ").trim();
  if (oneLineReason === "") return start + ".";
  return /[.!?]$/.test(oneLineReason) ? `${start}: ${oneLineReason}` : `${start}: ${oneLineReason}.`;
}

/**
 * Makes the report writer's workspace with copies of the pinned cards, the interest profile and the sources at
 * `sourcePaths`, the export's own copies. When a source cannot be copied, the workspace holds no source and
 * `sourcesProblem` says why.
 */
async function createEphemeralSynthesisWorkspace(
  workFolder: string,
  pinnedCards: readonly ExportSynthesisCard[],
  interestProfile: string,
  sourcePaths: readonly string[],
): Promise<{ folder: string; sourcesProblem?: string }> {
  let ephemeralFolder: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const candidate = path.join(workFolder, `export-synthesis-${randomBytes(8).toString("hex")}`);
    try {
      await mkdir(candidate, 0o700);
      const stats = await lstat(candidate);
      if (stats.isSymbolicLink() || !stats.isDirectory() || (await realpath(candidate)) !== candidate) {
        throw new ExportSynthesisSecurityError("Could not create a confined synthesis workspace.");
      }
      ephemeralFolder = candidate;
      break;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST" && attempt < 16) continue;
      throw error;
    }
  }

  try {
    await Promise.all([
      mkdir(path.join(ephemeralFolder, CARDS_FOLDER), 0o700),
      mkdir(path.join(ephemeralFolder, SOURCES_FOLDER), 0o700),
      mkdir(path.join(ephemeralFolder, WORK_FOLDER), 0o700),
      mkdir(path.join(ephemeralFolder, RUN_LOGS_FOLDER), 0o700),
    ]);
    for (const card of pinnedCards) {
      if (!isValidCardId(card.id)) {
        throw new ExportSynthesisSecurityError(`Invalid pinned card id "${card.id}".`);
      }
      await writeConfinedFile(ephemeralFolder, [CARDS_FOLDER], `${card.id}.html`, card.html, 0o600);
      await writeConfinedFile(ephemeralFolder, [CARDS_FOLDER], `${card.id}.json`, card.recordText, 0o600);
    }
    // The export passes the files of its own flat sources folder, so no two of them share a file name.
    const sourcesFolder = path.join(ephemeralFolder, SOURCES_FOLDER);
    let sourcesProblem: string | undefined;
    try {
      for (const sourcePath of sourcePaths) {
        await copyFile(sourcePath, path.join(sourcesFolder, path.basename(sourcePath)), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error;
      sourcesProblem = error.message;
      await rm(sourcesFolder, { recursive: true, force: true });
      await mkdir(sourcesFolder, 0o700);
    }
    // The findings note stays out: the instruction carries only the findings whose cards the user pinned.
    if (interestProfile !== "") {
      await writeConfinedFile(ephemeralFolder, [], INTEREST_PROFILE_FILE, interestProfile, 0o600);
    }
    return { folder: ephemeralFolder, ...(sourcesProblem === undefined ? {} : { sourcesProblem }) };
  } catch (error) {
    await removeEphemeralSynthesisWorkspace(ephemeralFolder).catch(() => {});
    throw error;
  }
}

async function removeEphemeralSynthesisWorkspace(ephemeralFolder: string): Promise<void> {
  const stats = await lstat(ephemeralFolder).catch(() => undefined);
  if (stats === undefined) return;
  if (stats.isSymbolicLink()) {
    await unlink(ephemeralFolder);
    return;
  }
  await rm(ephemeralFolder, { recursive: true, force: true });
}

async function createExportSynthesisLog(boardFolder: string): Promise<string> {
  const runLogsFolder = await ensureConfinedFolder(boardFolder, [RUN_LOGS_FOLDER]);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let attempt = 0; ; attempt++) {
    const suffix = attempt === 0 ? "" : `-${randomBytes(4).toString("hex")}`;
    const candidate = path.join(runLogsFolder, `${stamp}-export-report${suffix}.jsonl`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      const stats = await handle.stat();
      if ((await realpath(runLogsFolder)) !== runLogsFolder || !stats.isFile() || stats.nlink !== 1) {
        await handle.close();
        await unlink(candidate).catch(() => {});
        throw new ExportSynthesisSecurityError(`"${runLogsFolder}" could not be verified inside "${boardFolder}".`);
      }
      await handle.close();
      registerVerifiedRunLog(candidate, { realDir: runLogsFolder, realPath: candidate, dev: stats.dev, ino: stats.ino });
      return candidate;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
      throw error;
    }
  }
}

async function readConfinedExportReport(boardFolder: string): Promise<ExportSynthesisResult> {
  const result = await readConfinedFileResult(boardFolder, [WORK_FOLDER, EXPORT_REPORT_FILE], MAX_EXPORT_REPORT_BYTES);
  if (result.status === "missing") {
    return { ok: false, reason: `The active agent program finished without writing ${EXPORT_REPORT_WORK_PATH}.` };
  }
  if (result.status === "too_large") {
    return { ok: false, reason: `${EXPORT_REPORT_WORK_PATH} exceeded the 2 MiB size limit.` };
  }
  if (result.status !== "ok") {
    throw new ExportSynthesisSecurityError(`Refused to read ${EXPORT_REPORT_WORK_PATH}: it must be a regular file inside the board folder.`);
  }
  const text = result.data.toString("utf8").replace(/\r\n?/g, "\n").trim();
  if (text === "") {
    return { ok: false, reason: `The active agent program wrote an empty ${EXPORT_REPORT_WORK_PATH}.` };
  }
  return { ok: true, markdown: text };
}
