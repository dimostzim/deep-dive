// An agent program that writes fixed cards, so that the app and its tests run without a real one.

import { execFile } from "node:child_process";
import { appendFile, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  CARD_ORDER_FILE,
  cardFilePath,
  cardRecordPath,
  CARDS_FOLDER,
  CARDS_TO_BRING_BACK_FILE,
  countInterestProfileLines,
  FINDINGS_FILE,
  INTEREST_PROFILE_FILE,
  isValidCardId,
  JOBS_WORK_FOLDER,
  readLastFinishedRun,
  readPinnedAndThumbsUpCardIds,
  readPinnedCardIds,
  readPrompts,
  readQuestionAnswers,
  readRemakeRequests,
  readRemovedCardIds,
  readTargetedOutcomes,
  readThumbsDownReasons,
  readUserCardIds,
  SOURCES_FOLDER,
  STATED_LINE_PROPOSALS_FILE,
  UNREAD_SOURCES_FILE,
  verifyConfinedPath,
  WORK_FOLDER,
  writeConfinedFile,
  type FailedAnalysis,
  type UnreadSource,
} from "../server/board-store.ts";
import {
  formatMemoryFile,
  MAX_FINDINGS_LINES,
  MAX_INTEREST_PROFILE_LINES,
  parseMemoryFile,
  type MemoryLine,
  type StatedLineProposal,
} from "../shared/board-memory.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../server/figure-style.ts";
import {
  SPEC_FILE_EXTENSION,
  SPEC_RUN_LOGS_FOLDER,
  SPEC_RUN_OUTPUTS_FILE,
  SPEC_RUN_RESULTS_FOLDER,
  SPEC_RUN_SCRIPTS_FOLDER,
} from "../server/job-store.ts";
import { countPdfPages } from "../server/pdf-tools.ts";
import { BACKGROUND_COMMAND } from "../server/python-environment.ts";
import {
  EXPORT_DISCUSSION_PART,
  EXPORT_REPORT_FILE,
  EXPORT_REPORT_INSTRUCTION_HEADER,
  EXPORT_SUMMARY_PART,
  FINDINGS_REBUILD_INSTRUCTION_HEADER,
  FINDINGS_REBUILD_START,
  formatSourceIngestLabel,
  INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER,
  START_UP_ANSWERS_WORK_FOLDER,
  START_UP_QUESTIONS_INSTRUCTION_HEADER,
  TARGETED_RUN_INSTRUCTION_HEADER,
  TARGETED_RUN_OUTPUT_FILE,
  TARGETED_RUN_UNREAD_SOURCE_FILE,
  type ExportCardBrief,
  type ExportReportInstructionOptions,
  type ExportReportPart,
  type TargetedRunInstructionOptions,
} from "../server/run-instruction.ts";
import { isPdfFileName, type CardRecord } from "../shared/card-record.ts";
import { START_UP_QUESTIONS_FILE, type StartUpQuestion } from "../server/start-up-questions.ts";
import type { AgentModel, AgentProgram, AgentRun, ModelChoice, RunRequest } from "./agent-program.ts";

export interface FakeCard {
  id: string;
  html: string;
  /** A card written without a card record. */
  record: CardRecord | undefined;
}

/** A spec, as the fake agent program writes it in the board's jobs folder. */
export interface FakeSpec {
  id: string;
  text: string;
}

/** What a run of a spec does: the files it saves, the cards it makes, and whether it leaves a process running in the background. */
export interface FakeSpecRunWork {
  outputs: { file: string; text: string; description?: string }[];
  cards: FakeCard[];
  summary?: string;
  /** The outcome the run reports in its outputs file, "done" when not given; null writes no outputs file. */
  reportedOutcome?: "done" | "failed" | null;
  /**
   * Starts a process in a session of its own that sleeps until it is killed, as the board's background command starts
   * a script: its command line names the board's Python command, and it is recorded next to its log in the run folder.
   */
  startsBackgroundProcess?: boolean;
}

/** Awaited after each card file and each card record the fake agent program writes. */
export type FakePause = () => Promise<void>;

export const FAKE_AGENT_PROGRAM_NAME = "fake agent program";
export const FAKE_MODEL: AgentModel = { name: "fake-model", displayName: "Fake model", efforts: ["none"] };

export class FakeAgentProgram implements AgentProgram {
  readonly name: string;
  readonly defaultChoice: ModelChoice = { model: FAKE_MODEL.name, effort: "none" };
  /** The cards the next run writes. */
  cards: FakeCard[];
  /** The sources the next run reports it could not read, before it writes its cards. */
  unreadSources: UnreadSource[] = [];
  /** The removed cards the next run asks to bring back, after it writes its cards. */
  cardsBroughtBack: string[] = [];
  /** The card order the next run writes; when undefined, the ids of its cards in their order. */
  cardOrder: string[] | undefined;
  /** The analyses the next run reports as failed in the run's log, after it writes its cards. */
  failedAnalyses: FailedAnalysis[] = [];
  /** The specs the next board run writes in the jobs folder; one whose file exists is left as it is. */
  specs: FakeSpec[] = [];
  /** Optional custom Markdown (or callback) used when an export requests narrative report synthesis. */
  synthesizeExportReport?: (request: RunRequest) => Promise<string | undefined>;
  /** Replacement cards written when a `remake-card` request targets the keyed card id. */
  remakeCards: Record<string, FakeCard[]> = {};
  /** Optional cards written when a targeted `web-search` run executes; when undefined, synthesizes a paper PDF + online web resource pair. */
  webSearchCards: FakeCard[] | undefined;
  /** Optional cards written when a targeted `prompt` run executes; when undefined, synthesizes a focused response card. */
  promptCards: FakeCard[] | undefined;
  /** Optional cards written when a targeted `source-ingest` run executes, keyed by source file name (`null` skips making cards). */
  sourceIngestCards: Record<string, FakeCard[] | null> = {};
  /** What a run of the keyed spec does, its card ids taking the run's prefix; a spec not listed saves one described file and makes no card. */
  specRunWork: Record<string, FakeSpecRunWork> = {};
  /** The questions the next start-up questions run writes. */
  startUpQuestions: StartUpQuestion[] = [];
  /** Waited for by a board run told to read the start-up answers, as it examines the sources, before it reads them. */
  startUpAnswersPause: FakePause = async () => {};
  readonly pause: FakePause;

  /** `name`: another name lets a test have two agent programs. */
  constructor(
    cards: FakeCard[],
    pause: FakePause = async () => {},
    name = FAKE_AGENT_PROGRAM_NAME,
  ) {
    this.cards = cards;
    this.pause = pause;
    this.name = name;
  }

  async listModels(): Promise<AgentModel[]> {
    return [FAKE_MODEL];
  }

