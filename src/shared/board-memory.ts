// The two files of a board's memory that runs rewrite, the interest profile and the findings note: their
// sections, marks and caps, and how their text is read.

export const MEMORY_FILE_KINDS = ["interest-profile", "findings"] as const;
/** Which of the two files. */
export type MemoryFileKind = (typeof MEMORY_FILE_KINDS)[number];

/**
 * The findings that runs dropped from the findings note, oldest first, one per line, as "- 2026-12-11 Established:
 * <the line with its marks>". Only the app writes it, in app-private state; the copy in the board folder is for runs and the user to read.
 */
export const FINDINGS_ARCHIVE_FILE = "findings-archive.md";

/** The name of each file in a sentence for the user. */
export const MEMORY_FILE_NAMES: Record<MemoryFileKind, string> = { "interest-profile": "interest profile", findings: "findings note" };

export const INTEREST_PROFILE_SECTIONS = ["Goal", "Open questions", "Out of scope", "How to show results"] as const;
export const FINDINGS_SECTIONS = ["Established", "Negative results", "Dead ends"] as const;
/** The findings sections in which every finding names the cards behind it. */
export const FINDINGS_SECTIONS_WITH_CARDS: readonly string[] = ["Established", "Negative results"];

/** Marks a line that holds what the user said; a line without it was written by a run. */
export const STATED_MARK = "[stated]";
/** Marks a finding that the user called wrong, or a finding behind a pinned card that a later result contradicts. */
export const DISPUTED_MARK = "[disputed]";

/** Lines of Goal. */
export const MAX_GOAL_LINES = 1;
/** Lines of Goal, Open questions and Out of scope together. */
export const MAX_INTEREST_PROFILE_LINES = 10;
/** Lines of How to show results. */
export const MAX_HOW_TO_SHOW_RESULTS_LINES = 3;
/** Lines of the findings note. */
export const MAX_FINDINGS_LINES = 30;
/** Stated lines that one statement of the user may add; one statement can name a goal, an exclusion and a way to show results at once. */
export const MAX_STATED_LINES_ADDED_PER_STATEMENT = 3;
/** Characters of one line, not counting its marks and the card ids at its end. */
export const MAX_MEMORY_LINE_CHARACTERS = 200;
/** Proposals to change a stated line that the board memory drawer shows at once; the others wait behind them. */
export const MAX_SHOWN_STATED_LINE_PROPOSALS = 3;

/** One line of either file below a heading or loose, such as "- [stated] Does p16 rise before p21?". */
export interface MemoryLine {
  /** Its section; undefined outside the sections of the file, as every line of an old free-text file is. */
  section: string | undefined;
  /** The line without its bullet and marks, with runs of white space made one space: two lines say the same when their texts are equal. */
  text: string;
  /** The text without the card ids or the question card at its end. */
  textWithoutCards: string;
  /** The card ids it names at its end, as "(cards: fig-2a, growth-rates)". */
  cardIds: string[];
  /** The question card whose answer the line holds, named at its end as "(question: growth-question)". */
  questionId?: string;
  /** Marked stated, or outside the sections: such a line was written by the user, in an old free-text file or above the headings. */
  isStated: boolean;
  isDisputed: boolean;
}

/**
 * A run's proposal to change a stated line of the interest profile, which waits until the user accepts it or keeps the
 * line: a run never changes a stated line itself.
 */
export interface StatedLineProposal {
  id: string;
  /** The text of the stated line, word for word. */
  statedLine: string;
  /** The text that replaces the stated line; absent when the proposal retires it. */
  newText?: string;
  /** One sentence that names what changed, such as a later prompt that contradicts the line. */
  reason: string;
  /** A new stated line that had no room in the profile: it takes the place of the retired line when the user accepts. */
  waitingLine?: { section: string; text: string };
  /** When the app received it, as an ISO date. */
  time: string;
  /** The last line of the log of interactions that the run learned from; absent in a proposal received before the app kept it. */
  learnedUpToLine?: number;
}

/**
 * The file next to a run's rewrite of the interest profile that says what became of each inferred open question the
 * rewrite takes out: a JSON list of ClosedOpenQuestion.
 */
export const CLOSED_OPEN_QUESTIONS_FILE = "closed-open-questions.json";

