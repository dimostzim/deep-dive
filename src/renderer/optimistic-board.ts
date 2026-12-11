// Pure helpers for applying optimistic UI updates on top of the latest server board snapshot
// and comparing card/placement values so memoized card frames skip redundant re-renders.

import { FIRST_PROGRESS, type BoardReport, type CardAction, type CardView, type SuggestionCardInfo } from "../shared/api.ts";
import type { CardPlacement } from "./board-layout.ts";

export type OptimisticCardAction = CardAction | "send-to-end" | "remake-card";

export interface PendingCardAction {
  opId: number;
  cardId: string;
  action: OptimisticCardAction;
}

export interface PendingPromptState {
  opId: number;
  label: string;
  startedAt: string;
  cardId?: string;
}

function clearDemoted(card: CardView): CardView {
  if (!card.isDemoted && card.demotedOrder === undefined) return card;
  const { isDemoted: _isDemoted, demotedOrder: _demotedOrder, ...rest } = card;
  return rest;
}

function reindexDemoted(cards: CardView[]): CardView[] {
  let order = 0;
  return cards.map((card) => {
    if (!card.isDemoted) return card;
    const nextOrder = order++;
    return card.demotedOrder === nextOrder ? card : { ...card, demotedOrder: nextOrder };
  });
}

/**
 * Applies in-flight card actions (thumbs up/down, pin/unpin, send-to-end, remake-card) on top of the
 * latest authoritative board snapshot so the UI responds immediately and reconciles without flicker
 * when SSE updates arrive.
 */
export function applyOptimisticCardActions(board: BoardReport, pendingActions: readonly PendingCardAction[]): BoardReport {
  if (pendingActions.length === 0) return board;
  let cards = board.cards;
  for (const { cardId, action } of pendingActions) {
    const index = cards.findIndex((card) => card.id === cardId);
    if (index === -1) continue;
    const target = cards[index]!;
    if (action === "thumbs-down") {
      cards = reindexDemoted(cards.filter((card) => card.id !== cardId));
      continue;
    }
    if (action === "thumbs-up") {
      if (target.thumbsUp && !target.isDemoted) continue;
      const updated = clearDemoted({ ...target, thumbsUp: true });
      if (!target.isDemoted) {
        cards = cards.map((card, i) => (i === index ? updated : card));
      } else {
        const rest = cards.filter((_, i) => i !== index);
        const firstDemoted = rest.findIndex((card) => card.isDemoted);
        const insertAt = firstDemoted === -1 ? rest.length : firstDemoted;
        cards = reindexDemoted([...rest.slice(0, insertAt), updated, ...rest.slice(insertAt)]);
      }
      continue;
    }
    if (action === "withdraw-thumbs-up") {
      if (!target.thumbsUp) continue;
      cards = cards.map((card, i) => (i === index ? { ...card, thumbsUp: false } : card));
      continue;
    }
    if (action === "pin") {
      const updated = clearDemoted({ ...target, pinned: true });
      const rest = cards.filter((_, i) => i !== index);
      // Matches server order: pinned cards come first, most recently pinned at index 0.
      cards = reindexDemoted([updated, ...rest]);
      continue;
    }
    if (action === "unpin") {
      if (!target.pinned) continue;
      const updated = { ...target, pinned: false };
      const rest = cards.filter((_, i) => i !== index);
      const firstUnpinned = rest.findIndex((card) => !card.pinned);
      const insertAt = firstUnpinned === -1 ? rest.length : firstUnpinned;
      cards = [...rest.slice(0, insertAt), updated, ...rest.slice(insertAt)];
      continue;
    }
    if (action === "send-to-end") {
      const updated: CardView = { ...target, pinned: false, isDemoted: true };
      const rest = cards.filter((_, i) => i !== index);
      cards = reindexDemoted([...rest, updated]);
      continue;
    }
    if (action === "remake-card") {
      if (target.isRemaking) continue;
      cards = cards.map((card, i) => (i === index ? { ...card, isRemaking: true } : card));
    }
  }
  return cards === board.cards ? board : { ...board, cards };
}

/**
 * Applies in-flight card actions and parallel prompt-submission feedback onto the latest server board snapshot.
 */
