// The app's check of a run's rewrite of the interest profile or the findings note, before the rewrite is accepted.

import {
  DISPUTED_MARK,
  FINDINGS_SECTIONS_WITH_CARDS,
  matchFindings,
  MAX_FINDINGS_LINES,
  MAX_GOAL_LINES,
  MAX_HOW_TO_SHOW_RESULTS_LINES,
  MAX_INTEREST_PROFILE_LINES,
  MAX_MEMORY_LINE_CHARACTERS,
  MAX_STATED_LINES_ADDED_PER_STATEMENT,
  MAX_STATED_LINES_REPLACED_PER_STATEMENT,
  parseMemoryFile,
  readSections,
  type MemoryFileKind,
  type MemoryLine,
} from "../shared/board-memory.ts";

/** The user's statements in the lines of the log that a run learned from, and those of them after the user's last edit of the file. */
export interface UserStatementCounts {
  statements: number;
  statementsAfterLastEdit: number;
}

/** A run's rewrite broke a rule of its file; the message says which, completing "The rewrite was not accepted: ". */
export class MemoryRewriteRejected extends Error {}

export interface MemoryRewrite {
  kind: MemoryFileKind;
  /** The file when the run started. */
  previousText: string;
  /** The file the run left; undefined when it removed the file. */
  newText: string | undefined;
  /** The user's statements in the lines of the log the run learned from for this file; see `validateStatedLines`. */
  userStatements: UserStatementCounts;
  /** The ids of the cards on the board and of the removed cards. */
  knownCardIds: ReadonlySet<string>;
  /** The ids of the pinned cards: a finding that names one is never dropped. */
  pinnedCardIds: ReadonlySet<string>;
}

/** Throws MemoryRewriteRejected when the rewrite breaks a rule of its file. */
export function validateMemoryRewrite({ kind, previousText, newText, userStatements, knownCardIds, pinnedCardIds }: MemoryRewrite): void {
  if (newText === undefined) throw new MemoryRewriteRejected("the run removed the file.");
  const previous = parseMemoryFile(kind, previousText);
  const rewrite = parseMemoryFile(kind, newText);
  const [badHeading] = rewrite.badHeadings;
  if (badHeading !== undefined) throw new MemoryRewriteRejected(`"${badHeading}" is not a section, or repeats one.`);
  const looseLine = rewrite.lines.find((line) => line.section === undefined);
  if (looseLine !== undefined) throw new MemoryRewriteRejected(`${quote(looseLine.text)} is outside the sections.`);
  validateCaps(kind, previous.lines, rewrite.lines);
  // A line kept word for word was accepted before or written by the user, so only new and changed lines are checked,
  // except moving a cardless finding into a section that requires cards must still satisfy the citation rule.
  const previousTexts = new Set(previous.lines.map((line) => line.text));
  const previousTextsInCardSections = new Set(
    previous.lines
      .filter((line) => line.section !== undefined && FINDINGS_SECTIONS_WITH_CARDS.includes(line.section))
      .map((line) => line.text),
  );
  for (const line of rewrite.lines) {
    if (!previousTexts.has(line.text)) {
      validateNewLine(kind, line, knownCardIds);
    } else if (
      kind === "findings" &&
      line.cardIds.length === 0 &&
      FINDINGS_SECTIONS_WITH_CARDS.includes(line.section!) &&
      !previousTextsInCardSections.has(line.text)
    ) {
      throw new MemoryRewriteRejected(`${quote(line.text)} names no card.`);
    }
  }
  validateStatedLines(previous.lines, rewrite.lines, userStatements);
  if (kind === "findings") {
    const matches = matchFindings(previous.lines, rewrite.lines);
    for (const { previousLine, matchedLine } of matches) {
      if (previousLine.isDisputed && matchedLine !== undefined && !matchedLine.isDisputed) {
        throw new MemoryRewriteRejected(`${quote(matchedLine.text)} holds the disputed finding ${quote(previousLine.text)} without ${DISPUTED_MARK}.`);
      }
      if (matchedLine === undefined) {
        const pinnedCardId = previousLine.cardIds.find((cardId) => pinnedCardIds.has(cardId));
        if (pinnedCardId !== undefined) {
          throw new MemoryRewriteRejected(`${quote(previousLine.text)} was dropped, but it names the pinned card "${pinnedCardId}".`);
        }
      }
    }
  }
}

/**
 * Each cap holds unless the previous version already broke it: a run never makes a group of lines longer than its
 * cap, but may keep a group that the user's own lines made longer.
 */