/** An inferred open question that a run's rewrite took out of the interest profile, with what became of it. */
export type ClosedOpenQuestion =
  /** `finding` is the text of the line of the findings note that answers it. */
  | { question: string; finding: string }
  /** `outOfScope` is what the user said that put it out of scope. */
  | { question: string; outOfScope: string }
  /** `rewordedAs` is the text of the open question that replaces it. */
  | { question: string; rewordedAs: string };

/** A stated line that left the interest profile, from its version history. */
export interface EarlierDecision {
  /** Its section; undefined for a line of an old free-text profile. */
  section: string | undefined;
  text: string;
  /** When it last left the profile, as an ISO date. */
  time: string;
}

export interface MemoryFile {
  lines: MemoryLine[];
  /** Headings that are not sections of the file, or repeat one. */
  badHeadings: string[];
}

const HEADING_PATTERN = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const BULLET_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+/;
const MARK_PATTERN = /^\[(stated|disputed)\]\s*/i;
const CARD_LIST_PATTERN = /\s*\(cards?:\s*([^()]*)\)$/i;
const QUESTION_PATTERN = /\s*\(question:\s*([A-Za-z0-9][A-Za-z0-9_-]*)\)$/i;

/** Reads the file's text; lines and headings it does not expect are kept as they are, for the check to judge. */
export function parseMemoryFile(kind: MemoryFileKind, text: string): MemoryFile {
  const lines: MemoryLine[] = [];
  const badHeadings: string[] = [];
  for (const entry of scanMemoryFile(kind, text)) {
    if (entry.badHeading !== undefined) badHeadings.push(entry.badHeading);
    if (entry.line !== undefined) lines.push(entry.line);
  }
  return { lines, badHeadings };
}

/**
 * The user's edit with the stated mark added to every line in a section that the user added, changed or moved to
 * another section. A line whose text is in the same section of the previous version keeps the marks the user left on
 * it, so the user can also take a mark off.
 */
export function markUserEdit(kind: MemoryFileKind, previousText: string, editedText: string): string {
  const placeOf = (line: MemoryLine) => JSON.stringify([line.section, line.text]);
  const previousPlaces = new Set(parseMemoryFile(kind, previousText).lines.map(placeOf));
  return scanMemoryFile(kind, editedText)
    .map(({ rawLine, line }) => {
      if (line === undefined || line.isStated || previousPlaces.has(placeOf(line))) return rawLine;
      const bullet = BULLET_PATTERN.exec(rawLine)?.[0] ?? "- ";
      return `${bullet}${STATED_MARK} ${rawLine.replace(BULLET_PATTERN, "").trim()}`;
    })
    .join("\n");
}

/**
 * The interest profile with the proposal applied as the user's own edit: the stated line takes the new text and keeps
 * its section and mark, or leaves, and a waiting line joins its section as a stated line.
 */
export function applyStatedLineProposal(text: string, proposal: Pick<StatedLineProposal, "statedLine" | "newText" | "waitingLine">): string {
  const entries = scanMemoryFile("interest-profile", text);
  const index = entries.findIndex(({ line }) => line?.isStated === true && line.text === proposal.statedLine);
  if (index === -1) throw new Error(`The interest profile has no stated line ${JSON.stringify(proposal.statedLine)}.`);
  const { rawLine, line } = entries[index]!;
  const rawLines = entries.map((entry) => entry.rawLine);
  if (proposal.newText === undefined) rawLines.splice(index, 1);
  else rawLines[index] = `${BULLET_PATTERN.exec(rawLine)?.[0] ?? "- "}${formatMemoryLine({ ...line!, text: proposal.newText, isStated: true })}`;
  const changedText = rawLines.join("\n");
  return proposal.waitingLine === undefined ? changedText : addStatedLine(changedText, proposal.waitingLine.section, proposal.waitingLine.text);
}