  /**
   * Rewrites the interest profile by adding, as a stated line of Open questions, each prompt in the lines of the log
   * of interactions that the interest profile learns from when it is not yet a line of it, a prompt about a card as
   * "<prompt> (about card <card id>)", each thumbs-down reason as a stated line of Out of scope, and each answer to a
   * question card as a stated line of Open questions that names the card and replaces the line of an earlier answer to it; an
   * interest profile update ends there. A board run told to read the start-up answers waits for `startUpAnswersPause` and then records the answers
   * it chooses its analyses with (see `chooseStartUpAnalyses`). A board run then reports the unread sources, writes every card file and card record,
   * pausing after each, asks to bring back the removed cards it is to bring back and pauses, reports the failed
   * analyses in the run's log, writes the card order, and adds a finding to the findings note for each computed or
   * insight card it wrote, or rebuilds the note from the cards when the instruction asks for a rebuild, as a run that
   * only rebuilds the note does. A card record names this agent program and the model of the run, as the run instruction
   * asks. A pinned direction card is left as it is, and the run writes its direction card beside it under a new
   * card id. A stop ends the run at once, also during a pause.
   */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const { cards, unreadSources, cardsBroughtBack, failedAnalyses, remakeCards, webSearchCards, promptCards, sourceIngestCards, specs, specRunWork } = this;
    const explicitOrder = this.cardOrder;
    let stopped = false;
    let endPause = () => {};
    const stopping = new Promise<void>((resolve) => (endPause = resolve));
    const pauseUntilStopped = async () => {
      await Promise.race([this.pause(), stopping]);
      return !stopped;
    };
    const done = (async () => {
      if (request.instruction.startsWith(EXPORT_REPORT_INSTRUCTION_HEADER)) {
        reportProgress("Synthesizing export narrative report");
        if (!(await pauseUntilStopped())) return;
        const markdown =
          this.synthesizeExportReport !== undefined
            ? await this.synthesizeExportReport(request)
            : buildFakeExportReport(request.instruction);
        if (stopped || markdown === undefined) return;
        await writeConfinedFile(request.boardFolder, [WORK_FOLDER], EXPORT_REPORT_FILE, markdown);
        return;
      }
      if (request.instruction.startsWith(START_UP_QUESTIONS_INSTRUCTION_HEADER)) {
        // Written without a pause, so that a test that holds the source ingests at a pause sees the questions.
        reportProgress("Reading the first page of each source");
        const outputPath = new RegExp(`(\\S+/${START_UP_QUESTIONS_FILE.replaceAll(".", "\\.")}),`).exec(request.instruction)?.[1];
        if (outputPath === undefined || stopped) return;
        await writeConfinedFile(request.boardFolder, path.dirname(outputPath).split("/"), path.basename(outputPath), JSON.stringify(this.startUpQuestions, null, 2) + "\n");
        return;
      }
      if (request.instruction.startsWith(TARGETED_RUN_INSTRUCTION_HEADER)) {
        await runFakeTargetedTask({
          request,
          agentProgram: this.name,
          remakeCards,
          webSearchCards,
          promptCards,
          sourceIngestCards,
          specRunWork,
          unreadSources,
          cardsBroughtBack,
          reportProgress,
          pauseUntilStopped,
        });
        return;
      }
      if (request.instruction.startsWith(FINDINGS_REBUILD_INSTRUCTION_HEADER)) {
        await rebuildFindings(request.boardFolder, reportProgress, request.memoryCandidatePaths?.findings);
        return;
      }
      const lastFinishedRun = await readLastFinishedRun(request.boardFolder);
      const earlierLines = lastFinishedRun?.interactionLogLines ?? 0;
      const upToLine = request.interactionLogLines!;
      await rewriteInterestProfile(
        request.boardFolder,
        countInterestProfileLines(lastFinishedRun, upToLine),
        upToLine,
        reportProgress,
        request.memoryCandidatePaths?.["interest-profile"],
      );
      if (request.instruction.startsWith(INTEREST_PROFILE_UPDATE_INSTRUCTION_HEADER)) return;
      const startUpAnswersFile = new RegExp(`${START_UP_ANSWERS_WORK_FOLDER}/\\S+?\\.json`).exec(request.instruction)?.[0];
      if (startUpAnswersFile !== undefined) {
        await Promise.race([this.startUpAnswersPause(), stopping]);
        if (stopped) return;
        await chooseStartUpAnalyses(request.boardFolder, startUpAnswersFile, request.runLogFile);
      }
      if (unreadSources.length > 0) {
        await writeFile(path.join(request.boardFolder, UNREAD_SOURCES_FILE), JSON.stringify(unreadSources, null, 2) + "\n");
      }
      const targetedOutcomes = await readTargetedOutcomes(request.boardFolder);
      const activeTargetedCardIdSet = new Set(request.activeTargetedCardIds ?? []);
      const allRemakes = await readRemakeRequests(request.boardFolder, 0, upToLine);
      const newRemakes = (await readRemakeRequests(request.boardFolder, earlierLines, upToLine)).filter((entry) => {
        if (activeTargetedCardIdSet.has(entry.cardId)) return false;
        const completed = targetedOutcomes.remakes[entry.cardId];
        return completed === undefined || entry.lineNumber > completed.lineNumber;
      });
      const removedCardIds = new Set(await readRemovedCardIds(request.boardFolder));
      const pinnedCardIds = new Set(await readPinnedCardIds(request.boardFolder));

      const latestRemakeFeedback = new Map<string, string>();
      for (const { cardId, feedback } of newRemakes) {
        if (!isValidCardId(cardId) || removedCardIds.has(cardId)) continue;
        latestRemakeFeedback.set(cardId, feedback);
      }
      const remakeReplacements = new Map<string, FakeCard[]>();
      for (const [cardId, feedback] of latestRemakeFeedback) {
        const existingHtmlPath = await verifyConfinedPath(request.boardFolder, `${CARDS_FOLDER}/${cardId}.html`, [CARDS_FOLDER]);
        const existingJsonPath = await verifyConfinedPath(request.boardFolder, `${CARDS_FOLDER}/${cardId}.json`, [CARDS_FOLDER]);
        if (existingHtmlPath === undefined || existingJsonPath === undefined) continue;
        let replacementList: FakeCard[];
        if (Object.prototype.hasOwnProperty.call(remakeCards, cardId)) {
          replacementList = remakeCards[cardId] ?? [];
        } else {
          replacementList = await buildFallbackRemakeCards(
            request.boardFolder,
            cardId,
            existingHtmlPath,
            existingJsonPath,
            feedback,
            this.name,
            request.model,
          );
        }
        if (replacementList.length === 0) continue;
        remakeReplacements.set(cardId, replacementList);
      }

      const cardFileExists = async (candidateId: string): Promise<boolean> => {
        if (!isValidCardId(candidateId)) return false;
        const verified = await verifyConfinedPath(request.boardFolder, `${CARDS_FOLDER}/${candidateId}.html`, [CARDS_FOLDER]);
        if (verified === undefined) return false;
        return stat(verified).then(
          (stats) => stats.isFile(),
          () => false,
        );
      };

      const previousRemakes = new Map<string, string[]>();
      for (const [cardId, outcome] of Object.entries(targetedOutcomes.remakes)) {
        if (remakeReplacements.has(cardId) || !isValidCardId(cardId)) continue;
        const existingIds: string[] = [];
        for (const outId of outcome.outputCardIds) {
          if (await cardFileExists(outId)) existingIds.push(outId);
        }
        if (existingIds.length > 0) previousRemakes.set(cardId, existingIds);
      }
      for (const { cardId } of allRemakes) {
        if (remakeReplacements.has(cardId) || previousRemakes.has(cardId) || !isValidCardId(cardId)) {
          continue;
        }
        const existingIds: string[] = [];
        if (Object.prototype.hasOwnProperty.call(remakeCards, cardId)) {
          for (const configured of remakeCards[cardId] ?? []) {
            if (await cardFileExists(configured.id)) existingIds.push(configured.id);
          }
        } else {
          const splitCandidates = [`${cardId}-part-1`, `${cardId}-part-2`];
          const existingSplits: string[] = [];
          for (const splitId of splitCandidates) {
            if (await cardFileExists(splitId)) existingSplits.push(splitId);
          }
          if (existingSplits.length > 0 && !(await cardFileExists(cardId))) {
            existingIds.push(...existingSplits);
          } else if (await cardFileExists(cardId)) {
            existingIds.push(cardId);
          }
        }
        if (existingIds.length > 0) previousRemakes.set(cardId, existingIds);
      }

      const allCards: FakeCard[] = [];
      const derivedOrder: string[] = [];
      const placedRemakes = new Set<string>();
      const remakeReplacementIds = new Set<string>();
      for (const replacementList of remakeReplacements.values()) {
        for (const replacement of replacementList) remakeReplacementIds.add(replacement.id);
      }

      // The original of a remake keeps its files and its place, and its remade cards go right after it.
      const placeRemade = (originalId: string, remade: FakeCard[]) => {
        if (!remade.some((remadeCard) => remadeCard.id === originalId)) derivedOrder.push(originalId);
        for (const remadeCard of remade) {
          allCards.push(remadeCard);
          derivedOrder.push(remadeCard.id);
        }
        placedRemakes.add(originalId);
      };
      for (const card of cards) {
        const remade = remakeReplacements.get(card.id);
        if (remade !== undefined) {
          placeRemade(card.id, remade);
          continue;
        }
        const previousRemadeIds = previousRemakes.get(card.id);
        if (previousRemadeIds !== undefined) {
          for (const remadeId of previousRemadeIds) {
            const chained = remakeReplacements.get(remadeId);
            if (chained !== undefined) {
              placeRemade(remadeId, chained);
            } else {
              derivedOrder.push(remadeId);
            }
          }
          continue;
        }
        if (remakeReplacementIds.has(card.id)) continue;
        if (card.record?.kind === "direction" && pinnedCardIds.has(card.id)) {
          // A pinned direction card stays as a snapshot; the current direction card goes beside it.
          const currentCard = { ...card, id: findUnpinnedCardId(card.id, pinnedCardIds) };
          allCards.push(currentCard);
          derivedOrder.push(card.id, currentCard.id);
          continue;
        }
        allCards.push(card);
        derivedOrder.push(card.id);
      }

      const extraReplacements: FakeCard[] = [];
      for (const [originalId, remade] of remakeReplacements) {
        if (placedRemakes.has(originalId)) continue;
        for (const remadeCard of remade) extraReplacements.push(remadeCard);
      }
      const cardsToWrite = [...extraReplacements, ...allCards];
      const order = explicitOrder ?? [...new Set([...extraReplacements.map((card) => card.id), ...derivedOrder])];

      for (const card of cardsToWrite) {
        if (!remakeReplacementIds.has(card.id)) {
          if (activeTargetedCardIdSet.has(card.id)) continue;
          const liveOutcomes = await readTargetedOutcomes(request.boardFolder);
          if ((liveOutcomes.remakes[card.id]?.outputCardIds.length ?? 0) > 0) continue;
        }
        reportProgress(`Writing card ${card.id}`);
        await writeFile(cardFilePath(request.boardFolder, card.id), card.html);
        if (!(await pauseUntilStopped())) return;
        if (card.record !== undefined) {
          const record = { ...card.record, agentProgram: this.name, model: request.model };
          await writeFile(cardRecordPath(request.boardFolder, card.id), JSON.stringify(record, null, 2) + "\n");
        }
        if (!(await pauseUntilStopped())) return;
      }
      for (const spec of specs) {
        const specFileName = spec.id + SPEC_FILE_EXTENSION;
        if ((await verifyConfinedPath(request.boardFolder, `${JOBS_WORK_FOLDER}/${specFileName}`)) !== undefined) continue;
        reportProgress(`Writing spec ${spec.id}`);
        await writeConfinedFile(request.boardFolder, JOBS_WORK_FOLDER.split("/"), specFileName, spec.text);
        if (!(await pauseUntilStopped())) return;
      }
      if (cardsBroughtBack.length > 0) {
        await bringBackCards(request.boardFolder, cardsBroughtBack);
        if (!(await pauseUntilStopped())) return;
      }
      for (const failedAnalysis of failedAnalyses) await appendFile(request.runLogFile, JSON.stringify(failedAnalysis) + "\n");
      const userCardIdSet = new Set(await readUserCardIds(request.boardFolder));
      const currentRemovedIds = new Set(await readRemovedCardIds(request.boardFolder));
      const latestOutcomes = await readTargetedOutcomes(request.boardFolder);
      const existingOrder = await readExistingCardOrder(request.boardFolder);
      const preservedUserCardIds = [
        ...existingOrder.filter((id) => userCardIdSet.has(id)),
        ...[...userCardIdSet].filter((id) => !existingOrder.includes(id)),
      ].filter((id) => !currentRemovedIds.has(id) && !order.includes(id));
      const webSearchIdSet = new Set(
        Object.values(latestOutcomes.webSearches).flatMap((outcome) => outcome.outputCardIds),
      );
      const promptCardIdSet = new Set(
        Object.values(latestOutcomes.prompts).flatMap((outcome) => outcome.outputCardIds),
      );
      const sourceIngestCardIdSet = new Set(
        Object.values(latestOutcomes.sourceIngests).flatMap((outcome) => outcome.outputCardIds),
      );
      const preservedTargetedIds: string[] = [];
      const targetedSet = new Set([...webSearchIdSet, ...promptCardIdSet, ...sourceIngestCardIdSet]);
      for (const id of [...existingOrder.filter((item) => targetedSet.has(item)), ...targetedSet]) {
        if (
          preservedTargetedIds.includes(id) ||
          preservedUserCardIds.includes(id) ||
          order.includes(id) ||
          currentRemovedIds.has(id)
        ) {
          continue;
        }
        if (await cardFileExists(id)) preservedTargetedIds.push(id);
      }
      const finalOrder = [...preservedUserCardIds, ...preservedTargetedIds, ...order];
      reportProgress("Writing the card order");
      await writeFile(path.join(request.boardFolder, CARD_ORDER_FILE), JSON.stringify(finalOrder, null, 2) + "\n");
      const resultCards = cardsToWrite.filter((card) => card.record?.kind === "computed" || card.record?.kind === "insight");
      if (request.instruction.includes(FINDINGS_REBUILD_START)) await rebuildFindings(request.boardFolder, reportProgress, request.memoryCandidatePaths?.findings);
      else await addFindings(request.boardFolder, resultCards, reportProgress, request.memoryCandidatePaths?.findings);
    })();
    return {
      done,
      stop: async () => {
        stopped = true;
        endPause();
        // A failed run is reported by `done`.
        await done.catch(() => {});
      },
    };
  }
}

