// Tests for optimistic board state updates and card frame memo comparators.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyOptimisticBoardState,
  applyOptimisticCardActions,
  areCardPlacementsEqual,
  areCardViewsEqual,
  areSuggestionsEqual,
  shouldAdoptPromptResponseSnapshot,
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
    findings: "",
    agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
    run: null,
    targetedRuns: [],
    activeProcesses: [],
    queuedJobs: [],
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

  test("optimistically sends cards to the end, unpins them, marks remaking, and clears demoted status on pin or thumbs-up", () => {
    const base = makeBoard([
      makeCard("pinned-1", { pinned: true }),
      makeCard("card-a"),
      makeCard("card-b"),
      makeCard("card-c"),
    ]);

    // Sending a pinned card to the end unpins it and puts it at the end with demotedOrder 0.
    const sentPinned = applyOptimisticCardActions(base, [{ opId: 1, cardId: "pinned-1", action: "send-to-end" }]);
    assert.deepEqual(
      sentPinned.cards.map((c) => [c.id, c.pinned, c.isDemoted, c.demotedOrder]),
      [
        ["card-a", false, undefined, undefined],
        ["card-b", false, undefined, undefined],
        ["card-c", false, undefined, undefined],
        ["pinned-1", false, true, 0],
      ],
    );

    // Sending a second card to the end places it after the first demoted card.
    const sentTwo = applyOptimisticCardActions(sentPinned, [{ opId: 2, cardId: "card-a", action: "send-to-end" }]);
    assert.deepEqual(
      sentTwo.cards.map((c) => [c.id, c.isDemoted, c.demotedOrder]),
      [
        ["card-b", undefined, undefined],
        ["card-c", undefined, undefined],
        ["pinned-1", true, 0],
        ["card-a", true, 1],
      ],
    );

    // Pinning a demoted card clears its demoted status, moves it to index 0, and re-indexes remaining demoted cards.
    const restoredByPin = applyOptimisticCardActions(sentTwo, [{ opId: 3, cardId: "pinned-1", action: "pin" }]);
    assert.deepEqual(
      restoredByPin.cards.map((c) => [c.id, c.pinned, c.isDemoted, c.demotedOrder]),
      [
        ["pinned-1", true, undefined, undefined],
        ["card-b", false, undefined, undefined],
        ["card-c", false, undefined, undefined],
        ["card-a", false, true, 0],
      ],
    );

    // Thumbs-upping a demoted card clears its demoted status and moves it out of the demoted section.
    const restoredByThumbsUp = applyOptimisticCardActions(sentTwo, [{ opId: 4, cardId: "pinned-1", action: "thumbs-up" }]);
    assert.deepEqual(
      restoredByThumbsUp.cards.map((c) => [c.id, c.thumbsUp, c.isDemoted, c.demotedOrder]),
      [
        ["card-b", false, undefined, undefined],
        ["card-c", false, undefined, undefined],
        ["pinned-1", true, undefined, undefined],
        ["card-a", false, true, 0],
      ],
    );

    // Remake keeps the card in place with isRemaking: true.
    const remaking = applyOptimisticCardActions(base, [{ opId: 5, cardId: "card-b", action: "remake-card" }]);
    assert.deepEqual(
      remaking.cards.map((c) => [c.id, c.isRemaking]),
      [
        ["pinned-1", undefined],
        ["card-a", undefined],
        ["card-b", true],
        ["card-c", undefined],
      ],
    );
  });

  test("adds multiple optimistic parallel prompt processes without blocking or setting isNextRunWaiting", () => {
    const idle = makeBoard([makeCard("card-a")]);
    const one = applyOptimisticBoardState(idle, [], [
      { opId: 1, label: "Compare strains", startedAt: "2026-12-09T21:00:00.000Z" },
    ]);
    assert.equal(one?.run, null);
    assert.equal(one?.activeProcesses.length, 1);
    assert.equal(one?.activeProcesses[0]?.title, "Compare strains");
    assert.equal(one?.activeProcesses[0]?.status, FIRST_PROGRESS);
    assert.equal(one?.activeProcesses[0]?.source, "targeted-run");

    const running = makeBoard([makeCard("card-a")], {
      run: {
        startedAt: "2026-12-09T20:59:00.000Z",
        progress: "Reading papers",
        isNextRunWaiting: false,
        agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
      },
      activeProcesses: [
        {
          id: "board-run",
          kind: "run",
          source: "board-run",
          title: "Board update",
          status: "Reading papers",
          startedAt: "2026-12-09T20:59:00.000Z",
        },
      ],
    });
    const parallel = applyOptimisticBoardState(running, [], [
      { opId: 2, label: "First prompt", startedAt: "2026-12-09T21:00:00.000Z" },
      { opId: 3, label: "Second prompt", startedAt: "2026-12-09T21:00:01.000Z", cardId: "card-a" },
    ]);
    assert.equal(parallel?.run?.progress, "Reading papers");
    assert.equal(parallel?.run?.isNextRunWaiting, false);
    assert.deepEqual(
      parallel?.activeProcesses.map((p) => p.title),
      ["Board update", "First prompt", "Second prompt"],
    );
    assert.equal(parallel?.activeProcesses[2]?.cardId, "card-a");
  });

  test("value comparators detect equal cloned cards/placements and flag real changes", () => {
    const cardA = makeCard("c1", { suggestion: { kind: "analysis", analysis: { status: "running", startedAt: "2026-12-09T21:00:00.000Z" } } });
    const cardAClone = makeCard("c1", { suggestion: { kind: "analysis", analysis: { status: "running", startedAt: "2026-12-09T21:00:00.000Z" } } });
    const cardChanged = makeCard("c1", { suggestion: { kind: "analysis", analysis: { status: "waiting-for-result-card" } } });

    assert.equal(areCardViewsEqual(cardA, cardAClone), true);
    assert.equal(areCardViewsEqual(cardA, cardChanged), false);
    assert.equal(areCardViewsEqual(makeCard("c2"), makeCard("c2", { isDemoted: true, demotedOrder: 0 })), false);
    assert.equal(
      areCardViewsEqual(makeCard("c2", { isDemoted: true, demotedOrder: 0 }), makeCard("c2", { isDemoted: true, demotedOrder: 1 })),
      false,
    );
    assert.equal(areCardViewsEqual(makeCard("c2"), makeCard("c2", { isRemaking: true })), false);
    assert.equal(areSuggestionsEqual({ kind: "paper", link: "https://a.test" }, { kind: "paper", link: "https://a.test" }), true);
    assert.equal(areSuggestionsEqual({ kind: "paper", link: "https://a.test" }, { kind: "paper", link: "https://b.test" }), false);
    assert.equal(
      areSuggestionsEqual(
        { kind: "paper", link: "https://a.test", addedSources: ["a.pdf"] },
        { kind: "paper", link: "https://a.test", addedSources: ["a.pdf"] },
      ),
      true,
    );
    assert.equal(
      areSuggestionsEqual(
        { kind: "paper", link: "https://a.test" },
        { kind: "paper", link: "https://a.test", addedSources: ["a.pdf"] },
      ),
      false,
    );
    assert.equal(
      areSuggestionsEqual(
        { kind: "paper", link: "https://a.test", addedSources: ["a.pdf"] },
        { kind: "paper", link: "https://a.test", addedSources: ["b.pdf"] },
      ),
      false,
    );
    assert.equal(areCardPlacementsEqual({ column: 1, span: 2, row: 1, rowSpan: 20 }, { column: 1, span: 2, row: 1, rowSpan: 20 }), true);
    assert.equal(areCardPlacementsEqual({ column: 1, span: 2, row: 1, rowSpan: 20 }, { column: 2, span: 2, row: 1, rowSpan: 20 }), false);
  });

  test("shouldAdoptPromptResponseSnapshot rejects stale POST snapshots once a newer SSE has already seen or completed the run", () => {
    const postSnapshot = makeBoard([makeCard("card-a")], {
      targetedRuns: [
        {
          id: "prompt-run-1",
          kind: "prompt",
          label: "Compare strains",
          startedAt: "2026-12-10T10:00:00.000Z",
          progress: FIRST_PROGRESS,
          agentProgramChoice: { agentProgram: "Fake", model: "fake-model" },
        },
      ],
      promptHistory: [{ id: "prompt:4", text: "Compare strains", time: "2026-12-10T10:00:00.000Z", outputCardIds: [] }],
    });

    // No SSE arrived while POST was in flight -> adopt the POST snapshot.
    const beforePost = makeBoard([makeCard("card-a")]);
    assert.equal(
      shouldAdoptPromptResponseSnapshot(beforePost, postSnapshot, {
        sseReceivedAfterStart: false,
        seenTargetedRunIds: new Set(),
      }),
      true,
    );

    // Unrelated earlier SSE arrived before POST was recorded -> prompt:4 is not in current yet -> adopt POST snapshot.
    assert.equal(
      shouldAdoptPromptResponseSnapshot(beforePost, postSnapshot, {
        sseReceivedAfterStart: true,
        seenTargetedRunIds: new Set(),
      }),
      true,
    );

    // Newer SSE arrived showing the run completed (removed from targetedRuns, new card added, prompt:4 recorded) -> do NOT clobber!
    const completedViaSse = makeBoard([makeCard("card-a"), makeCard("card-b")], {
      targetedRuns: [],
      promptHistory: [{ id: "prompt:4", text: "Compare strains", time: "2026-12-10T10:00:00.000Z", outputCardIds: ["card-b"] }],
    });
    assert.equal(
      shouldAdoptPromptResponseSnapshot(completedViaSse, postSnapshot, {
        sseReceivedAfterStart: true,
        seenTargetedRunIds: new Set(["prompt-run-1"]),
      }),
      false,
    );

    // Coalesced SSE missed the run start (not in seenTargetedRunIds), but already includes prompt:4 (or a newer prompt:5) -> do NOT clobber!
    assert.equal(
      shouldAdoptPromptResponseSnapshot(completedViaSse, postSnapshot, {
        sseReceivedAfterStart: true,
        seenTargetedRunIds: new Set(),
      }),
      false,
    );
    const newerPromptViaSse = makeBoard([makeCard("card-a"), makeCard("card-b")], {
      targetedRuns: [],
      promptHistory: [{ id: "prompt:5", text: "Later question", time: "2026-12-10T10:00:05.000Z", outputCardIds: [] }],
    });
    assert.equal(
      shouldAdoptPromptResponseSnapshot(newerPromptViaSse, postSnapshot, {
        sseReceivedAfterStart: true,
        seenTargetedRunIds: new Set(),
      }),
      false,
    );
  });
});