/** The interest profile with a stated line added at the end of its section; a missing section is added at the end. */
export function addStatedLine(text: string, section: string, lineText: string): string {
  const newRawLine = `- ${STATED_MARK} ${lineText}`;
  const entries = scanMemoryFile("interest-profile", text);
  let insertAt: number | undefined;
  let isInSection = false;
  for (const [index, { rawLine, line }] of entries.entries()) {
    const heading = HEADING_PATTERN.exec(rawLine)?.[1];
    if (heading !== undefined) {
      isInSection = insertAt === undefined && heading.toLowerCase() === section.toLowerCase();
      if (isInSection) insertAt = index + 1;
    } else if (isInSection && line !== undefined) {
      insertAt = index + 1;
    }
  }
  if (insertAt === undefined) return text.trim() === "" ? `## ${section}\n${newRawLine}\n` : `${text.replace(/\n*$/, "\n")}\n## ${section}\n${newRawLine}\n`;
  const rawLines = entries.map((entry) => entry.rawLine);
  rawLines.splice(insertAt, 0, newRawLine);
  return rawLines.join("\n");
}

/**
 * The stated lines that left the interest profile in its versions, oldest first, and are not in the last version, newest
 * first, each with when it last left. A line that holds an answer to a question card that a line of the last version
 * answers again is left out: the later answer replaced it.
 */
export function findEarlierDecisions(versions: readonly { time: string; text: string }[]): EarlierDecision[] {
  const decisions = new Map<string, EarlierDecision>();
  let previousLines: MemoryLine[] = [];
  for (const { time, text } of versions) {
    const lines = parseMemoryFile("interest-profile", text).lines;
    const texts = new Set(lines.map((line) => line.text));
    for (const line of previousLines) {
      if (line.isStated && !texts.has(line.text)) decisions.set(line.text, { section: line.section, text: line.text, time });
    }
    for (const text of texts) decisions.delete(text);
    previousLines = lines;
  }
  const answeredQuestionIds = new Set(previousLines.flatMap((line) => (line.questionId === undefined ? [] : [line.questionId])));
  return [...decisions.values()]
    .filter((decision) => {
      const questionId = QUESTION_PATTERN.exec(decision.text)?.[1];
      return questionId === undefined || !answeredQuestionIds.has(questionId);
    })
    .sort((a, b) => b.time.localeCompare(a.time));
}

/**
 * The lines as the file's text: every section in its order, each line after a dash with its marks. Lines outside the
 * sections are not written.
 */
export function formatMemoryFile(kind: MemoryFileKind, lines: readonly MemoryLine[]): string {
  return readSections(kind)
    .map((section) => {
      const items = lines
        .filter((line) => line.section === section)
        .map((line) => `- ${formatMemoryLine(line)}\n`);
      return `## ${section}\n${items.join("")}`;
    })
    .join("\n");
}

/**
 * Share of the words without cards of the shorter of two lines that the other line must hold for them to count as the
 * same finding. A line made only of words of the other cannot state something else.
 */
const SAME_FINDING_WORD_SHARE = 0.6;

/** One line of the previous findings note paired with the new line that holds it, or undefined when dropped/unmatched. */
export interface FindingMatch {
  previousLine: MemoryLine;
  matchedLine: MemoryLine | undefined;
}

/**
 * Matches each line of the previous version of the findings note to the line of the new version that holds it. A
 * match on shared words only suggests that a reworded line holds the finding: the app keeps the earlier wording in the
 * findings archive, and a finding behind a pinned card may not be reworded.
 * Exact text matches are paired one-to-one first so unchanged lines consume themselves and cannot mask a dropped
 * sibling citing the same card. Remaining lines match unconsumed new lines one-to-one, and only when the words agree
 * (SAME_FINDING_WORD_SHARE), so a line that names the same card but says something else holds no finding; a single new line holds
 * multiple previous lines only when every pair of those previous lines cites disjoint non-empty card sets (no
 * card in common) that the new line unites, and then only those whose words it keeps (at least
 * SAME_FINDING_WORD_SHARE of them); the others stay unmatched. When multiple previous lines whose card sets share a card compete for
 * one unconsumed new line, at most one matches if it uniquely meets the word-overlap threshold;
 * otherwise they remain unmatched so protected originals are retained and unmatched wording is archived.
 * Of the cards a previous line names, only those in `namableCardIds`, the cards that a new line may name, count.
 */