/** Executes a focused targeted run (remake-card, web-search, prompt, source-ingest, or spec) without touching card-order.json or interest-profile.md. */
async function runFakeTargetedTask(options: {
  request: RunRequest;
  agentProgram: string;
  remakeCards: Record<string, FakeCard[]>;
  webSearchCards: FakeCard[] | undefined;
  promptCards: FakeCard[] | undefined;
  sourceIngestCards: Record<string, FakeCard[] | null>;
  specRunWork: Record<string, FakeSpecRunWork>;
  unreadSources: UnreadSource[];
  cardsBroughtBack: string[];
  reportProgress: (message: string) => void;
  pauseUntilStopped: () => Promise<boolean>;
}): Promise<void> {
  const {
    request,
    agentProgram,
    remakeCards,
    webSearchCards,
    promptCards,
    sourceIngestCards,
    specRunWork,
    unreadSources,
    cardsBroughtBack,
    reportProgress,
    pauseUntilStopped,
  } = options;
  const match = /# Targeted task \(JSON\)\n```json\n([\s\S]*?)\n```/.exec(request.instruction);
  if (match?.[1] === undefined) return;
  let task: TargetedRunInstructionOptions;
  try {
    task = JSON.parse(match[1]) as TargetedRunInstructionOptions;
  } catch {
    return;
  }
  const writeManifest = async (cardIds: string[]) => {
    await writeConfinedFile(
      request.boardFolder,
      [WORK_FOLDER, "targeted-runs", task.runId],
      TARGETED_RUN_OUTPUT_FILE,
      JSON.stringify(cardIds, null, 2) + "\n",
    );
  };
  const removedCardIds = new Set(await readRemovedCardIds(request.boardFolder));

  if (task.kind === "remake-card") {
    const { targetCardId, feedback } = task;
    reportProgress(`Remaking card ${targetCardId}`);
    if (!(await pauseUntilStopped())) return;
    if (!isValidCardId(targetCardId) || removedCardIds.has(targetCardId)) {
      await writeManifest([]);
      return;
    }
    const existingHtmlPath = await verifyConfinedPath(request.boardFolder, `${CARDS_FOLDER}/${targetCardId}.html`, [CARDS_FOLDER]);
    const existingJsonPath = await verifyConfinedPath(request.boardFolder, `${CARDS_FOLDER}/${targetCardId}.json`, [CARDS_FOLDER]);
    if (existingHtmlPath === undefined || existingJsonPath === undefined) {
      await writeManifest([]);
      return;
    }
    const replacementList = Object.prototype.hasOwnProperty.call(remakeCards, targetCardId)
      ? (remakeCards[targetCardId] ?? [])
      : await buildFallbackRemakeCards(
          request.boardFolder,
          targetCardId,
          existingHtmlPath,
          existingJsonPath,
          feedback,
          agentProgram,
          request.model,
        );
    if (replacementList.length === 0) {
      await writeManifest([]);
      return;
    }
    for (const replacement of replacementList) {
      reportProgress(`Writing card ${replacement.id}`);
      await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${replacement.id}.html`, replacement.html);
      if (!(await pauseUntilStopped())) return;
      if (replacement.record !== undefined) {
        const record = { ...replacement.record, agentProgram, model: request.model };
        await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${replacement.id}.json`, JSON.stringify(record, null, 2) + "\n");
      }
      if (!(await pauseUntilStopped())) return;
    }
    await writeManifest(replacementList.map((card) => card.id));
    return;
  }

  if (task.kind === "prompt") {
    reportProgress(`Answering prompt: ${task.promptText.slice(0, 48)}`);
    if (!(await pauseUntilStopped())) return;
    const cardsToWrite =
      promptCards !== undefined
        ? promptCards
        : await buildFallbackPromptCards(request.boardFolder, task.runId, task.promptText, task.targetCardId, agentProgram, request.model);
    const writtenIds: string[] = [];
    for (const card of cardsToWrite) {
      reportProgress(`Writing card ${card.id}`);
      await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${card.id}.html`, card.html);
      if (!(await pauseUntilStopped())) return;
      if (card.record !== undefined) {
        const record = { ...card.record, agentProgram, model: request.model };
        await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${card.id}.json`, JSON.stringify(record, null, 2) + "\n");
      }
      writtenIds.push(card.id);
      if (!(await pauseUntilStopped())) return;
    }
    if (cardsBroughtBack.length > 0) {
      await bringBackCards(request.boardFolder, cardsBroughtBack);
      for (const id of cardsBroughtBack) {
        if (!writtenIds.includes(id)) writtenIds.push(id);
      }
      if (!(await pauseUntilStopped())) return;
    }
    await writeManifest(writtenIds);
    return;
  }

  if (task.kind === "source-ingest") {
    reportProgress(formatSourceIngestLabel(task.sourceName));
    if (!(await pauseUntilStopped())) return;
    const unreadEntry = unreadSources.find((entry) => entry.source === task.sourceName);
    if (unreadEntry !== undefined) {
      await writeConfinedFile(
        request.boardFolder,
        [WORK_FOLDER, "targeted-runs", task.runId],
        TARGETED_RUN_UNREAD_SOURCE_FILE,
        JSON.stringify({ source: unreadEntry.source, reason: unreadEntry.reason }, null, 2) + "\n",
      );
      await writeManifest([]);
      return;
    }
    const cardsToWrite = Object.prototype.hasOwnProperty.call(sourceIngestCards, task.sourceName)
      ? (sourceIngestCards[task.sourceName] ?? [])
      : await buildFallbackSourceIngestCards(
          request.boardFolder,
          task.cardIdPrefix,
          task.sourceName,
          agentProgram,
          request.model,
        );
    const writtenIds: string[] = [];
    for (const card of cardsToWrite) {
      reportProgress(`Writing card ${card.id}`);
      await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${card.id}.html`, card.html);
      if (!(await pauseUntilStopped())) return;
      if (card.record !== undefined) {
        const record = { ...card.record, agentProgram, model: request.model };
        await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${card.id}.json`, JSON.stringify(record, null, 2) + "\n");
      }
      writtenIds.push(card.id);
      if (!(await pauseUntilStopped())) return;
    }
    await writeManifest(writtenIds);
    return;
  }

  if (task.kind === "spec") {
    const work: FakeSpecRunWork = (Object.hasOwn(specRunWork, task.specId) ? specRunWork[task.specId] : undefined) ?? {
      outputs: [{ file: "summary.csv", text: "measure,value\nlag_h,1.5\n", description: "The fitted lag phase." }],
      cards: [],
      summary: "The fake agent program saved one table.",
    };
    reportProgress(`Carrying out spec ${task.specId}`);
    const runSegments = task.runFolder.split("/");
    if (task.estimateOutOfDate) {
      const specText = await readFile(path.join(request.boardFolder, task.specFile), "utf8");
      await writeConfinedFile(request.boardFolder, JOBS_WORK_FOLDER.split("/"), task.specId + SPEC_FILE_EXTENSION, specText.replace(/(## Estimate\n)[^\n#]*/, "$1about 5-10 min"));
    }
    await writeConfinedFile(request.boardFolder, [...runSegments, SPEC_RUN_SCRIPTS_FOLDER], "analysis.py", 'print("fake analysis")\n');
    if (work.startsBackgroundProcess) {
      await writeConfinedFile(
        request.boardFolder,
        [...runSegments, SPEC_RUN_SCRIPTS_FOLDER],
        "sleep.py",
        'import subprocess, sys\nsys.exit(subprocess.call(["sleep", "600"]))\n',
      );
      await promisify(execFile)(
        path.join(request.boardFolder, BACKGROUND_COMMAND),
        [`${task.runFolder}/${SPEC_RUN_LOGS_FOLDER}/sleep.log`, `${task.runFolder}/${SPEC_RUN_SCRIPTS_FOLDER}/sleep.py`],
        { cwd: request.boardFolder },
      );
    }
    if (!(await pauseUntilStopped())) return;
    for (const output of work.outputs) {
      await writeConfinedFile(request.boardFolder, [...runSegments, SPEC_RUN_RESULTS_FOLDER], output.file, output.text);
    }
    const writtenIds: string[] = [];
    for (const card of work.cards) {
      const cardId = task.cardIdPrefix + card.id;
      reportProgress(`Writing card ${cardId}`);
      await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${cardId}.html`, card.html);
      if (card.record !== undefined) {
        const record = { ...card.record, agentProgram, model: request.model };
        await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${cardId}.json`, JSON.stringify(record, null, 2) + "\n");
      }
      writtenIds.push(cardId);
      if (!(await pauseUntilStopped())) return;
    }
    const reported = {
      outcome: work.reportedOutcome ?? "done",
      summary: work.summary,
      outputs: work.outputs.map((output) => ({
        file: `${SPEC_RUN_RESULTS_FOLDER}/${output.file}`,
        description: output.description,
        scripts: [`${SPEC_RUN_SCRIPTS_FOLDER}/analysis.py`],
      })),
    };
    if (work.reportedOutcome !== null) await writeConfinedFile(request.boardFolder, runSegments, SPEC_RUN_OUTPUTS_FILE, JSON.stringify(reported, null, 2) + "\n");
    await writeManifest(writtenIds);
    return;
  }

  const queryText = task.query?.trim();
  reportProgress(
    queryText !== undefined && queryText !== ""
      ? `Searching the web for "${queryText}"`
      : "Searching the web for related papers & resources",
  );
  if (!(await pauseUntilStopped())) return;
  const cardsToWrite =
    webSearchCards !== undefined
      ? webSearchCards
      : await buildFallbackWebSearchCards(request.boardFolder, queryText, agentProgram, request.model);
  const writtenIds: string[] = [];
  for (const card of cardsToWrite) {
    reportProgress(`Writing card ${card.id}`);
    await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${card.id}.html`, card.html);
    if (!(await pauseUntilStopped())) return;
    if (card.record !== undefined) {
      const record = { ...card.record, agentProgram, model: request.model };
      await writeConfinedFile(request.boardFolder, [CARDS_FOLDER], `${card.id}.json`, JSON.stringify(record, null, 2) + "\n");
    }
    writtenIds.push(card.id);
    if (!(await pauseUntilStopped())) return;
  }
  await writeManifest(writtenIds);
}

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Synthesizes one focused, card-checker-valid card with the run-scoped `s-<6hex>-` prefix for a `source-ingest` worker. */
async function buildFallbackSourceIngestCards(
  boardFolder: string,
  cardIdPrefix: string,
  sourceName: string,
  agentProgram: string,
  model: string,
): Promise<FakeCard[]> {
  const existing = new Set(
    (await readdir(path.join(boardFolder, CARDS_FOLDER)).catch(() => []))
      .filter((name) => name.endsWith(".html"))
      .map((name) => name.slice(0, -".html".length)),
  );
  const slug =
    sourceName
      .replace(/\.[^.]+$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20) || "source";
  let cardId = `${cardIdPrefix}${slug}`;
  if (existing.has(cardId)) {
    for (let n = 2; ; n++) {
      const candidate = `${cardIdPrefix}${slug}-${n}`;
      if (!existing.has(candidate)) {
        cardId = candidate;
        break;
      }
    }
  }
  const escapeHtml = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const today = formatLocalDate(new Date());

  if (isPdfFileName(sourceName)) {
    const pages = await countPdfPages(path.join(boardFolder, SOURCES_FOLDER, sourceName)).catch(() => undefined);
    const title = `Figure 1 from ${sourceName}`;
    const summary = `Key figure extracted from ${sourceName}.`;
    if (pages !== undefined && pages >= 1) {
      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="2">
<title>${escapeHtml(title)}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure"><img src="${TINY_PNG_DATA_URL}" alt="${escapeHtml(title)}"></div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(summary)}</p>
</body>
</html>
`;
      return [
        {
          id: cardId,
          html,
          record: {
            kind: "extracted",
            agentProgram,
            model,
            date: today,
            source: sourceName,
            page: 1,
            figure: "Figure 1",
            followUpQuestion: `How does ${sourceName} compare with the other sources on this board?`,
          },
        },
      ];
    }
    const svg = buildStyledSvg(
      1,
      150,
      title,
      `<rect x="16" y="20" width="96" height="22" rx="11" fill="${WONG_PALETTE.sky_blue}" fill-opacity="0.22"/><text x="64" y="35" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" fill="#000000">SOURCE PDF</text><text x="16" y="72" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" fill="#000000">${escapeHtml(sourceName.slice(0, 34))}</text>`,
    );
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="1">
<title>${escapeHtml(title)}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure">${svg}</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(summary)}</p>
</body>
</html>
`;
    return [
      {
        id: cardId,
        html,
        record: {
          kind: "suggestion",
          agentProgram,
          model,
          date: today,
          reason: summary,
          link: `https://example.org/sources/${slug}`,
          followUpQuestion: `How does ${sourceName} compare with the other sources on this board?`,
        },
      },
    ];
  }

  const title = `Summary of ${sourceName}`;
  const summary = `Key measurements computed from ${sourceName}.`;
  const svg = buildStyledSvg(
    1,
    200,
    title,
    `<path class="axis" d="M 48 16 V 156 H 284"/>
<line class="tick" x1="44" y1="156" x2="48" y2="156"/><text class="tick-label" x="40" y="160" text-anchor="end">0</text>
<line class="tick" x1="44" y1="36" x2="48" y2="36"/><text class="tick-label" x="40" y="40" text-anchor="end">1</text>
<text class="axis-label" x="166" y="186" text-anchor="middle">${escapeHtml(sourceName.slice(0, 28))}</text>
<rect x="116" y="52" width="100" height="104" fill="${WONG_PALETTE.blue}" data-tip="${escapeHtml(summary)}"/>`,
  );
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="1">
<title>${escapeHtml(title)}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure">${svg}</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(summary)}</p>
</body>
</html>
`;
  return [
    {
      id: cardId,
      html,
      record: {
        kind: "computed",
        agentProgram,
        model,
        date: today,
        code: `# Computed summary of ${sourceName}\n`,
        inputFiles: [sourceName],
        packageVersions: { python: "3.12.0" },
        followUpQuestion: `What patterns emerge when comparing ${sourceName} with the other board sources?`,
      },
    },
  ];
}

