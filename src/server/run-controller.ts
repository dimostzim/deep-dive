// Starts and stops runs of the agent program on boards, keeps what each run reports, and tells
// listeners when a board changes.

import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm, unlink } from "node:fs/promises";
import { EventEmitter } from "node:events";
import path from "node:path";
import { RunCutShort, type AgentModel, type AgentProgram, type AgentRun } from "../agent-programs/agent-program.ts";
import { FIRST_PROGRESS, type AgentProgramChoice, type RunReport } from "../shared/api.ts";
import {
  CARDS_FOLDER,
  createRunLog,
  ensureConfinedFolder,
  INTEREST_PROFILE_FILE,
  isValidCardId,
  NotARealFolder,
  readBoardAtRunStart,
  readLastFinishedRun,
  readAgentProgramChoice,
  readShownCardRecords,
  readUnreadSources,
  removeCardsToBringBack,
  removeEndOfRunMessage,
  removeUnreadSources,
  RUN_LOGS_FOLDER,
  type BoardAtRunStart,
  type BoardStore,
  verifyConfinedPath,
  watchRunFiles,
  WORK_FOLDER,
  writeCardsBeforeRun,
  writeEndOfRunMessage,
  writeLastFinishedRun,
} from "./board-store.ts";
import { checkPdfToolsInstalled } from "./pdf-tools.ts";
import {
  BoardPythonManager,
  PYTHON_VERSION,
  type UvSetup,
} from "./python-environment.ts";
import { createRunInstruction, EXPORT_REPORT_FILE, EXPORT_REPORT_WORK_PATH } from "./run-instruction.ts";

export const BOARD_CHANGED = "board-changed";

export class RunAlreadyGoing extends Error {}
export class ExportSynthesisSecurityError extends Error {}

const MAX_EXPORT_REPORT_BYTES = 2 * 1024 * 1024;

export type ExportSynthesisResult =
  | { ok: true; markdown: string }
  | { ok: false; reason: string };

interface BoardRun {
  report: RunReport;
  /** Set by a stop, so that a run stopped before its agent program started never starts it. */
  isStopRequested: boolean;
  /** Aborted by a stop, so that a run waiting for a download stops waiting at once. */
  stopping: AbortController;
  /** What the board held when the run took it, and when the last finished run took it; undefined until the run is prepared. */
  boardAtStart: BoardAtRunStart | undefined;
  lastFinishedRun: BoardAtRunStart | undefined;
  /** The removed cards this run has brought back so far. */
  broughtBackCardIds: Set<string>;
  /** The agent program's run; undefined when the run was stopped before the agent program started. */
  agentRun: Promise<AgentRun | undefined>;
  /** Resolves when the run has ended, however it ended. */
  ended: Promise<void>;
  /** Why the board's Python environment could not be brought to the packages of its computed cards, as a sentence of the end-of-run message. */
  environmentSentence?: string;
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
  /** Reports whether any background analysis is currently active on the board, so trimming does not destroy `python/env` under it. */
  private readonly hasActiveAnalyses: (boardId: string) => boolean;
  /** The package cache folder of the app, shared by all boards. */
  readonly packageCacheFolder: string;
  /** The Pythons folder of the app, read-only to runs. */
  readonly pythonsFolder: string;
  /**
   * Emits BOARD_CHANGED with the board id when a run starts, reports progress, changes the cards or the
   * interest profile, gets a run waiting after it, or ends; the server and analysis controller also emit
   * it when the user acts on a card, saves the interest profile, or an analysis changes state.
   */
  readonly events = new EventEmitter();
  private readonly runs = new Map<string, BoardRun>();
  private readonly exportSyntheses = new Map<string, { stop(): Promise<void> }>();
  /** Set once the runs are being stopped for good; no run starts after that. */
  private isClosing = false;

  constructor(
    store: BoardStore,
    agentPrograms: AgentProgram[],
    cardCheckIntervalMs: number,
    uvSetup: UvSetup,
    python = new BoardPythonManager(uvSetup),
    hasActiveAnalyses: (boardId: string) => boolean = () => false,
  ) {
    this.store = store;
    this.agentPrograms = agentPrograms;
    this.cardCheckIntervalMs = cardCheckIntervalMs;
    this.uvSetup = uvSetup;
    this.python = python;
    this.hasActiveAnalyses = hasActiveAnalyses;
    this.packageCacheFolder = python.packageCacheFolder;
    this.pythonsFolder = python.pythonsFolder;
  }

  isRunning(boardId: string): boolean {
    return this.runs.has(boardId);
  }