export function matchFindings(originalPreviousLines: readonly MemoryLine[], lines: readonly MemoryLine[], namableCardIds: ReadonlySet<string>): FindingMatch[] {
  const previousLines = originalPreviousLines.map((line) => ({ ...line, cardIds: line.cardIds.filter((cardId) => namableCardIds.has(cardId)) }));
  const matchedNewIdx = new Array<number | undefined>(previousLines.length).fill(undefined);
  const consumedNew = new Set<number>();

  // Pass 1: exact text matches, preferring exact (section, isDisputed), then exact section, then exact text.
  const exactPasses: ((prev: MemoryLine, next: MemoryLine) => boolean)[] = [
    (prev, next) => next.text === prev.text && next.section === prev.section && next.isDisputed === prev.isDisputed,
    (prev, next) => next.text === prev.text && next.section === prev.section,
    (prev, next) => next.text === prev.text,
  ];
  for (const matches of exactPasses) {
    for (let prevIdx = 0; prevIdx < previousLines.length; prevIdx++) {
      if (matchedNewIdx[prevIdx] !== undefined) continue;
      const prev = previousLines[prevIdx]!;
      const newIdx = lines.findIndex((line, idx) => !consumedNew.has(idx) && matches(prev, line));
      if (newIdx !== -1) {
        matchedNewIdx[prevIdx] = newIdx;
        consumedNew.add(newIdx);
      }
    }
  }

  // Pass 2: fuzzy matches on remaining previous lines against unconsumed new lines.
  const assignedPrev = new Set<number>();
  let madeProgress = true;
  while (madeProgress) {
    madeProgress = false;
    for (let newIdx = 0; newIdx < lines.length; newIdx++) {
      if (consumedNew.has(newIdx)) continue;
      const newLine = lines[newIdx]!;
      const availablePrevs: number[] = [];
      for (let prevIdx = 0; prevIdx < previousLines.length; prevIdx++) {
        if (matchedNewIdx[prevIdx] !== undefined || assignedPrev.has(prevIdx)) continue;
        if (isSameFinding(previousLines[prevIdx]!, newLine)) availablePrevs.push(prevIdx);
      }
      if (availablePrevs.length === 0) continue;
      if (availablePrevs.length === 1) {
        const prevIdx = availablePrevs[0]!;
        // A line that only shares the cards of a finding but says something else does not hold it.
        if (wordOverlapShare(previousLines[prevIdx]!, newLine) < SAME_FINDING_WORD_SHARE) continue;
        matchedNewIdx[prevIdx] = newIdx;
        assignedPrev.add(prevIdx);
        consumedNew.add(newIdx);
        madeProgress = true;
        continue;
      }
      if (areDisjointCardSets(availablePrevs.map((idx) => previousLines[idx]!))) {
        // A line that only took over the cards of a finding hides that the finding was dropped.
        const heldPrevs = availablePrevs.filter((prevIdx) => wordOverlapShare(previousLines[prevIdx]!, newLine) >= SAME_FINDING_WORD_SHARE);
        if (heldPrevs.length === 0) continue;
        for (const prevIdx of heldPrevs) {
          matchedNewIdx[prevIdx] = newIdx;
          assignedPrev.add(prevIdx);
        }
        consumedNew.add(newIdx);
        madeProgress = true;
        continue;
      }
      const scored = availablePrevs
        .map((prevIdx) => ({ prevIdx, overlap: wordOverlapShare(previousLines[prevIdx]!, newLine) }))
        .sort((a, b) => b.overlap - a.overlap);
      const best = scored[0]!;
      const runnerUp = scored[1]!;
      if (best.overlap >= SAME_FINDING_WORD_SHARE && best.overlap > runnerUp.overlap) {
        matchedNewIdx[best.prevIdx] = newIdx;
        assignedPrev.add(best.prevIdx);
        consumedNew.add(newIdx);
        madeProgress = true;
      }
    }
  }

  return originalPreviousLines.map((previousLine, idx) => ({
    previousLine,
    matchedLine: matchedNewIdx[idx] === undefined ? undefined : lines[matchedNewIdx[idx]!],
  }));
}

/** The lines of the previous version of the findings note that no line of the new version holds (see `matchFindings`). */
export function findDroppedFindings(previousLines: readonly MemoryLine[], lines: readonly MemoryLine[], namableCardIds: ReadonlySet<string>): MemoryLine[] {
  return matchFindings(previousLines, lines, namableCardIds)
    .filter((match) => match.matchedLine === undefined)
    .map((match) => match.previousLine);
}

