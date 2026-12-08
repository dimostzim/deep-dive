// An agent program that writes fixed cards, so that the app and its tests run without a real one.

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { CARD_ORDER_FILE, cardFilePath, cardRecordPath, type CardRecord } from "../server/board-store.ts";
import type { AgentModel, AgentProgram, AgentRun, RunRequest } from "./agent-program.ts";

export interface FakeCard {
  id: string;
  html: string;
  /** A card written without a card record. */
  record: CardRecord | undefined;
}

/** Awaited after each card file and each card record the fake agent program writes. */
export type FakePause = () => Promise<void>;

export const FAKE_AGENT_PROGRAM_NAME = "fake agent program";
export const FAKE_MODEL: AgentModel = { name: "fake-model", efforts: ["none"] };

export class FakeAgentProgram implements AgentProgram {
  readonly name = FAKE_AGENT_PROGRAM_NAME;
  /** The cards the next run writes. */
  cards: FakeCard[];
  readonly pause: FakePause;

  constructor(cards: FakeCard[], pause: FakePause = async () => {}) {
    this.cards = cards;
    this.pause = pause;
  }

  async listModels(): Promise<AgentModel[]> {
    return [FAKE_MODEL];
  }

  /**
   * Writes every card file and card record, pausing after each, then the card order, which lists all
   * cards in the given order. A stop ends the run at once, also during a pause.
   */
  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    const cards = this.cards;
    let stopped = false;
    let endPause = () => {};
    const stopping = new Promise<void>((resolve) => (endPause = resolve));
    const pauseUntilStopped = async () => {
      await Promise.race([this.pause(), stopping]);
      return !stopped;
    };
    const done = (async () => {
      for (const card of cards) {
        reportProgress(`Writing card ${card.id}`);
        await writeFile(cardFilePath(request.boardFolder, card.id), card.html);
        if (!(await pauseUntilStopped())) return;
        if (card.record !== undefined) {
          await writeFile(cardRecordPath(request.boardFolder, card.id), JSON.stringify(card.record, null, 2) + "\n");
        }
        if (!(await pauseUntilStopped())) return;
      }
      reportProgress("Writing the card order");
      const order = cards.map((card) => card.id);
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
