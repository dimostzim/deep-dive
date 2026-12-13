// The app's check of a run's rewrite of the interest profile or the findings note, before the rewrite is accepted.

import {
  applyStatedLineProposal,
  CLOSED_OPEN_QUESTIONS_FILE,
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
  type ClosedOpenQuestion,
  type MemoryFileKind,
  type MemoryLine,
  type StatedLineProposal,
} from "../shared/board-memory.ts";

/** What the user stated in the lines of the log that a run learned from. */
export interface UserStatements {
  /** How many lines can state something for the board; see `readUserStatements`. */
  statements: number;
  /** The question cards the user answered in them. */
  answeredQuestionIds: ReadonlySet<string>;
}

const OPEN_QUESTIONS = INTEREST_PROFILE_SECTIONS[1];
/** The kinds of the cards that can stand behind a finding: results, and the insight and direction cards that rest on them. */
const EVIDENCE_CARD_KINDS: readonly (string | undefined)[] = ["extracted", "computed", "insight", "direction", "user"];

/** A run's rewrite broke a rule of its file; the message says which, completing "The rewrite was not accepted: ". */
export class MemoryRewriteRejected extends Error {}

/** What the check of a rewrite knows of the board's cards. */
export interface MemoryCheckCards {
  /** The cards on the board and the removed cards, by id, with their kind; undefined for a removed card whose card record is gone. */
  knownCards: ReadonlyMap<string, string | undefined>;
  /**
   * The cards that are not shown because a source they were made from was removed or replaced by another version, or
   * because they rest on such a card: a finding loses their evidence, and a pinned one among them holds no finding.
   */
  sourceChangedCardIds: ReadonlySet<string>;
}

export interface MemoryRewrite extends MemoryCheckCards {
  kind: MemoryFileKind;
  /** The file when the run started. */
  previousText: string;
  /** The file the run left; undefined when it removed the file. */
  newText: string | undefined;
  /** The user's statements in the lines of the log the run learned from for this file; see `validateStatedLines`. */
  userStatements: UserStatements;
  /** The ids of the pinned cards: a finding that names one stays word for word in its section, unless its source changed (see `sourceChangedCardIds`). */
  pinnedCardIds: ReadonlySet<string>;
}

/** Throws MemoryRewriteRejected when the rewrite breaks a rule of its file. */
export function validateMemoryRewrite({ kind, previousText, newText, userStatements, knownCards, sourceChangedCardIds, pinnedCardIds }: MemoryRewrite): void {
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
      validateNewLine(kind, line, { knownCards, sourceChangedCardIds });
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
    const placeOf = (line: MemoryLine) => JSON.stringify([line.section, line.text]);
    const places = new Set(rewrite.lines.map(placeOf));
    const matches = matchFindings(previous.lines, rewrite.lines, new Set(knownCards.keys()));
    for (const { previousLine, matchedLine } of matches) {
      if (previousLine.isDisputed && matchedLine !== undefined && !matchedLine.isDisputed) {
        throw new MemoryRewriteRejected(`${quote(matchedLine.text)} holds the disputed finding ${quote(previousLine.text)} without ${DISPUTED_MARK}.`);
      }
      // Shared words only suggest that a reworded line holds the finding, so a finding behind a pinned card stays word for word.
      const pinnedCardId = previousLine.cardIds.find((cardId) => pinnedCardIds.has(cardId) && !sourceChangedCardIds.has(cardId));
      if (pinnedCardId !== undefined && !places.has(placeOf(previousLine))) {
        throw new MemoryRewriteRejected(
          `${quote(previousLine.text)} was ${matchedLine === undefined ? "dropped" : "reworded or moved"}, but it names the pinned card "${pinnedCardId}": keep it word for word in its section, and when a result contradicts it, mark it ${DISPUTED_MARK} and add the result as a finding of its own.`,
        );
      }
    }
  }
}

/**
 * What became of each inferred open question that a rewrite of the interest profile, `newText`, takes out of
 * `previousText`, read from the run's list `closedQuestions` (undefined when the run wrote none); throws
 * MemoryRewriteRejected when one has no entry, or its entry does not hold: a line of the findings note as the app keeps
 * it, `findingsText`, answers it, or the user put it out of scope in a statement, or another open question of the
 * rewrite replaces it. Moving the question to another section, such as Out of scope, also takes it out; a stated open
 * question is left to `validateStatedLines`.
 */