/** Synthesizes one focused response card for a targeted prompt run. */
async function buildFallbackPromptCards(
  boardFolder: string,
  runId: string,
  promptText: string,
  targetCardId: string | undefined,
  agentProgram: string,
  model: string,
): Promise<FakeCard[]> {
  const existing = new Set(
    (await readdir(path.join(boardFolder, CARDS_FOLDER)).catch(() => []))
      .filter((name) => name.endsWith(".html"))
      .map((name) => name.slice(0, -".html".length)),
  );
  const runSuffix = runId.replace(/^tr-/, "").slice(0, 6);
  const slug =
    promptText
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20) || "answer";
  let cardId = `prompt-${runSuffix}-${slug}`;
  if (existing.has(cardId)) {
    for (let n = 2; ; n++) {
      const candidate = `prompt-${runSuffix}-${slug}-${n}`;
      if (!existing.has(candidate)) {
        cardId = candidate;
        break;
      }
    }
  }
  const escapeHtml = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);
  const title = truncate(promptText.trim(), 56);
  const summary =
    targetCardId !== undefined
      ? `Focused response about card "${targetCardId}" addressing: ${truncate(promptText.trim(), 120)}.`
      : `Focused response addressing: ${truncate(promptText.trim(), 120)}.`;
  const svg = buildStyledSvg(
    1,
    150,
    title,
    `<rect x="16" y="20" width="96" height="22" rx="11" fill="${WONG_PALETTE.sky_blue}" fill-opacity="0.22"/><text x="64" y="35" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" fill="#000000">PROMPT RESULT</text><text x="16" y="72" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" fill="#000000">${escapeHtml(truncate(title, 36))}</text><text x="16" y="96" font-family="Arial, Helvetica, sans-serif" font-size="11" fill="#000000">${escapeHtml(targetCardId !== undefined ? `Follow-up on ${targetCardId}` : "Synthesized from board sources")}</text>`,
  );
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="1">
<title>${escapeHtml(title)}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure">${svg}</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(summary)}</p>
</body>
</html>
`;
  const restsOn = targetCardId !== undefined && existing.has(targetCardId) ? [targetCardId] : [...existing].slice(0, 1);
  return [
    {
      id: cardId,
      html,
      record:
        restsOn.length > 0
          ? {
              kind: "insight",
              agentProgram,
              model,
              date: formatLocalDate(new Date()),
              restsOn,
              reasoning: summary,
              followUpQuestion: `What should we check next about "${truncate(promptText.trim(), 48)}"?`,
            }
          : {
              kind: "suggestion",
              agentProgram,
              model,
              date: formatLocalDate(new Date()),
              reason: summary,
              link: "https://example.org/prompt-reference",
              followUpQuestion: `What should we check next about "${truncate(promptText.trim(), 48)}"?`,
            },
    },
  ];
}

/** Synthesizes one open-access paper suggestion card and one non-PDF online resource suggestion card for a targeted web search. */
async function buildFallbackWebSearchCards(
  boardFolder: string,
  query: string | undefined,
  agentProgram: string,
  model: string,
): Promise<FakeCard[]> {
  const existing = new Set(
    (await readdir(path.join(boardFolder, CARDS_FOLDER)).catch(() => []))
      .filter((name) => name.endsWith(".html"))
      .map((name) => name.slice(0, -".html".length)),
  );
  const pickUniqueId = (base: string): string => {
    if (!existing.has(base)) {
      existing.add(base);
      return base;
    }
    for (let n = 2; ; n++) {
      const candidate = `${base}-${n}`;
      if (!existing.has(candidate)) {
        existing.add(candidate);
        return candidate;
      }
    }
  };
  const escapeHtml = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const slug =
    (query ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "related";
  const topicLabel = query !== undefined && query !== "" ? query : "board sources & interest profile";

  const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

  const paperId = pickUniqueId(`web-paper-${slug}`);
  const paperTitle = query ? `Open-access preprint: ${query}` : "Related open-access preprint";
  const paperSummary = `Recent open-access preprint matched to ${topicLabel}, with benchmark comparisons not yet in this board's sources.`;
  const paperSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 132" width="320" height="132" role="img" aria-label="Open-access paper suggestion">
