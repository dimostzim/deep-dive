// Tests for optimistic board state updates and card frame memo comparators.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyOptimisticBoardState,
  applyOptimisticCardActions,
  areCardPlacementsEqual,
  areCardViewsEqual,
  areSuggestionsEqual,
} from "../src/renderer/optimistic-board.ts";
import { FIRST_PROGRESS, type BoardReport, type CardView } from "../src/shared/api.ts";

function makeCard(id: string, overrides: Partial<CardView> = {}): CardView {
  return {
    id,
    width: 1,
    version: "v1",
    pinned: false,
    thumbsUp: false,
    isNew: false,
    ...overrides,
  };
}

function makeBoard(cards: CardView[], overrides: Partial<BoardReport> = {}): BoardReport {
  return {
    id: "board-1",
    name: "Board",
    interestProfile: "",
    agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
    run: null,
    endOfRunMessage: null,
    cards,
    ...overrides,
  };
}

describe("optimistic board updates", () => {
  test("toggles thumbs up, removes on thumbs down, pins to the top, and unpins directly below remaining pinned cards", () => {
    const base = makeBoard([
      makeCard("pinned-1", { pinned: true }),
      makeCard("card-a"),
      makeCard("card-b"),
      makeCard("card-c"),
    ]);

    const up = applyOptimisticCardActions(base, [{ opId: 1, cardId: "card-a", action: "thumbs-up" }]);
    assert.equal(up.cards.find((c) => c.id === "card-a")?.thumbsUp, true);

    const toggledBack = applyOptimisticCardActions(base, [
      { opId: 1, cardId: "card-a", action: "thumbs-up" },
      { opId: 2, cardId: "card-a", action: "withdraw-thumbs-up" },
    ]);
    assert.equal(toggledBack.cards.find((c) => c.id === "card-a")?.thumbsUp, false);

    // Pin moves the newly pinned card to index 0 (most recently pinned first).
    const pinned = applyOptimisticCardActions(base, [{ opId: 3, cardId: "card-b", action: "pin" }]);
    assert.deepEqual(
      pinned.cards.map((c) => [c.id, c.pinned]),
      [
        ["card-b", true],
        ["pinned-1", true],
        ["card-a", false],
        ["card-c", false],
      ],
    );

    // Unpin places the card immediately below the remaining pinned cards until the server reports canonical order.
    const unpinned = applyOptimisticCardActions(pinned, [{ opId: 4, cardId: "card-b", action: "unpin" }]);
    assert.deepEqual(
      unpinned.cards.map((c) => [c.id, c.pinned]),
      [
        ["pinned-1", true],
        ["card-b", false],
        ["card-a", false],
        ["card-c", false],
      ],
    );

    // Thumbs down removes the card immediately; clearing pending actions rolls it back cleanly.
    const removed = applyOptimisticCardActions(base, [{ opId: 5, cardId: "card-c", action: "thumbs-down" }]);
    assert.deepEqual(
      removed.cards.map((c) => c.id),
      ["pinned-1", "card-a", "card-b"],
    );
    assert.equal(applyOptimisticCardActions(base, []), base);
  });

  test("marks an idle board as starting and an active run as next-run-waiting on optimistic prompt submit", () => {
    const idle = makeBoard([makeCard("card-a")]);
    const starting = applyOptimisticBoardState(idle, [], {
      opId: 1,
      startedAt: "2026-12-09T21:00:00.000Z",
      runStartedAtOnSubmit: null,
    });
    assert.ok(starting?.run !== null && starting?.run !== undefined);
    assert.equal(starting.run.progress, FIRST_PROGRESS);
    assert.equal(starting.run.isNextRunWaiting, false);
    assert.equal(starting.run.startedAt, "2026-12-09T21:00:00.000Z");

    const running = makeBoard([makeCard("card-a")], {
      run: {
        startedAt: "2026-12-09T20:59:00.000Z",
        progress: "Reading papers",
        isNextRunWaiting: false,
        agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
      },
    });
    const waiting = applyOptimisticBoardState(running, [], {
      opId: 2,
      startedAt: "2026-12-09T21:00:00.000Z",
      runStartedAtOnSubmit: "2026-12-09T20:59:00.000Z",
    });
    assert.equal(waiting?.run?.progress, "Reading papers");
    assert.equal(waiting?.run?.isNextRunWaiting, true);
  });

  test("keeps isNextRunWaiting false when an SSE snapshot of the newly started run arrives before an idle prompt POST settles", () => {
    const startedFromPrompt = makeBoard([makeCard("card-a")], {
      run: {
        startedAt: "2026-12-09T21:00:00.050Z",
        progress: FIRST_PROGRESS,
        isNextRunWaiting: false,
        agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
      },
    });
    const reconciled = applyOptimisticBoardState(startedFromPrompt, [], {
      opId: 1,
      startedAt: "2026-12-09T21:00:00.000Z",
      runStartedAtOnSubmit: null,
    });
    assert.equal(reconciled?.run?.isNextRunWaiting, false);
    assert.equal(reconciled?.run?.startedAt, "2026-12-09T21:00:00.050Z");
  });

  test("value comparators detect equal cloned cards/placements and flag real changes", () => {
    const cardA = makeCard("c1", { suggestion: { kind: "analysis", analysis: { status: "running", startedAt: "2026-12-09T21:00:00.000Z" } } });
    const cardAClone = makeCard("c1", { suggestion: { kind: "analysis", analysis: { status: "running", startedAt: "2026-12-09T21:00:00.000Z" } } });
    const cardChanged = makeCard("c1", { suggestion: { kind: "analysis", analysis: { status: "waiting-for-result-card" } } });

    assert.equal(areCardViewsEqual(cardA, cardAClone), true);
    assert.equal(areCardViewsEqual(cardA, cardChanged), false);
    assert.equal(areSuggestionsEqual({ kind: "paper", link: "https://a.test" }, { kind: "paper", link: "https://a.test" }), true);
    assert.equal(areSuggestionsEqual({ kind: "paper", link: "https://a.test" }, { kind: "paper", link: "https://b.test" }), false);
    assert.equal(areCardPlacementsEqual({ column: 1, span: 2, row: 1, rowSpan: 20 }, { column: 1, span: 2, row: 1, rowSpan: 20 }), true);
    assert.equal(areCardPlacementsEqual({ column: 1, span: 2, row: 1, rowSpan: 20 }, { column: 2, span: 2, row: 1, rowSpan: 20 }), false);
  });
});
