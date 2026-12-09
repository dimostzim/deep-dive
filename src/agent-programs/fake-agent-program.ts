// An agent program that writes fixed cards, so that the app and its tests run without a real one.

import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CARD_ORDER_FILE,
  cardFilePath,
  cardRecordPath,
  CARDS_TO_BRING_BACK_FILE,
  INTEREST_PROFILE_FILE,
  readLastFinishedRun,
  readPrompts,
  readRequestedAnalyses,
  UNREAD_SOURCES_FILE,
  type FailedAnalysis,
  type UnreadSource,
} from "../server/board-store.ts";
import type { CardRecord } from "../shared/card-record.ts";
import type { AgentModel, AgentProgram, AgentRun, ModelChoice, RunRequest } from "./agent-program.ts";

export interface FakeCard {
  id: string;
  html: string;
  /** A card written without a card record. */
  record: CardRecord | undefined;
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
  /** Computed cards written when the interaction log holds a "run-analysis" action for the keyed suggestion card id. */
  analysisCards: Record<string, FakeCard>;
  readonly pause: FakePause;

  /** `name`: another name lets a test have two agent programs. */
  constructor(
    cards: FakeCard[],
    pause: FakePause = async () => {},
    name = FAKE_AGENT_PROGRAM_NAME,
    analysisCards: Record<string, FakeCard> = {},
  ) {
    this.cards = cards;
    this.pause = pause;
    this.name = name;
    this.analysisCards = analysisCards;
  }

  async listModels(): Promise<AgentModel[]> {
    return [FAKE_MODEL];
  }

  /**
   * Rewrites the interest profile by adding each prompt of the log of interactions that is not yet a line
   * of it, a prompt about a card as "<prompt> (about card <card id>)", reports the unread sources, writes
   * every card file and card record, pausing after each, asks to bring back the removed cards it is to
   * bring back and pauses, reports the failed analyses in the run's log, then writes the card order. A card
   * record names this agent program and the model of the run, as the run instruction asks. A stop ends the
   * run at once, also during a pause.
   */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const { cards, unreadSources, cardsBroughtBack, failedAnalyses, analysisCards } = this;
    const explicitOrder = this.cardOrder;
    let stopped = false;
    let endPause = () => {};
    const stopping = new Promise<void>((resolve) => (endPause = resolve));
    const pauseUntilStopped = async () => {
      await Promise.race([this.pause(), stopping]);
      return !stopped;
    };
    const done = (async () => {
      await rewriteInterestProfile(request.boardFolder, reportProgress);
      if (unreadSources.length > 0) {
        await writeFile(path.join(request.boardFolder, UNREAD_SOURCES_FILE), JSON.stringify(unreadSources, null, 2) + "\n");
      }
      const earlierLines = (await readLastFinishedRun(request.boardFolder))?.interactionLogLines ?? 0;
      const requestedAnalysisIds = [...new Set(await readRequestedAnalyses(request.boardFolder, earlierLines))];
      const producedAnalysisCards = requestedAnalysisIds.flatMap((id) => (analysisCards[id] === undefined ? [] : [analysisCards[id]!]));
      const allCards = [...producedAnalysisCards, ...cards.filter((card) => !producedAnalysisCards.some((produced) => produced.id === card.id))];
      const order = explicitOrder ?? allCards.map((card) => card.id);
      for (const card of allCards) {
        reportProgress(`Writing card ${card.id}`);
        await writeFile(cardFilePath(request.boardFolder, card.id), card.html);
        if (!(await pauseUntilStopped())) return;
        if (card.record !== undefined) {
          const record = { ...card.record, agentProgram: this.name, model: request.model };
          await writeFile(cardRecordPath(request.boardFolder, card.id), JSON.stringify(record, null, 2) + "\n");
        }
        if (!(await pauseUntilStopped())) return;
      }
      if (cardsBroughtBack.length > 0) {
        await bringBackCards(request.boardFolder, cardsBroughtBack);
        if (!(await pauseUntilStopped())) return;
      }
      for (const failedAnalysis of failedAnalyses) await appendFile(request.runLogFile, JSON.stringify(failedAnalysis) + "\n");
      reportProgress("Writing the card order");
      await writeFile(path.join(request.boardFolder, CARD_ORDER_FILE), JSON.stringify(order, null, 2) + "\n");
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

/** Asks the app to bring the removed cards back, writing the file under a temporary name first, as the run instruction asks. */
async function bringBackCards(boardFolder: string, cardIds: string[]): Promise<void> {
  const cardsToBringBackPath = path.join(boardFolder, CARDS_TO_BRING_BACK_FILE);
  await writeFile(cardsToBringBackPath + ".tmp", JSON.stringify(cardIds) + "\n");
  await rename(cardsToBringBackPath + ".tmp", cardsToBringBackPath);
}

async function rewriteInterestProfile(boardFolder: string, reportProgress: (message: string) => void): Promise<void> {
  const profilePath = path.join(boardFolder, INTEREST_PROFILE_FILE);
  // A missing interest profile is empty, as the board store reads it.
  const profile = await readFile(profilePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const lines = new Set(profile.split("\n"));
  const promptLines = (await readPrompts(boardFolder)).map(({ text, cardId }) => (cardId === undefined ? text : `${text} (about card ${cardId})`));
  const newPrompts = [...new Set(promptLines)].filter((prompt) => !lines.has(prompt));
  if (newPrompts.length === 0) return;
  reportProgress("Rewriting the interest profile");
  const lineBreak = profile === "" || profile.endsWith("\n") ? "" : "\n";
  await writeFile(profilePath, profile + lineBreak + newPrompts.map((prompt) => prompt + "\n").join(""));
}