<rect width="320" height="132" rx="8" fill="#ffffff"/>
<rect x="16" y="16" width="96" height="22" rx="11" fill="#e6f2fa"/>
<text x="64" y="31" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" fill="#0072b2">PREPRINT PDF</text>
<text x="16" y="64" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" fill="#000000">${escapeHtml(truncate(paperTitle, 38))}</text>
<text x="16" y="86" font-family="Arial, Helvetica, sans-serif" font-size="11" fill="#444444">bioRxiv / arXiv open-access PDF</text>
<line x1="16" y1="104" x2="304" y2="104" stroke="#e5e7eb" stroke-width="1"/>
<text x="16" y="120" font-family="Arial, Helvetica, sans-serif" font-size="10.5" fill="#555555">Query: ${escapeHtml(truncate(topicLabel, 42))}</text>
</svg>`;

  const resourceId = pickUniqueId(`web-resource-${slug}`);
  const resourceTitle = query ? `Benchmark repository: ${query}` : "Public benchmark & dataset repository";
  const resourceSummary = `Public GitHub repository and dataset documentation relevant to ${topicLabel}, ready to save as a web snapshot.`;
  const resourceSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 132" width="320" height="132" role="img" aria-label="Online resource suggestion">
<rect width="320" height="132" rx="8" fill="#ffffff"/>
<rect x="16" y="16" width="112" height="22" rx="11" fill="#e6f6f0"/>
<text x="72" y="31" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="11" font-weight="700" fill="#009e73">GITHUB / DATASET</text>
<text x="16" y="64" font-family="Arial, Helvetica, sans-serif" font-size="13" font-weight="700" fill="#000000">${escapeHtml(truncate(resourceTitle, 38))}</text>
<text x="16" y="86" font-family="Arial, Helvetica, sans-serif" font-size="11" fill="#444444">Public benchmark scripts &amp; documentation</text>
<line x1="16" y1="104" x2="304" y2="104" stroke="#e5e7eb" stroke-width="1"/>
<text x="16" y="120" font-family="Arial, Helvetica, sans-serif" font-size="10.5" fill="#555555">Query: ${escapeHtml(truncate(topicLabel, 42))}</text>
</svg>`;

  const buildCardHtml = (title: string, summary: string, svg: string) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="1">
