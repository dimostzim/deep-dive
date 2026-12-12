// The app's check of a run's rewrite of the interest profile or the findings note, before the rewrite is accepted.

import {
  DISPUTED_MARK,
  FINDINGS_SECTIONS_WITH_CARDS,
  INTEREST_PROFILE_SECTIONS,
  matchFindings,
  MAX_FINDINGS_LINES,
  MAX_GOAL_LINES,
  MAX_HOW_TO_SHOW_RESULTS_LINES,
  MAX_INTEREST_PROFILE_LINES,
  MAX_MEMORY_LINE_CHARACTERS,
  MAX_STATED_LINES_ADDED_PER_STATEMENT,
  parseMemoryFile,
  readSections,
  type MemoryFileKind,
  type MemoryLine,
} from "../shared/board-memory.ts";

/** What the user stated in the lines of the log that a run learned from. */
export interface UserStatements {
  /** How many lines are in the user's own words. */
  statements: number;
  /** The question cards the user answered in them. */
  answeredQuestionIds: ReadonlySet<string>;
}

const OPEN_QUESTIONS = INTEREST_PROFILE_SECTIONS[1];

/** A run's rewrite broke a rule of its file; the message says which, completing "The rewrite was not accepted: ". */
export class MemoryRewriteRejected extends Error {}

export interface MemoryRewrite {
  kind: MemoryFileKind;
  /** The file when the run started. */
  previousText: string;
  /** The file the run left; undefined when it removed the file. */
  newText: string | undefined;
  /** The user's statements in the lines of the log the run learned from for this file; see `validateStatedLines`. */
  userStatements: UserStatements;
  /** The cards on the board and the removed cards, by id, with their kind; undefined for a removed card whose card record is gone. */
  knownCards: ReadonlyMap<string, string | undefined>;
  /** The ids of the pinned cards: a finding that names one is never dropped. */
  pinnedCardIds: ReadonlySet<string>;
}

/** Throws MemoryRewriteRejected when the rewrite breaks a rule of its file. */
export function validateMemoryRewrite({ kind, previousText, newText, userStatements, knownCards, pinnedCardIds }: MemoryRewrite): void {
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
      validateNewLine(kind, line, knownCards);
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
 * Throws MemoryRewriteRejected when a rewrite of the interest profile takes out an open question, which may leave it
 * only for the findings note: used when the run's rewrite of the findings note was not accepted. Moving the question
 * to another section, such as Out of scope, is not taking it out.
 */
export function validateOpenQuestionsKept(previousText: string, newText: string): void {
  const texts = new Set(parseMemoryFile("interest-profile", newText).lines.map((line) => line.text));
  const closedQuestion = parseMemoryFile("interest-profile", previousText).lines.find((line) => line.section === OPEN_QUESTIONS && !texts.has(line.text));
  if (closedQuestion !== undefined) {
    throw new MemoryRewriteRejected(`the open question ${quote(closedQuestion.text)} was taken out, but the rewrite of the findings note, where it goes, was not accepted.`);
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

function validateNewLine(kind: MemoryFileKind, line: MemoryLine, knownCards: ReadonlyMap<string, string | undefined>): void {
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
  const unknownCardId = line.cardIds.find((cardId) => !knownCards.has(cardId));
  if (unknownCardId !== undefined) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names "${unknownCardId}", which is neither on the board nor a removed card.`);
  }
  const questionCardId = line.cardIds.find((cardId) => knownCards.get(cardId) === "question");
  if (questionCardId !== undefined) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names the question card "${questionCardId}"; a question is not evidence.`);
  }
}

/**
 * Which stated lines a run may add, change or drop. A run never drops or rewords a stated line, or moves it to another
 * section: only the user changes it. The one exception is a line that names a question card at its end: a later
 * answer to that question card replaces it, so it may change or go when the run learned from an answer to that card.
 * Each statement, a line of the log in the user's own words (a prompt, an answer to a question card, a reason,
 * remake feedback, a search query), may add a few stated lines, since one prompt can state a goal, an exclusion and a
 * way to show results at once; a new line that names a question card needs an answer to that card. A line that was
 * outside the sections (an old free-text file) may move into any section.
 */
function validateStatedLines(previousLines: readonly MemoryLine[], lines: readonly MemoryLine[], userStatements: UserStatements): void {
  const isSameStatement = (previousLine: MemoryLine, line: MemoryLine) =>
    line.text === previousLine.text && (previousLine.section === undefined || line.section === previousLine.section);
  const { statements, answeredQuestionIds } = userStatements;
  const isAnswered = (line: MemoryLine) => line.questionId !== undefined && answeredQuestionIds.has(line.questionId);
  const statedLines = lines.filter((line) => line.isStated);
  const previousStatedLines = previousLines.filter((line) => line.isStated);
  const changedLine = previousStatedLines.find(
    (previousLine) => !isAnswered(previousLine) && !statedLines.some((line) => isSameStatement(previousLine, line)),
  );
  if (changedLine !== undefined) {
    throw new MemoryRewriteRejected(`the stated line ${quote(changedLine.text)} was changed or dropped; only the user changes a stated line.`);
  }
  const addedLines = statedLines.filter((line) => !previousStatedLines.some((previousLine) => isSameStatement(previousLine, line)));
  const unansweredLine = addedLines.find((line) => line.questionId !== undefined && !isAnswered(line));
  if (unansweredLine !== undefined) {
    throw new MemoryRewriteRejected(`${quote(unansweredLine.text)} names the question card "${unansweredLine.questionId}", which the user did not answer in these lines of the log.`);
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