  /** Returns what the run going on the board reports now, or null when no run is going. */
  readRunReport(boardId: string): RunReport | null {
    const report = this.runs.get(boardId)?.report;
    // A copy, so that a board read that takes a while does not report progress from after it started.
    return report === undefined ? null : { ...report };
  }

  /**
   * Starts a run, or, when a run is going on the board, has one more run start when that run ends, also
   * when it was stopped or failed. Every request during one run leads to that one waiting run; what the
   * waiting run is for, such as a prompt, is already in the board folder when it starts.
   */
  async requestRun(boardId: string, boardFolder: string): Promise<void> {
    const run = this.runs.get(boardId);
    if (run === undefined) return this.startRun(boardId, boardFolder);
    run.report.isNextRunWaiting = true;
    this.events.emit(BOARD_CHANGED, boardId);
  }

  /**
   * Starts a run with no time limit. Resolves once the end-of-run message of the last run is removed
   * and the cards made before the run are recorded, so that the board read afterwards shows them as no
   * longer New; rejects, and starts no run, when that fails.
   */
  async startRun(boardId: string, boardFolder: string): Promise<void> {
    await this.startBoardRun(boardId, boardFolder, undefined);
  }

  /**
   * Starts a run. A run that fails or is cut short, or whose agent program could not read a source, leaves an
   * end-of-run message in the board folder, one sentence per line. A waiting run gets the sentences
   * about the sources that the runs before it could not read: it keeps the end-of-run message until it
   * ends and then puts those sentences into its own. Any other run (`earlierUnreadSentences` undefined)
   * removes the end-of-run message as it starts.
   */
  private async startBoardRun(boardId: string, boardFolder: string, earlierUnreadSentences: string[] | undefined): Promise<void> {
    if (this.isClosing) throw new Error(`No run starts on board "${boardId}": the runs are being stopped for good.`);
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
      broughtBackCardIds: new Set(),
      agentRun: Promise.resolve(undefined),
      ended: Promise.resolve(),
    };
    const bringBackCards = () =>
      this.store
        .bringBackCards(boardFolder, boardRun.broughtBackCardIds)
        .catch((error: unknown) => console.error(`Bringing back the cards that the run on board "${boardId}" asked for failed:`, error));
    let isPrepared = false;
    const prepared = (async () => {
      // Read when the run takes the board, so that what comes during the checks before the agent program starts is new to the next run.
      boardRun.boardAtStart = await readBoardAtRunStart(boardFolder);
      boardRun.lastFinishedRun = await readLastFinishedRun(boardFolder);
      if (earlierUnreadSentences === undefined) await removeEndOfRunMessage(boardFolder);
      await removeUnreadSources(boardFolder);
      // Also removed here, for a run that the app did not see end.
      await removeCardsToBringBack(boardFolder);
      await writeCardsBeforeRun(boardFolder);
      isPrepared = true;
      return readAgentProgramChoice(boardFolder, this.store.defaultAgentProgramChoice);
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
          if (error instanceof RunCutShort) return makeSentence("The run was cut short", error.message);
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
          await removeCardsToBringBack(boardFolder);
        }
        const unreadSources = await readUnreadSources(boardFolder);
        const ownUnreadSentences = unreadSources.map(({ source, reason }) => makeSentence(`"${source}" could not be read`, reason));
        unreadSentences = [...new Set([...unreadSentences, ...ownUnreadSentences])];
        const sentences = [failure, boardRun.environmentSentence, ...unreadSentences].filter((sentence) => sentence !== undefined);
        if (sentences.length > 0) await writeEndOfRunMessage(boardFolder, sentences.join("\n"));
        else await removeEndOfRunMessage(boardFolder);
        // A stopped, failed or cut short run may not have followed what the user did, so the next run takes it as new.
        // A run that was not stopped and did not fail or end early has been prepared and has run its agent program.
        if (failure === undefined && !boardRun.isStopRequested) await writeLastFinishedRun(boardFolder, boardRun.boardAtStart!);
      })
      .catch((error: unknown) => console.error(`Recording the end of the run on board "${boardId}" failed:`, error))
      .finally(async () => {
        this.runs.delete(boardId);
        // The waiting run takes the board at once and reports it once the cards before it are recorded.
        // One that fails to start is reported where it ends, as every run is.
        if (report.isNextRunWaiting && !this.isClosing) {
          await this.startBoardRun(boardId, boardFolder, unreadSentences).catch(() => {});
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

  /** Stops the run going on the board, if any, and waits until it has ended. */
  async stopRun(boardId: string): Promise<void> {
    const run = this.runs.get(boardId);
    if (run !== undefined) await stopBoardRun(run);
  }

  /** Stops every run that is going, closes all warm provider sessions, and waits until each has ended; no run starts from now on. */
  async stopRuns(): Promise<void> {
    this.isClosing = true;
    await Promise.all([
      ...[...this.runs.values()].map(stopBoardRun),
      ...[...this.exportSyntheses.values()].map((synthesis) => synthesis.stop()),
    ]);
    await Promise.allSettled(this.agentPrograms.map((agentProgram) => agentProgram.close?.()));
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
    pinnedCardIds: readonly string[],
    instruction: string,
    signal?: AbortSignal,
  ): Promise<ExportSynthesisResult> {
    if (this.isClosing) throw new Error("The server is closing.");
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
      const choice = await readAgentProgramChoice(boardFolder, this.store.defaultAgentProgramChoice);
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

      let workFolder: string;
      try {
        workFolder = await ensureConfinedFolder(boardFolder, [WORK_FOLDER]);
      } catch (error) {
        if (error instanceof NotARealFolder) throw new ExportSynthesisSecurityError(error.message);
        throw error;
      }
      ephemeralFolder = await createEphemeralSynthesisWorkspace(boardFolder, workFolder, pinnedCardIds);
      const runLogFile = await createExportSynthesisLog(ephemeralFolder);
      if (isStopped) return { ok: false, reason: "Export narrative synthesis was cancelled." };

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
          () => {},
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
      return await readConfinedExportReport(ephemeralFolder);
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

  /** Closes any warm provider sessions held for `boardFolder` when no run is currently active on `boardId`. */
  async closeBoardSessionsIfIdle(boardId: string, boardFolder: string): Promise<void> {
    if (this.isRunning(boardId)) {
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
    if (boardRun.isStopRequested) return undefined;
    // Switching agent programs on a board tears down any idle warm session held by another agent program before starting the new one.
    await Promise.allSettled(
      this.agentPrograms
        .filter((candidate) => candidate !== agentProgram)
        .map((candidate) => candidate.closeBoardSession?.(boardFolder)),
    );
    if (boardRun.isStopRequested) return undefined;
    const instruction = createRunInstruction(name, model, new Date(boardRun.report.startedAt), boardRun.boardAtStart!, boardRun.lastFinishedRun, path.relative(boardFolder, runLogFile));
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
        interactionLogLines: boardRun.boardAtStart!.interactionLogLines,
      },
      reportProgress,
    );
  }

  /**
   * Writes the board's commands and brings the board's Python environment to the packages of its
   * computed cards (skipped while any background analysis is active on the board so `python/env` is
   * never destroyed under a working analysis). A failure of the trim does not stop the run: it becomes
   * a sentence of the run's end-of-run message, and the agent program installs what it needs. A stop
   * cancels the restoration without recording a failure.
   */
  private async prepareUv(boardId: string, boardRun: BoardRun, boardFolder: string, uv: string, reportProgress: (message: string) => void): Promise<void> {
    try {
      await this.python.writeCommands(boardFolder, uv, boardRun.stopping.signal);
    } catch (error) {
      if (boardRun.isStopRequested) return;
      throw error;
    }
    try {
      await this.python.trimForRun(
        boardFolder,
        await readShownCardRecords(boardFolder),
        boardRun.stopping.signal,
        () => this.hasActiveAnalyses(boardId),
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

async function stopBoardRun(boardRun: BoardRun): Promise<void> {
  boardRun.isStopRequested = true;
  boardRun.stopping.abort();
  // A run whose agent program did not start has already been reported where it ended.
  const run = await boardRun.agentRun.catch(() => undefined);
  await run?.stop();
  await boardRun.ended;
}

/** Makes one line of the end-of-run message, as "The run failed: no model offered." or, without a reason, "The run failed." */
function makeSentence(start: string, reason: string): string {
  const oneLineReason = reason.replace(/\s+/g, " ").trim();
  if (oneLineReason === "") return start + ".";
  return /[.!?]$/.test(oneLineReason) ? `${start}: ${oneLineReason}` : `${start}: ${oneLineReason}.`;
}

async function createEphemeralSynthesisWorkspace(
  boardFolder: string,
  workFolder: string,
  pinnedCardIds: readonly string[],
): Promise<string> {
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
      mkdir(path.join(ephemeralFolder, WORK_FOLDER), 0o700),
      mkdir(path.join(ephemeralFolder, RUN_LOGS_FOLDER), 0o700),
    ]);
    for (const cardId of pinnedCardIds) {
      if (!isValidCardId(cardId)) {
        throw new ExportSynthesisSecurityError(`Invalid pinned card id "${cardId}".`);
      }
      await copyConfinedFileForSynthesis(
        boardFolder,
        `${CARDS_FOLDER}/${cardId}.html`,
        [CARDS_FOLDER],
        path.join(ephemeralFolder, CARDS_FOLDER, `${cardId}.html`),
      );
      await copyConfinedFileForSynthesis(
        boardFolder,
        `${CARDS_FOLDER}/${cardId}.json`,
        [CARDS_FOLDER],
        path.join(ephemeralFolder, CARDS_FOLDER, `${cardId}.json`),
      );
    }
    const realBoard = await realpath(boardFolder);
    const profilePath = path.join(realBoard, INTEREST_PROFILE_FILE);
    const profileStats = await lstat(profilePath).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (profileStats !== undefined) {
      if (profileStats.isSymbolicLink() || !profileStats.isFile()) {
        throw new ExportSynthesisSecurityError(`Refused to copy ${INTEREST_PROFILE_FILE}: expected a regular file.`);
      }
      await copyConfinedFileForSynthesis(
        boardFolder,
        INTEREST_PROFILE_FILE,
        [],
        path.join(ephemeralFolder, INTEREST_PROFILE_FILE),
      );
    }
    return ephemeralFolder;
  } catch (error) {
    await removeEphemeralSynthesisWorkspace(ephemeralFolder).catch(() => {});
    throw error;
  }
}

async function copyConfinedFileForSynthesis(
  boardFolder: string,
  relativePath: string,
  expectedPrefixSegments: readonly string[],
  destinationPath: string,
): Promise<void> {
  const verified = await verifyConfinedPath(boardFolder, relativePath, expectedPrefixSegments);
  if (verified === undefined) {
    throw new ExportSynthesisSecurityError(`Refused to copy "${relativePath}" into synthesis workspace: missing or symlinked.`);
  }
  let srcHandle: Awaited<ReturnType<typeof open>> | undefined;
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    srcHandle = await open(verified, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await srcHandle.stat();
    if (!stats.isFile()) {
      throw new ExportSynthesisSecurityError(`Refused to copy "${relativePath}" into synthesis workspace: not a regular file.`);
    }
    dstHandle = await open(destinationPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const data = await srcHandle.readFile();
    await dstHandle.writeFile(data);
  } finally {
    await srcHandle?.close().catch(() => {});
    await dstHandle?.close().catch(() => {});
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
      if ((await realpath(runLogsFolder)) !== runLogsFolder || !(await handle.stat()).isFile()) {
        await handle.close();
        await unlink(candidate).catch(() => {});
        throw new ExportSynthesisSecurityError(`"${runLogsFolder}" could not be verified inside "${boardFolder}".`);
      }
      await handle.close();
      return candidate;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
      throw error;
    }
  }
}

async function readConfinedExportReport(boardFolder: string): Promise<ExportSynthesisResult> {
  const realBoardFolder = await realpath(boardFolder);
  const rawPath = path.join(realBoardFolder, WORK_FOLDER, EXPORT_REPORT_FILE);
  const rawStats = await lstat(rawPath).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rawStats === undefined) {
    return { ok: false, reason: `The active agent program finished without writing ${EXPORT_REPORT_WORK_PATH}.` };
  }
  if (rawStats.isSymbolicLink() || !rawStats.isFile()) {
    throw new ExportSynthesisSecurityError(`Refused to read ${EXPORT_REPORT_WORK_PATH}: it must be a regular file inside the board folder.`);
  }
  const verifiedPath = await verifyConfinedPath(boardFolder, EXPORT_REPORT_WORK_PATH, [WORK_FOLDER]);
  if (verifiedPath === undefined) {
    throw new ExportSynthesisSecurityError(`Refused to read ${EXPORT_REPORT_WORK_PATH}: path escapes the board folder.`);
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(verifiedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ExportSynthesisSecurityError(`Refused to read ${EXPORT_REPORT_WORK_PATH}: not a regular file.`);
    }
    if (stats.size > MAX_EXPORT_REPORT_BYTES) {
      return { ok: false, reason: `${EXPORT_REPORT_WORK_PATH} exceeded the 2 MiB size limit.` };
    }
    const text = (await handle.readFile("utf8")).replace(/\r\n?/g, "\n").trim();
    if (text === "") {
      return { ok: false, reason: `The active agent program wrote an empty ${EXPORT_REPORT_WORK_PATH}.` };
    }
    return { ok: true, markdown: text };
  } finally {
    await handle?.close().catch(() => {});
  }
}
