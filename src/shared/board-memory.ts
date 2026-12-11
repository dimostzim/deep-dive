// The two files of a board's memory that runs rewrite, the interest profile and the findings note: their
// sections, marks and caps, and how their text is read.

export const MEMORY_FILE_KINDS = ["interest-profile", "findings"] as const;
/** Which of the two files. */
export type MemoryFileKind = (typeof MEMORY_FILE_KINDS)[number];

/** The name of each file in a sentence for the user. */
export const MEMORY_FILE_NAMES: Record<MemoryFileKind, string> = { "interest-profile": "interest profile", findings: "findings note" };

export const INTEREST_PROFILE_SECTIONS = ["Goal", "Open questions", "Out of scope", "How to show results"] as const;
export const FINDINGS_SECTIONS = ["Established", "Negative results", "Dead ends"] as const;
/** The findings sections in which every finding names the cards behind it. */
export const FINDINGS_SECTIONS_WITH_CARDS: readonly string[] = ["Established", "Negative results"];

/** Marks a line that holds what the user said; a line without it was written by a run. */
export const STATED_MARK = "[stated]";
/** Marks a finding that the user called wrong. */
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
/** Stated lines that one statement of the user, made after the user's last edit of the file, may change or drop. */
export const MAX_STATED_LINES_REPLACED_PER_STATEMENT = 2;
/** Characters of one line, not counting its marks and the card ids at its end. */
export const MAX_MEMORY_LINE_CHARACTERS = 200;

/** One line of either file below a heading or loose, such as "- [stated] Does p16 rise before p21?". */
export interface MemoryLine {
  /** Its section; undefined outside the sections of the file, as every line of an old free-text file is. */
  section: string | undefined;
  /** The line without its bullet and marks, with runs of white space made one space: two lines say the same when their texts are equal. */
  text: string;
  /** The text without the card ids at its end. */
  textWithoutCards: string;
  /** The card ids it names at its end, as "(cards: fig-2a, growth-rates)". */
  cardIds: string[];
  /** Marked stated, or outside the sections: such a line was written by the user, in an old free-text file or above the headings. */
  isStated: boolean;
  isDisputed: boolean;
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
 * The user's edit with the stated mark added to every line in a section that the user added or changed. A line
 * whose text is in the previous version keeps the marks the user left on it, so the user can also take a mark off.
 */
export function markUserEdit(kind: MemoryFileKind, previousText: string, editedText: string): string {
  const previousTexts = new Set(parseMemoryFile(kind, previousText).lines.map((line) => line.text));
  return scanMemoryFile(kind, editedText)
    .map(({ rawLine, line }) => {
      if (line === undefined || line.isStated || previousTexts.has(line.text)) return rawLine;
      const bullet = BULLET_PATTERN.exec(rawLine)?.[0] ?? "- ";
      return `${bullet}${STATED_MARK} ${rawLine.replace(BULLET_PATTERN, "").trim()}`;
    })
    .join("\n");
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

/** Share of the words of a finding without cards that a line of a new version must hold to count as the same finding. */
const SAME_FINDING_WORD_SHARE = 0.6;

/** One line of the previous findings note paired with the new line that holds it, or undefined when dropped/unmatched. */
export interface FindingMatch {
  previousLine: MemoryLine;
  matchedLine: MemoryLine | undefined;
}

/**
 * Matches each line of the previous version of the findings note to the line of the new version that holds it.
 * Exact text matches are paired one-to-one first so unchanged lines consume themselves and cannot mask a dropped
 * sibling citing the same card. Remaining lines match unconsumed new lines one-to-one; a single new line holds
 * multiple previous lines only when every pair of those previous lines cites disjoint non-empty card sets (no
 * card in common) that the new line unites, and then only those whose words it keeps (at least
 * SAME_FINDING_WORD_SHARE of them); the others stay unmatched. When multiple previous lines whose card sets share a card compete for
 * one unconsumed new line, at most one matches if it uniquely meets the word-overlap threshold;
 * otherwise they remain unmatched so protected originals are retained and unmatched wording is archived.
 */
export function matchFindings(previousLines: readonly MemoryLine[], lines: readonly MemoryLine[]): FindingMatch[] {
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

  return previousLines.map((previousLine, idx) => ({
    previousLine,
    matchedLine: matchedNewIdx[idx] === undefined ? undefined : lines[matchedNewIdx[idx]!],
  }));
}

/** The lines of the previous version of the findings note that no line of the new version holds (see `matchFindings`). */
export function findDroppedFindings(previousLines: readonly MemoryLine[], lines: readonly MemoryLine[]): MemoryLine[] {
  return matchFindings(previousLines, lines)
    .filter((match) => match.matchedLine === undefined)
    .map((match) => match.previousLine);
}

/**
 * Whether a line of a new version of the findings note can hold a line of the previous version, however a run reworded
 * it: it has the same text, or names every card the previous line names, or, for a previous line that names no card,
 * is in the same section and holds at least SAME_FINDING_WORD_SHARE of its words.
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

function wordOverlapShare(previousLine: MemoryLine, line: MemoryLine): number {
  const words = readWords(previousLine.textWithoutCards);
  if (words.size === 0) return 0;
  const lineWords = readWords(line.textWithoutCards);
  return [...words].filter((word) => lineWords.has(word)).length / words.size;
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
  return {
    section,
    text,
    textWithoutCards: cardList === null ? text : text.slice(0, cardList.index),
    cardIds: cardList === null ? [] : cardList[1]!.split(",").map((cardId) => cardId.trim()).filter((cardId) => cardId !== ""),
    isStated,
    isDisputed,
  };
}
