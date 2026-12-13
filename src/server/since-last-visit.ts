// What changed on a board since the user last left it, derived from the records the board keeps.

import type { BoardReport, FailedSpecRun, MemoryVersion, SinceLastVisitChoice, SinceLastVisitReport } from "../shared/api.ts";
import { matchFindings, parseMemoryFile } from "../shared/board-memory.ts";
import type { CardKind } from "../shared/card-record.ts";

/** The records of a board that tell what changed since a time. */
export interface BoardRecordsSince {
  board: BoardReport;
  /** By card id, the kind of each shown card and when its card record was last written, in milliseconds since 1970. */
  cardRecords: ReadonlyMap<string, { kind: CardKind; writtenAt: number }>;
  /** The versions of the findings note, oldest first. */
  findingsVersions: readonly MemoryVersion[];
  /** By spec id, when the app first saw each spec, as an ISO date. */
  specAddedTimes: ReadonlyMap<string, string>;
  /** The runs of specs whose saved outcome is failed. */
  failedSpecRuns: readonly FailedSpecRun[];
  /** When the end-of-run message was last written, in milliseconds since 1970; undefined when there is none. */
  endOfRunMessageWrittenAt: number | undefined;
  /** When the start-up questions were asked, in milliseconds since 1970; undefined while none are shown. */
  startUpQuestionsAskedAt: number | undefined;
}

/** Returns what changed on the board after `lastVisit`, an ISO date; null when nothing did. */
export function describeChangesSince(lastVisit: string, records: BoardRecordsSince): SinceLastVisitReport | null {
  const since = Date.parse(lastVisit);
  const { board, cardRecords } = records;
  const isWrittenSince = (cardId: string) => (cardRecords.get(cardId)?.writtenAt ?? 0) > since;
  const newCards = board.cards
    .filter((card) => !card.pinned && !card.isDemoted && card.direction === undefined && card.question === undefined && isWrittenSince(card.id))
    .flatMap((card) => {
      const kind = cardRecords.get(card.id)!.kind;
      return kind === "user" ? [] : [{ cardId: card.id, ...(card.title === undefined ? {} : { title: card.title }), kind, isInMoreResults: card.moreResults !== undefined }];
    });
  const direction = describeDirectionChange(board, isWrittenSince);
  const report: SinceLastVisitReport = {
    newCards,
    findings: describeFindingChanges(records.findingsVersions, since),
    ...(direction === undefined ? {} : { direction }),
    choices: describeNewChoices(records, since, isWrittenSince),
    failedRuns: records.failedSpecRuns.filter((run) => Date.parse(run.endedAt) > since),
    messages:
      board.endOfRunMessage !== null && (records.endOfRunMessageWrittenAt ?? 0) > since ? board.endOfRunMessage.split("\n").filter((line) => line.trim() !== "") : [],
  };
  const isUnchanged =
    direction === undefined && [report.newCards, report.findings, report.choices, report.failedRuns, report.messages].every((list) => list.length === 0);
  return isUnchanged ? null : report;
}

/**
 * The findings that differ between the version of the findings note when the user left and the current one, in the
 * order of the current note, then those dropped into the findings archive. A finding is reworded when a line of the
 * current note holds it with other words (see `matchFindings`).
 */
function describeFindingChanges(versions: readonly MemoryVersion[], since: number): SinceLastVisitReport["findings"] {
  const current = versions.at(-1);
  if (current === undefined || Date.parse(current.time) <= since) return [];
  // A note whose first version came after the visit was empty when the user left.
  const previousLines = parseMemoryFile("findings", versions.findLast((version) => Date.parse(version.time) <= since)?.text ?? "").lines;
  const lines = parseMemoryFile("findings", current.text).lines;
  const matches = matchFindings(previousLines, lines, new Set([...previousLines, ...lines].flatMap((line) => line.cardIds)));
  const changes = lines.flatMap((line): SinceLastVisitReport["findings"] => {
    const held = matches.filter((match) => match.matchedLine === line).map((match) => match.previousLine);
    const { textWithoutCards: text, isDisputed } = line;
    if (held.length === 0) return [{ text, change: "added", isDisputed }];
    if (held.some((previous) => previous.text !== line.text)) return [{ text, change: "reworded", isDisputed }];
    if (isDisputed && held.every((previous) => !previous.isDisputed)) return [{ text, change: "disputed", isDisputed }];
    return [];
  });
  const archived = matches
    .filter((match) => match.matchedLine === undefined)
    .map(({ previousLine }) => ({ text: previousLine.textWithoutCards, change: "archived" as const, isDisputed: previousLine.isDisputed }));
  return [...changes, ...archived];
}

/** The current direction card, when its card record was written since and no earlier direction card shown states its conclusion. */
function describeDirectionChange(board: BoardReport, isWrittenSince: (cardId: string) => boolean): SinceLastVisitReport["direction"] {
  const current = board.cards.find((card) => card.direction?.isCurrent === true);
  if (current === undefined || !isWrittenSince(current.id)) return undefined;
  const conclusion = current.direction!.parts?.conclusion;
  const earlierConclusions = board.cards
    .filter((card) => card.direction !== undefined && card.id !== current.id && !isWrittenSince(card.id))
    .map((card) => card.direction!.parts?.conclusion);
  if (conclusion !== undefined && earlierConclusions.includes(conclusion)) return undefined;
  return { cardId: current.id, ...(current.title === undefined ? {} : { title: current.title }), ...(conclusion === undefined ? {} : { conclusion }) };
}

/** The choices that came since and wait for the user: start-up questions and question cards without an answer, proposals to change a stated line, and specs. */
function describeNewChoices(records: BoardRecordsSince, since: number, isWrittenSince: (cardId: string) => boolean): SinceLastVisitChoice[] {
  const { board } = records;
  const startUpQuestions =
    (records.startUpQuestionsAskedAt ?? 0) > since
      ? (board.startUpQuestions ?? []).filter((question) => question.answer === undefined && question.isDeclined === undefined)
      : [];
  const startUpCardIds = new Set((board.startUpQuestions ?? []).map((question) => question.cardId));
  return [
    ...startUpQuestions.map((question): SinceLastVisitChoice => ({ kind: "start-up-question", cardId: question.cardId, question: question.question.text })),
    ...board.cards
      .filter((card) => card.question !== undefined && !startUpCardIds.has(card.id) && isWrittenSince(card.id))
      .map((card): SinceLastVisitChoice => ({ kind: "question-card", cardId: card.id, question: card.question!.text })),
    ...(board.statedLineProposals ?? [])
      .filter((proposal) => Date.parse(proposal.time) > since)
      .map((proposal): SinceLastVisitChoice => ({ kind: "stated-line-proposal", proposalId: proposal.id, statedLine: proposal.statedLine })),
    ...board.queuedJobs
      .filter((job) => job.state === "proposed" && Date.parse(records.specAddedTimes.get(job.id) ?? "") > since)
      .map((job): SinceLastVisitChoice => ({ kind: "spec", specId: job.id, title: job.title })),
  ];
}