<title>${escapeHtml(title)}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure">${svg}</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(summary)}</p>
</body>
</html>
`;

  const today = formatLocalDate(new Date());
  return [
    {
      id: paperId,
      html: buildCardHtml(paperTitle, paperSummary, paperSvg),
      record: {
        kind: "suggestion",
        agentProgram,
        model,
        date: today,
        reason: `Open-access preprint relevant to ${topicLabel}.`,
        link: `https://arxiv.org/pdf/2501.${slug}.pdf`,
        followUpQuestion: `How do the results of ${paperTitle} compare with the current board sources?`,
      },
    },
    {
      id: resourceId,
      html: buildCardHtml(resourceTitle, resourceSummary, resourceSvg),
      record: {
        kind: "suggestion",
        agentProgram,
        model,
        date: today,
        reason: `Public GitHub benchmark repository and dataset page relevant to ${topicLabel}.`,
        link: `https://github.com/example-lab/${slug}-benchmarks`,
        followUpQuestion: `Which benchmark datasets from ${resourceTitle} should be brought into this board?`,
      },
    },
  ];
}

function formatLocalDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

/** Synthesizes a deterministic narrative Markdown report from the JSON context in an export report instruction. */
function buildFakeExportReport(instruction: string): string {
  const match = /```json\n([\s\S]*?)\n```/.exec(instruction);
  let parsed: Partial<ExportReportInstructionOptions> | undefined;
  if (match?.[1] !== undefined) {
    try {
      parsed = JSON.parse(match[1]) as Partial<ExportReportInstructionOptions>;
    } catch {
      parsed = undefined;
    }
  }
  const reportTitle = typeof parsed?.reportTitle === "string" && parsed.reportTitle.trim() !== "" ? parsed.reportTitle.trim() : "Pinned Cards Report";
  const cards = Array.isArray(parsed?.pinnedCards) ? parsed.pinnedCards : [];
  if (Array.isArray(parsed?.parts)) return buildFakeFindingsReportParts(parsed.parts, cards);
  const findings =
    cards.length === 0
      ? "- No pinned cards were provided for synthesis."
      : cards
          .map((card) => {
            const detail = card.summary.trim() !== "" ? card.summary.trim() : card.lineOfOrigin;
            const figureRef = card.figures[0] !== undefined ? ` (see \`${card.figures[0]}\`)` : "";
            return `- **${card.title}** (\`${card.id}\`, ${card.kind}): ${detail}${figureRef}`;
          })
          .join("\n");
  const notesLine =
    typeof parsed?.notes === "string" && parsed.notes.trim() !== ""
      ? `\n\nContext from user notes: ${parsed.notes.trim()}`
      : "";
  return `## Executive Summary

This narrative synthesizes ${cards.length} pinned ${cards.length === 1 ? "card" : "cards"} from **${reportTitle}**.${notesLine}

## Key Findings

${findings}

## Connections and Limitations

Findings are grounded strictly in the pinned cards and their referenced source files. See the provenance appendix below for complete card details, scripts, and package versions.
`;
}