function validateCaps(kind: MemoryFileKind, previousLines: readonly MemoryLine[], lines: readonly MemoryLine[]): void {
  // Lines outside the sections, as in an old free-text file, count in the largest group, where most of them go.
  const caps: { name: string; sections: readonly (string | undefined)[]; max: number }[] =
    kind === "findings"
      ? [{ name: "The findings note", sections: [...readSections(kind), undefined], max: MAX_FINDINGS_LINES }]
      : [
          { name: "Goal", sections: ["Goal"], max: MAX_GOAL_LINES },
          { name: "Goal, Open questions and Out of scope", sections: ["Goal", "Open questions", "Out of scope", undefined], max: MAX_INTEREST_PROFILE_LINES },
          { name: "How to show results", sections: ["How to show results"], max: MAX_HOW_TO_SHOW_RESULTS_LINES },
        ];
  for (const { name, sections, max } of caps) {
    const count = lines.filter((line) => sections.includes(line.section)).length;
    const previousCount = previousLines.filter((line) => sections.includes(line.section)).length;
    if (count > max && count > previousCount) {
      throw new MemoryRewriteRejected(`${name}: ${count} lines, more than ${max}.`);
    }
  }
}

function validateNewLine(kind: MemoryFileKind, line: MemoryLine, knownCardIds: ReadonlySet<string>): void {
  if (line.textWithoutCards.length > MAX_MEMORY_LINE_CHARACTERS) {
    throw new MemoryRewriteRejected(`${quote(line.text)} is longer than ${MAX_MEMORY_LINE_CHARACTERS} characters.`);
  }
  if (kind === "interest-profile") {
    if (line.cardIds.length > 0) throw new MemoryRewriteRejected(`${quote(line.text)} names cards; results go to the findings note.`);
    return;
  }
  if (line.cardIds.length === 0 && FINDINGS_SECTIONS_WITH_CARDS.includes(line.section!)) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names no card.`);
  }
  const unknownCardId = line.cardIds.find((cardId) => !knownCardIds.has(cardId));
  if (unknownCardId !== undefined) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names "${unknownCardId}", which is neither on the board nor a removed card.`);
  }
}

/**
 * Which stated lines a run may add, change or drop. The check cannot read meaning, so it counts statements: lines of
 * the log in the user's own words (a prompt, an answer to a question card, a reason, remake feedback, a search query) that the run learned from.
 * Each statement may add a few stated lines, since one prompt can state a goal, an exclusion and a way to show
 * results at once. A stated line changes or goes only by a statement newer than the user's last edit of the file,
 * since that edit already holds what the user stated before it; each such statement may change or drop a few. With
 * no statement, every stated line stays word for word in its section and the run adds none: that is the protection
 * that matters. A line that was outside the sections (an old free-text file) may move into any section.
 */
function validateStatedLines(previousLines: readonly MemoryLine[], lines: readonly MemoryLine[], userStatements: UserStatementCounts): void {
  const isSameStatement = (previousLine: MemoryLine, line: MemoryLine) =>
    line.text === previousLine.text && (previousLine.section === undefined || line.section === previousLine.section);
  const statedLines = lines.filter((line) => line.isStated);
  const previousStatedLines = previousLines.filter((line) => line.isStated);
  const changedLines = previousStatedLines.filter((previousLine) => !statedLines.some((line) => isSameStatement(previousLine, line)));
  const addedLines = statedLines.filter((line) => !previousStatedLines.some((previousLine) => isSameStatement(previousLine, line)));
  const { statements, statementsAfterLastEdit } = userStatements;
  if (changedLines.length > statementsAfterLastEdit * MAX_STATED_LINES_REPLACED_PER_STATEMENT) {
    throw new MemoryRewriteRejected(
      `${count(changedLines.length, "stated line")} changed or dropped, such as ${quote(changedLines[0]!.text)}; the user made ${count(statementsAfterLastEdit, "newer statement")}.`,
    );
  }
  if (addedLines.length > statements * MAX_STATED_LINES_ADDED_PER_STATEMENT) {
    throw new MemoryRewriteRejected(
      `${count(addedLines.length, "stated line")} added, such as ${quote(addedLines[0]!.text)}; the user made ${count(statements, "new statement")}.`,
    );
  }
}

/** The number with the noun, as "1 stated line" or "2 stated lines". */
function count(number: number, noun: string): string {
  return `${number} ${noun}${number === 1 ? "" : "s"}`;
}

/** The line in quotes, cut to a length that fits a one-line message. */
function quote(text: string): string {
  return JSON.stringify(text.length > 60 ? `${text.slice(0, 57)}...` : text);
}