export function readClosedOpenQuestions(
  previousText: string,
  newText: string,
  closedQuestions: unknown,
  findingsText: string,
  userStatements: UserStatements,
): ClosedOpenQuestion[] {
  if (closedQuestions !== undefined && !Array.isArray(closedQuestions)) throw new MemoryRewriteRejected(`${CLOSED_OPEN_QUESTIONS_FILE} is not a JSON list.`);
  const newLines = parseMemoryFile("interest-profile", newText).lines;
  const openQuestionTexts = new Set(newLines.filter((line) => line.section === OPEN_QUESTIONS).map((line) => line.text));
  const findingLines = parseMemoryFile("findings", findingsText).lines;
  return parseMemoryFile("interest-profile", previousText)
    .lines.filter((line) => line.section === OPEN_QUESTIONS && !line.isStated && !openQuestionTexts.has(line.text))
    .map(({ text: question }) => {
      const entry: unknown = (closedQuestions ?? []).find((candidate: unknown) => isObject(candidate) && candidate.question === question);
      if (!isObject(entry)) {
        throw new MemoryRewriteRejected(
          `the open question ${quote(question)} was taken out, but ${CLOSED_OPEN_QUESTIONS_FILE} does not say which finding answers it, that the user put it out of scope, or which open question replaces it.`,
        );
      }
      const { finding, outOfScope, rewordedAs } = entry;
      if (typeof finding === "string") {
        const findingText = finding.replace(/\s+/g, " ").trim();
        const findingLine = findingLines.find((line) => line.text === findingText || line.textWithoutCards.trim() === findingText);
        if (findingLine === undefined) throw new MemoryRewriteRejected(`the finding that answers the open question ${quote(question)} is not a line of the findings note: ${quote(finding)}.`);
        if (findingLine.isDisputed) throw new MemoryRewriteRejected(`the finding that answers the open question ${quote(question)} is disputed: ${quote(findingLine.text)}.`);
        return { question, finding: findingLine.text };
      }
      if (typeof outOfScope === "string") {
        if (userStatements.statements === 0) throw new MemoryRewriteRejected(`the open question ${quote(question)} was put out of scope, but the user made no new statement.`);
        if (outOfScope.trim() === "" || outOfScope.includes("\n") || outOfScope.length > MAX_MEMORY_LINE_CHARACTERS) {
          throw new MemoryRewriteRejected(`what put the open question ${quote(question)} out of scope is not one line of at most ${MAX_MEMORY_LINE_CHARACTERS} characters.`);
        }
        return { question, outOfScope: outOfScope.trim() };
      }
      if (typeof rewordedAs === "string") {
        const rewordedText = rewordedAs.replace(/\s+/g, " ").trim();
        if (!newLines.some((line) => line.section === OPEN_QUESTIONS && line.text === rewordedText)) {
          throw new MemoryRewriteRejected(`the open question ${quote(question)} was reworded as ${quote(rewordedAs)}, which is not an open question of the rewrite.`);
        }
        return { question, rewordedAs: rewordedText };
      }
      throw new MemoryRewriteRejected(`the entry of ${CLOSED_OPEN_QUESTIONS_FILE} for the open question ${quote(question)} has no "finding", "outOfScope" or "rewordedAs".`);
    });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Throws MemoryRewriteRejected when the interest profile `profileText` with the proposal applied breaks a cap that
 * `profileText` holds, such as a waiting line that would make a second Goal; returns the changed profile.
 */
export function applyStatedLineProposalWithinCaps(profileText: string, proposal: StatedLineProposalChange): string {
  const text = applyStatedLineProposal(profileText, proposal);
  validateCaps("interest-profile", parseMemoryFile("interest-profile", profileText).lines, parseMemoryFile("interest-profile", text).lines);
  return text;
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

function validateNewLine(kind: MemoryFileKind, line: MemoryLine, { knownCards, sourceChangedCardIds }: MemoryCheckCards): void {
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
  const sourceChangedCardId = line.cardIds.find((cardId) => sourceChangedCardIds.has(cardId));
  if (sourceChangedCardId !== undefined) {
    throw new MemoryRewriteRejected(
      `${quote(line.text)} names "${sourceChangedCardId}", which is not shown because a source it was made from was removed or replaced by another version; name cards made from the sources as they are now, or let the finding leave the note.`,
    );
  }
  const unknownCardId = line.cardIds.find((cardId) => !knownCards.has(cardId));
  if (unknownCardId !== undefined) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names "${unknownCardId}", which is neither on the board nor a removed card.`);
  }
  const questionCardId = line.cardIds.find((cardId) => knownCards.get(cardId) === "question");
  if (questionCardId !== undefined) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names the question card "${questionCardId}"; a question is not evidence.`);
  }
  if (FINDINGS_SECTIONS_WITH_CARDS.includes(line.section!) && !line.cardIds.some((cardId) => EVIDENCE_CARD_KINDS.includes(knownCards.get(cardId)!))) {
    throw new MemoryRewriteRejected(`${quote(line.text)} names no card that holds a result or leads to one; a suggestion card is not evidence.`);
  }
}