/** The text of each part of a report built from the findings note, under the part's heading. */
function buildFakeFindingsReportParts(parts: readonly ExportReportPart[], pinnedCards: readonly ExportCardBrief[]): string {
  const nameCard = (cardId: string) => {
    const figureNumber = pinnedCards.find((card) => card.id === cardId)?.figureNumber;
    return figureNumber === undefined ? `\`${cardId}\`` : `Figure ${figureNumber}`;
  };
  return parts
    .map(({ heading, finding, cards }) => {
      if (heading === EXPORT_SUMMARY_PART) {
        return `## ${heading}\n\nThe ${pinnedCards.length} pinned ${pinnedCards.length === 1 ? "card" : "cards"} support ${parts.length - 2} ${parts.length === 3 ? "finding" : "findings"}.\n`;
      }
      if (heading === EXPORT_DISCUSSION_PART) return `## ${heading}\n\nThe findings rest only on the pinned cards.\n`;
      return `## ${heading}\n\n${finding ?? ""} ${(cards ?? []).map(nameCard).join(", ")} shows it.\n`;
    })
    .join("\n");
}

/** Asks the app to bring the removed cards back, writing the file under a temporary name first, as the run instruction asks. */
async function bringBackCards(boardFolder: string, cardIds: string[]): Promise<void> {
  const cardsToBringBackPath = path.join(boardFolder, CARDS_TO_BRING_BACK_FILE);
  await writeFile(cardsToBringBackPath + ".tmp", JSON.stringify(cardIds) + "\n");
  await rename(cardsToBringBackPath + ".tmp", cardsToBringBackPath);
}

/** Returns the first of "<cardId>-2", "<cardId>-3", … that is not pinned. */
function findUnpinnedCardId(cardId: string, pinnedCardIds: ReadonlySet<string>): string {
  for (let suffix = 2; ; suffix++) {
    const candidate = `${cardId}-${suffix}`;
    if (!pinnedCardIds.has(candidate)) return candidate;
  }
}

async function readExistingCardOrder(boardFolder: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await readFile(path.join(boardFolder, CARD_ORDER_FILE), "utf8")) as unknown;
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