/**
 * Whether a line of a new version of the findings note can hold a line of the previous version, however a run reworded
 * it: it has the same text, or names every card the previous line names, or, for a previous line that names no card,
 * is in the same section and shares at least SAME_FINDING_WORD_SHARE of its words. A line that names the cards must still
 * share the words to hold the finding (see `matchFindings`).
 */
export function isSameFinding(previousLine: MemoryLine, line: MemoryLine): boolean {
  if (line.text === previousLine.text) return true;
  if (previousLine.cardIds.length > 0) return previousLine.cardIds.every((cardId) => line.cardIds.includes(cardId));
  if (line.section !== previousLine.section) return false;
  return wordOverlapShare(previousLine, line) >= SAME_FINDING_WORD_SHARE;
}

function areDisjointCardSets(lines: readonly MemoryLine[]): boolean {
  if (lines.some((line) => line.cardIds.length === 0)) return false;
  const seen = new Set<string>();
  for (const line of lines) {
    for (const cardId of new Set(line.cardIds)) {
      if (seen.has(cardId)) return false;
      seen.add(cardId);
    }
  }
  return true;
}

/** The share of the words of the shorter line that the other line holds; see SAME_FINDING_WORD_SHARE. */
function wordOverlapShare(previousLine: MemoryLine, line: MemoryLine): number {
  const previousWords = readWords(previousLine.textWithoutCards);
  const words = readWords(line.textWithoutCards);
  const shorterSize = Math.min(previousWords.size, words.size);
  if (shorterSize === 0) return 0;
  return [...previousWords].filter((word) => words.has(word)).length / shorterSize;
}

/** The distinct words of the text, in lower case. */
function readWords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** The line with its marks, without its bullet, such as "[stated] Does p16 rise before p21?". */
export function formatMemoryLine(line: MemoryLine): string {
  return `${line.isStated ? `${STATED_MARK} ` : ""}${line.isDisputed ? `${DISPUTED_MARK} ` : ""}${line.text}`;
}

/** The sections of the file, in their order. */
export function readSections(kind: MemoryFileKind): readonly string[] {
  return kind === "interest-profile" ? INTEREST_PROFILE_SECTIONS : FINDINGS_SECTIONS;
}

/** Each line of the text with what it holds: a line of the file, a heading that is not a section, or neither. */
function scanMemoryFile(kind: MemoryFileKind, text: string): { rawLine: string; line?: MemoryLine; badHeading?: string }[] {
  const sections = readSections(kind);
  const seenSections = new Set<string>();
  let section: string | undefined;
  return text.split("\n").map((rawLine) => {
    const heading = HEADING_PATTERN.exec(rawLine)?.[1];
    if (heading !== undefined) {
      section = sections.find((name) => name.toLowerCase() === heading.toLowerCase());
      const isBad = section === undefined || seenSections.has(section);
      if (section !== undefined) seenSections.add(section);
      return isBad ? { rawLine, badHeading: heading } : { rawLine };
    }
    if (rawLine.trim() === "") return { rawLine };
    return { rawLine, line: parseLine(rawLine, section) };
  });
}

function parseLine(rawLine: string, section: string | undefined): MemoryLine {
  let rest = rawLine.replace(BULLET_PATTERN, "").trim();
  let isStated = section === undefined;
  let isDisputed = false;
  for (let mark = MARK_PATTERN.exec(rest); mark !== null; mark = MARK_PATTERN.exec(rest)) {
    if (mark[1]!.toLowerCase() === "stated") isStated = true;
    else isDisputed = true;
    rest = rest.slice(mark[0].length);
  }
  const text = rest.replace(/\s+/g, " ").trim();
  const cardList = CARD_LIST_PATTERN.exec(text);
  const question = QUESTION_PATTERN.exec(text);
  const end = cardList ?? question;
  return {
    section,
    text,
    textWithoutCards: end === null ? text : text.slice(0, end.index),
    cardIds: cardList === null ? [] : cardList[1]!.split(",").map((cardId) => cardId.trim()).filter((cardId) => cardId !== ""),
    ...(question === null ? {} : { questionId: question[1]! }),
    isStated,
    isDisputed,
  };
}
