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

export const FAKE_AGENT_PROGRAM_NAME = "fake agent program";
export const FAKE_MODEL: AgentModel = { name: "fake-model", efforts: ["none"] };

export class FakeAgentProgram implements AgentProgram {
  readonly name = FAKE_AGENT_PROGRAM_NAME;
  readonly cards: FakeCard[];

  constructor(cards: FakeCard[]) {
    this.cards = cards;
  }

  async listModels(): Promise<AgentModel[]> {
    return [FAKE_MODEL];
  }

  /** Writes every card file and card record, then the card order, which lists all cards in the given order. */
  startRun(request: RunRequest): AgentRun {
    let stopped = false;
    const done = (async () => {
      for (const card of this.cards) {
        if (stopped) return;
        await writeFile(cardFilePath(request.boardFolder, card.id), card.html);
        if (card.record !== undefined) {
          await writeFile(cardRecordPath(request.boardFolder, card.id), JSON.stringify(card.record, null, 2) + "\n");
        }
      }
      if (stopped) return;
      const order = this.cards.map((card) => card.id);
      await writeFile(path.join(request.boardFolder, CARD_ORDER_FILE), JSON.stringify(order, null, 2) + "\n");
    })();
    return {
      done,
      stop: async () => {
        stopped = true;
        await done;
      },
    };
  }
}