export function applyOptimisticBoardState(
  board: BoardReport | undefined,
  pendingActions: readonly PendingCardAction[],
  pendingPrompts: readonly PendingPromptState[],
): BoardReport | undefined {
  if (board === undefined) return undefined;
  let next = applyOptimisticCardActions(board, pendingActions);
  if (pendingPrompts.length > 0) {
    // Deduplicate optimistic prompts already reflected in the latest SSE activeProcesses snapshot.
    const matchedServerIds = new Set<string>();
    const unmatchedPrompts = pendingPrompts.filter((prompt) => {
      const match = next.activeProcesses.find(
        (proc) =>
          proc.source === "targeted-run" &&
          !matchedServerIds.has(proc.id) &&
          proc.title === prompt.label &&
          proc.cardId === prompt.cardId,
      );
      if (match !== undefined) {
        matchedServerIds.add(match.id);
        return false;
      }
      return true;
    });
    if (unmatchedPrompts.length > 0) {
      const optimisticProcesses = unmatchedPrompts.map((prompt) => ({
        id: `pending-prompt:${prompt.opId}`,
        kind: "run" as const,
        source: "targeted-run" as const,
        title: prompt.label,
        status: FIRST_PROGRESS,
        startedAt: prompt.startedAt,
        ...(prompt.cardId === undefined ? {} : { cardId: prompt.cardId }),
        canStop: false,
      }));
      next = {
        ...next,
        activeProcesses: [...next.activeProcesses, ...optimisticProcesses],
      };
    }
  }
  return next;
}

function parsePromptLineNumber(promptId: string | undefined): number | undefined {
  if (promptId === undefined || !promptId.startsWith("prompt:")) return undefined;
  const parsed = Number(promptId.slice("prompt:".length));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Decides whether a POST `/prompts` response snapshot should replace the current live board state.
 * Returns false when a newer SSE update arrived after the request started and either removed a targeted
 * run that still appears active in the POST snapshot or already includes the recorded prompt (or a newer one).
 */
export function shouldAdoptPromptResponseSnapshot(
  current: BoardReport | undefined,
  updatedBoard: BoardReport,
  options: { sseReceivedAfterStart: boolean; seenTargetedRunIds?: ReadonlySet<string> },
): boolean {
  if (current === undefined || current.id !== updatedBoard.id) return true;
  if (!options.sseReceivedAfterStart) return true;

  if (options.seenTargetedRunIds !== undefined && options.seenTargetedRunIds.size > 0) {
    const currentRunIds = new Set(current.targetedRuns.map((run) => run.id));
    for (const run of updatedBoard.targetedRuns) {
      if (options.seenTargetedRunIds.has(run.id) && !currentRunIds.has(run.id)) {
        return false;
      }
    }
  }

  const updatedLatestPromptId = updatedBoard.promptHistory?.[0]?.id;
  if (updatedLatestPromptId !== undefined) {
    const currentHistory = current.promptHistory ?? [];
    if (currentHistory.some((item) => item.id === updatedLatestPromptId)) {
      return false;
    }
    const updatedLine = parsePromptLineNumber(updatedLatestPromptId);
    const currentLine = parsePromptLineNumber(currentHistory[0]?.id);
    if (updatedLine !== undefined && currentLine !== undefined && currentLine >= updatedLine) {
      return false;
    }
  }

  return true;
}

export function areSuggestionsEqual(a: SuggestionCardInfo | undefined, b: SuggestionCardInfo | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  if (a.kind === "paper" && b.kind === "paper") {
    if (a.link !== b.link) return false;
    const aSources = a.addedSources ?? [];
    const bSources = b.addedSources ?? [];
    if (aSources.length !== bSources.length) return false;
    return aSources.every((name, index) => name === bSources[index]);
  }
  if (a.kind === "analysis" && b.kind === "analysis") {
    if (a.analysis.status !== b.analysis.status) return false;
    if (a.analysis.status === "running" && b.analysis.status === "running") {
      return a.analysis.startedAt === b.analysis.startedAt;
    }
    if (a.analysis.status === "failed" && b.analysis.status === "failed") {
      return a.analysis.reason === b.analysis.reason;
    }
    return true;
  }
  return false;
}

export function areCardViewsEqual(a: CardView, b: CardView): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.width === b.width &&
      a.version === b.version &&
      a.pinned === b.pinned &&
      a.thumbsUp === b.thumbsUp &&
      a.isNew === b.isNew &&
      Boolean(a.isDemoted) === Boolean(b.isDemoted) &&
      a.demotedOrder === b.demotedOrder &&
      Boolean(a.isRemaking) === Boolean(b.isRemaking) &&
      areSuggestionsEqual(a.suggestion, b.suggestion) &&
      // A question's options are small; their JSON compares them whole.
      JSON.stringify(a.question) === JSON.stringify(b.question))
  );
}

export function areCardPlacementsEqual(a: CardPlacement, b: CardPlacement): boolean {
  return a === b || (a.column === b.column && a.span === b.span && a.row === b.row && a.rowSpan === b.rowSpan);
}