/**
 * Which stated lines a run may add, change or drop. A run never drops or rewords a stated line, or moves it to another
 * section: only the user changes it. The one exception is a line that names a question card at its end: a later
 * answer to that question card replaces it, so it may change or go when the run learned from an answer to that card.
 * Each statement, a line of the log that can state something for the board (a prompt, an answer to a question card, or
 * a reason or remake feedback the user applied across the board), may add a few stated lines, since one prompt can
 * state a goal, an exclusion and a way to show results at once; a new line that names a question card needs an answer
 * to that card. A line that was outside the sections (an old free-text file) may move into any section.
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

/** A run's proposal to change a stated line, as the run writes it; the app adds its id and time. */
export type StatedLineProposalChange = Pick<StatedLineProposal, "statedLine" | "newText" | "reason" | "waitingLine">;

/**
 * Reads one proposal of a run to change a stated line of the interest profile, `profileText`, and throws
 * MemoryRewriteRejected when it breaks a rule: it names a stated line word for word, gives a reason of one line, and
 * either a new text for the line or none, which retires it. A waiting line, a new stated line that had no room, goes
 * only with a retirement, only when the user made a statement in the lines of the log the run learned from, and only
 * when accepting the proposal keeps the caps of the profile.
 */
export function parseStatedLineProposal(proposal: unknown, profileText: string, userStatements: UserStatements): StatedLineProposalChange {
  if (typeof proposal !== "object" || proposal === null || Array.isArray(proposal)) throw new MemoryRewriteRejected("a proposal is not a JSON object.");
  const { statedLine, newText, reason, waitingLine } = proposal as Record<string, unknown>;
  if (typeof statedLine !== "string") throw new MemoryRewriteRejected('a proposal has no "statedLine".');
  const profileLine = parseMemoryFile("interest-profile", profileText).lines.find((line) => line.isStated && line.text === statedLine);
  if (profileLine === undefined) throw new MemoryRewriteRejected(`${quote(statedLine)} is not a stated line of the interest profile.`);
  if (typeof reason !== "string" || reason.trim() === "" || reason.includes("\n") || reason.length > MAX_MEMORY_LINE_CHARACTERS) {
    throw new MemoryRewriteRejected(`the proposal about ${quote(statedLine)} has no reason of one line of at most ${MAX_MEMORY_LINE_CHARACTERS} characters.`);
  }
  if (newText !== undefined) {
    if (waitingLine !== undefined) throw new MemoryRewriteRejected(`the proposal about ${quote(statedLine)} replaces the line and also has a waiting line.`);
    const line = parseProposedLine(newText, profileLine.section ?? INTEREST_PROFILE_SECTIONS[1]);
    if (line.text === statedLine) throw new MemoryRewriteRejected(`the proposal about ${quote(statedLine)} replaces it with the same text.`);
    return { statedLine, newText: line.text, reason: reason.trim() };
  }
  if (waitingLine === undefined) return { statedLine, reason: reason.trim() };
  const { section, text } = (typeof waitingLine === "object" && waitingLine !== null ? waitingLine : {}) as Record<string, unknown>;
  const sectionName = INTEREST_PROFILE_SECTIONS.find((name) => typeof section === "string" && name.toLowerCase() === section.toLowerCase());
  if (sectionName === undefined) throw new MemoryRewriteRejected(`the waiting line of the proposal about ${quote(statedLine)} names no section of the interest profile.`);
  if (userStatements.statements === 0) throw new MemoryRewriteRejected(`the proposal about ${quote(statedLine)} has a waiting line, but the user made no new statement.`);
  const change = { statedLine, reason: reason.trim(), waitingLine: { section: sectionName, text: parseProposedLine(text, sectionName).text } };
  try {
    applyStatedLineProposalWithinCaps(profileText, change);
  } catch (error) {
    if (!(error instanceof MemoryRewriteRejected)) throw error;
    throw new MemoryRewriteRejected(`accepting the proposal about ${quote(statedLine)} would leave ${error.message}`);
  }
  return change;
}

/** A proposed text read as a line of its section, which must be one new line of the interest profile. */
function parseProposedLine(text: unknown, section: string): MemoryLine {
  if (typeof text !== "string" || text.trim() === "" || text.includes("\n")) throw new MemoryRewriteRejected("a proposed line is not one line of text.");
  const line = parseMemoryFile("interest-profile", `## ${section}\n- ${text}`).lines[0]!;
  validateNewLine("interest-profile", line, { knownCards: new Map(), sourceChangedCardIds: new Set() });
  return line;
}

/** The number with the noun, as "1 stated line" or "2 stated lines". */
function count(number: number, noun: string): string {
  return `${number} ${noun}${number === 1 ? "" : "s"}`;
}

/** The line in quotes, cut to a length that fits a one-line message. */
function quote(text: string): string {
  return JSON.stringify(text.length > 60 ? `${text.slice(0, 57)}...` : text);
}