async function rewriteInterestProfile(
  boardFolder: string,
  learnedLines: number,
  upToLine: number,
  reportProgress: (message: string) => void,
  targetPath?: string,
): Promise<void> {
  const profilePath = path.join(boardFolder, INTEREST_PROFILE_FILE);
  // A missing interest profile is empty, as the board store reads it.
  const profile = await readFile(profilePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  // The lines of an old free-text interest profile become stated open questions.
  const parsedLines = parseMemoryFile("interest-profile", profile).lines.map((line) => (line.section === undefined ? { ...line, section: "Open questions" } : line));
  // The last answer to each question card; its line, which names the card, replaces the line of an earlier answer to it.
  const lastAnswers = new Map((await readQuestionAnswers(boardFolder, learnedLines, upToLine)).map(({ cardId, question, answer }) => [cardId, { question, answer }]));
  const answerLines = [...lastAnswers].map(([cardId, { question, answer }]) => ({
    ...makeStatedLine("Open questions", `Answer to "${question}": ${answer} (question: ${cardId})`),
    questionId: cardId,
  }));
  const isReplacedAnswer = (line: MemoryLine) =>
    line.questionId !== undefined && lastAnswers.has(line.questionId) && !answerLines.some(({ text }) => text === line.text);
  let lines = parsedLines.filter((line) => !isReplacedAnswer(line));
  const texts = new Set(lines.map((line) => line.text));
  const statedTexts = new Set(lines.filter((line) => line.isStated).map((line) => line.text));
  const proposals: Pick<StatedLineProposal, "statedLine" | "newText" | "reason" | "waitingLine">[] = [];
  const promptLines: MemoryLine[] = [];
  for (const { text, cardId } of await readPrompts(boardFolder, learnedLines, upToLine)) {
    // A prompt such as `Study the lag phase instead of "Study the exponential phase."` contradicts that stated line.
    const contradiction = /^(.+?)\s+instead of\s+"(.+)"$/.exec(text);
    if (contradiction !== null && statedTexts.has(contradiction[2]!)) {
      proposals.push({ statedLine: contradiction[2]!, newText: contradiction[1]!, reason: `The later prompt "${text}" contradicts it.` });
    } else {
      promptLines.push(makeStatedLine("Open questions", cardId === undefined ? text : `${text} (about card ${cardId})`));
    }
  }
  const thumbsDownLines = (await readThumbsDownReasons(boardFolder, learnedLines, upToLine))
    .filter(({ acrossBoard }) => acrossBoard)
    .map(({ reason }) => makeStatedLine("Out of scope", reason));
  const newLines: MemoryLine[] = [];
  for (const line of [...promptLines, ...thumbsDownLines, ...answerLines]) {
    if (texts.has(line.text)) continue;
    texts.add(line.text);
    newLines.push(line);
  }
  const goal: MemoryLine[] = lines.some((line) => line.section === "Goal")
    ? []
    : [{ ...makeStatedLine("Goal", "Find what the sources show about the questions below."), isStated: false }];
  // A full profile drops its inferred open questions and lines out of scope first; a new stated line that still has no
  // room waits in a proposal to retire the oldest stated line of its section.
  const isInCappedGroup = (line: MemoryLine) => line.section !== "How to show results";
  const countInCappedGroup = () => [...goal, ...lines, ...newLines].filter(isInCappedGroup).length;
  while (newLines.length > 0 && countInCappedGroup() > MAX_INTEREST_PROFILE_LINES) {
    const inferredLine = lines.find((line) => !line.isStated && isInCappedGroup(line) && line.section !== "Goal");
    if (inferredLine !== undefined) {
      lines = lines.filter((line) => line !== inferredLine);
      continue;
    }
    const waitingLine = newLines.pop()!;
    const retiredLine = lines.find(
      (line) => line.isStated && line.section === waitingLine.section && !proposals.some((proposal) => proposal.statedLine === line.text),
    );
    if (retiredLine !== undefined) {
      proposals.push({
        statedLine: retiredLine.text,
        reason: "The profile is full, and it is the oldest stated line of its section.",
        waitingLine: { section: waitingLine.section!, text: waitingLine.text },
      });
    }
  }
  if (targetPath !== undefined && proposals.length > 0) {
    await writeFile(path.join(path.dirname(targetPath), STATED_LINE_PROPOSALS_FILE), JSON.stringify(proposals, null, 2) + "\n");
  }
  if (newLines.length === 0) return;
  reportProgress("Rewriting the interest profile");
  await writeFile(targetPath ?? profilePath, formatMemoryFile("interest-profile", [...goal, ...lines, ...newLines]));
}

/** Adds a finding to the findings note for each card that no finding names yet, while the note has room. */
async function addFindings(
  boardFolder: string,
  cards: readonly FakeCard[],
  reportProgress: (message: string) => void,
  targetPath?: string,
): Promise<void> {
  const lines = await readFindingsLines(boardFolder);
  const namedCardIds = new Set(lines.flatMap((line) => line.cardIds));
  const newLines = cards
    .filter((card) => !namedCardIds.has(card.id))
    .map((card) => makeFinding(card))
    .slice(0, Math.max(0, MAX_FINDINGS_LINES - lines.length));
  if (newLines.length === 0) return;
  reportProgress("Rewriting the findings note");
  await writeFile(targetPath ?? path.join(boardFolder, FINDINGS_FILE), formatMemoryFile("findings", [...lines, ...newLines]));
}

/**
 * Rebuilds the findings note from the cards: keeps its stated lines, then writes a finding for each computed or insight
 * card on the board that no stated line names, pinned cards first, then cards with a thumbs up, then the rest in the
 * card order, until the note is full. A finding on a card that a disputed finding named is disputed.
 */
/** The spec in which a board run that reads the start-up answers records the answer it chose its analyses with for each start-up question. */
export const START_UP_ANALYSES_SPEC_ID = "start-up-analyses";

/**
 * Reads the start-up answers file once and writes the spec START_UP_ANALYSES_SPEC_ID with one line per question: the
 * user's answer, marked stated, or else the recommended answer, marked inferred; it writes no spec when there are no
 * questions. Then appends the file's revision to the run's log.
 */
async function chooseStartUpAnalyses(boardFolder: string, startUpAnswersFile: string, runLogFile: string): Promise<void> {
  const snapshot = JSON.parse(await readFile(path.join(boardFolder, startUpAnswersFile), "utf8")) as {
    revision: number;
    questions: { question: string; recommendedAnswer: string; answer?: string }[];
  };
  if (snapshot.questions.length > 0) {
    const lines = snapshot.questions.map(({ question, recommendedAnswer, answer }) =>
      answer === undefined ? `- ${question}: ${recommendedAnswer} (inferred)` : `- ${question}: ${answer} (stated)`,
    );
    const text = `# Analyses chosen with the start-up answers\n\n## Question\n${lines.join("\n")}\n\n## Estimate\nabout 10-20 min\n`;
    await writeConfinedFile(boardFolder, JOBS_WORK_FOLDER.split("/"), START_UP_ANALYSES_SPEC_ID + SPEC_FILE_EXTENSION, text);
  }
  await appendFile(runLogFile, JSON.stringify({ startUpAnswersRevision: snapshot.revision }) + "\n");
}

async function rebuildFindings(
  boardFolder: string,
  reportProgress: (message: string) => void,
  targetPath?: string,
): Promise<void> {
  const previousLines = await readFindingsLines(boardFolder);
  const statedLines = previousLines.filter((line) => line.isStated);
  const statedCardIds = new Set(statedLines.flatMap((line) => line.cardIds));
  const disputedCardIds = new Set(previousLines.filter((line) => line.isDisputed).flatMap((line) => line.cardIds));
  const { pinnedCardIds, thumbsUpCardIds } = await readPinnedAndThumbsUpCardIds(boardFolder);
  const removedCardIds = new Set(await readRemovedCardIds(boardFolder));
  const cardIds = [...new Set([...pinnedCardIds, ...thumbsUpCardIds, ...(await readExistingCardOrder(boardFolder))])].filter(
    (cardId) => !removedCardIds.has(cardId) && !statedCardIds.has(cardId),
  );
  const newLines: MemoryLine[] = [];
  for (const cardId of cardIds) {
    if (statedLines.length + newLines.length >= MAX_FINDINGS_LINES) break;
    const record = JSON.parse(await readFile(cardRecordPath(boardFolder, cardId), "utf8").catch(() => "null")) as CardRecord | null;
    if (record?.kind !== "computed" && record?.kind !== "insight") continue;
    const html = await readFile(cardFilePath(boardFolder, cardId), "utf8");
    newLines.push({ ...makeFinding({ id: cardId, html }), isDisputed: disputedCardIds.has(cardId) });
  }
  reportProgress("Rebuilding the findings note from the cards");
  await writeFile(targetPath ?? path.join(boardFolder, FINDINGS_FILE), formatMemoryFile("findings", [...statedLines, ...newLines]));
}

/** The lines of the findings note; the lines of a free-text note become stated findings. */
async function readFindingsLines(boardFolder: string): Promise<MemoryLine[]> {
  const findings = await readFile(path.join(boardFolder, FINDINGS_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return parseMemoryFile("findings", findings).lines.map((line) => (line.section === undefined ? { ...line, section: "Established" } : line));
}

/** An established finding that names the card, worded from the card's title. */
function makeFinding(card: Pick<FakeCard, "id" | "html">): MemoryLine {
  const title = /<h1[^>]*>([^<]*)<\/h1>/i.exec(card.html)?.[1]?.trim() || card.id;
  const textWithoutCards = `${title} holds.`;
  return { section: "Established", text: `${textWithoutCards} (cards: ${card.id})`, textWithoutCards, cardIds: [card.id], isStated: false, isDisputed: false };
}

function makeStatedLine(section: string, text: string): MemoryLine {
  return { section, text, textWithoutCards: text, cardIds: [], isStated: true, isDisputed: false };
}

/** Synthesizes valid remade (or split) card(s) from an existing card on disk when no fixed `remakeCards` override was configured. */
async function buildFallbackRemakeCards(
  boardFolder: string,
  cardId: string,
  htmlPath: string,
  jsonPath: string,
  feedback: string,
  agentProgram: string,
  model: string,
): Promise<FakeCard[]> {
  const originalHtml = await readFile(htmlPath, "utf8").catch(() => undefined);
  const originalRecordText = await readFile(jsonPath, "utf8").catch(() => undefined);
  if (originalHtml === undefined || originalRecordText === undefined) return [];
  let parsedRecord: CardRecord;
  try {
    parsedRecord = JSON.parse(originalRecordText) as CardRecord;
  } catch {
    return [];
  }
  const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const updateParagraph = (html: string, summary: string, headingSuffix?: string): string => {
    let next = html;
    if (headingSuffix !== undefined) {
      next = next.replace(/<h1>([\s\S]*?)<\/h1>/i, (_, inner: string) => `<h1>${inner} (${escapeHtml(headingSuffix)})</h1>`);
    }
    if (/<p>[\s\S]*?<\/p>/i.test(next)) {
      return next.replace(/<p>[\s\S]*?<\/p>/i, `<p>${escapeHtml(summary)}</p>`);
    }
    return next.replace(/<\/body>/i, `<p>${escapeHtml(summary)}</p>\n</body>`);
  };
  const baseRecord: CardRecord = { ...parsedRecord, agentProgram, model };

  const shouldSplit = /\bsplit\b/i.test(feedback) && !(await isReferencedByInsightCard(boardFolder, cardId));
  if (shouldSplit) {
    return [
      {
        id: `${cardId}-part-1`,
        html: updateParagraph(originalHtml, `Remade panel 1: ${feedback}`, "Panel 1"),
        record: baseRecord,
      },
      {
        id: `${cardId}-part-2`,
        html: updateParagraph(originalHtml, `Remade panel 2: ${feedback}`, "Panel 2"),
        record: baseRecord,
      },
    ];
  }
  return [
    {
      id: cardId,
      html: updateParagraph(originalHtml, `Remade: ${feedback}`),
      record: baseRecord,
    },
  ];
}

async function isReferencedByInsightCard(boardFolder: string, targetCardId: string): Promise<boolean> {
  const entries = await readdir(path.join(boardFolder, CARDS_FOLDER)).catch(() => []);
  for (const name of entries) {
    if (!name.endsWith(".json") || name === `${targetCardId}.json`) continue;
    const text = await readFile(path.join(boardFolder, CARDS_FOLDER, name), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    try {
      const record = JSON.parse(text) as { restsOn?: unknown };
      if (Array.isArray(record.restsOn) && record.restsOn.includes(targetCardId)) return true;
    } catch {
      // Ignore malformed records.
    }
  }
  return false;
}
