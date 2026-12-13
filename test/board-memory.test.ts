// Tests of the format of the interest profile and the findings note, of the app's check of a run's rewrite of them, and of how the history compares two versions.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addStatedLine,
  applyStatedLineProposal,
  findDroppedFindings,
  findEarlierDecisions,
  formatMemoryFile,
  markUserEdit,
  parseMemoryFile,
  type MemoryFileKind,
} from "../src/shared/board-memory.ts";
import { compareVersions, summarizeComparison } from "../src/renderer/memory-diff.ts";
import {
  MemoryRewriteRejected,
  parseStatedLineProposal,
  readClosedOpenQuestions,
  validateMemoryRewrite,
  type MemoryRewrite,
} from "../src/server/memory-check.ts";

const PROFILE = `## Goal
- [stated] Find what slows strain C.

## Open questions
- [stated] Does strain C grow slower on glucose?
- Is the lag phase longer in strain C?

## Out of scope
- [stated] Mouse data.

## How to show results
- Log scale for optical density.
`;

const FINDINGS = `## Established
- Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)
- [disputed] The lag phase explains it. (cards: lag-times)

## Negative results
- No difference in final density. (cards: final-od)

## Dead ends
- [stated] Clustering the time courses separates nothing.
`;

/** The cards on the board and the removed cards, with their kinds. */
const KNOWN_CARDS = new Map<string, string | undefined>([
  ["growth-rates", "computed"],
  ["fig-2a", "extracted"],
  ["lag-times", "computed"],
  ["final-od", "computed"],
  ["removed-card", "computed"],
  ["removed-card-of-unknown-kind", undefined],
  ["suggested-paper", "suggestion"],
]);
const NO_STATEMENTS = { statements: 0, answeredQuestionIds: new Set<string>() };
/** One statement of the user, such as a prompt, that answered no question card. */
const ONE_STATEMENT = { userStatements: { statements: 1, answeredQuestionIds: new Set<string>() } };

function check(kind: MemoryFileKind, previousText: string, newText: string | undefined, overrides: Partial<MemoryRewrite> = {}): void {
  validateMemoryRewrite({
    kind,
    previousText,
    newText,
    userStatements: NO_STATEMENTS,
    knownCards: KNOWN_CARDS,
    sourceChangedCardIds: new Set(),
    pinnedCardIds: new Set(),
    ...overrides,
  });
}

/** The cards that the findings note names, for matching a rewrite that may name them all. */
function namedCards(text: string): Set<string> {
  return new Set(parseMemoryFile("findings", text).lines.flatMap((line) => line.cardIds));
}

function assertRejected(run: () => void, reason: RegExp): void {
  assert.throws(run, (error: unknown) => error instanceof MemoryRewriteRejected && reason.test(error.message));
}

test("the interest profile is read into its sections, with the stated lines marked", () => {
  const { lines, badHeadings } = parseMemoryFile("interest-profile", PROFILE);
  assert.deepEqual(badHeadings, []);
  assert.deepEqual(
    lines.map(({ section, text, isStated }) => ({ section, text, isStated })),
    [
      { section: "Goal", text: "Find what slows strain C.", isStated: true },
      { section: "Open questions", text: "Does strain C grow slower on glucose?", isStated: true },
      { section: "Open questions", text: "Is the lag phase longer in strain C?", isStated: false },
      { section: "Out of scope", text: "Mouse data.", isStated: true },
      { section: "How to show results", text: "Log scale for optical density.", isStated: false },
    ],
  );
});

test("a finding is read with its cards and its marks, and the note is written back the same", () => {
  const { lines } = parseMemoryFile("findings", FINDINGS);
  assert.deepEqual(lines[0]!.cardIds, ["growth-rates", "fig-2a"]);
  assert.equal(lines[0]!.textWithoutCards, "Strain C doubles 1.4 times slower than strain A.");
  assert.deepEqual([lines[1]!.isDisputed, lines[1]!.isStated], [true, false]);
  assert.deepEqual([lines[3]!.section, lines[3]!.isStated, lines[3]!.cardIds], ["Dead ends", true, []]);
  assert.equal(formatMemoryFile("findings", lines), FINDINGS);
  assert.equal(formatMemoryFile("interest-profile", parseMemoryFile("interest-profile", PROFILE).lines), PROFILE);
});

test("every line of an old free-text interest profile is outside the sections and counts as stated", () => {
  const { lines } = parseMemoryFile("interest-profile", "growth of yeast strains\n\nwhy strain C is slow\n");
  assert.deepEqual(
    lines.map(({ section, text, isStated }) => ({ section, text, isStated })),
    [
      { section: undefined, text: "growth of yeast strains", isStated: true },
      { section: undefined, text: "why strain C is slow", isStated: true },
    ],
  );
});

test("a heading that is not a section, or repeats one, is reported", () => {
  assert.deepEqual(parseMemoryFile("interest-profile", "## Goal\n## Notes\n- x\n## Goal\n").badHeadings, ["Notes", "Goal"]);
});

test("the lines the user adds or changes become stated, and the lines the user left keep their marks", () => {
  const edited = PROFILE.replace("- Is the lag phase longer in strain C?", "- Is the lag phase longer in strain C on glucose?")
    .replace("- Log scale for optical density.\n", "- Log scale for optical density.\nShow error bars\n");
  const marked = markUserEdit("interest-profile", PROFILE, edited);
  assert.match(marked, /^- \[stated\] Is the lag phase longer in strain C on glucose\?$/m);
  assert.match(marked, /^- \[stated\] Show error bars$/m);
  assert.match(marked, /^- Log scale for optical density\.$/m);
  assert.match(marked, /^- \[stated\] Mouse data\.$/m);
  // A line the user moves to another section becomes stated.
  const moved = PROFILE.replace("- Is the lag phase longer in strain C?\n", "").replace("## Out of scope\n", "## Out of scope\n- Is the lag phase longer in strain C?\n");
  assert.match(markUserEdit("interest-profile", PROFILE, moved), /^## Out of scope\n- \[stated\] Is the lag phase longer in strain C\?$/m);
  // A mark the user takes off an unchanged line stays off.
  assert.equal(markUserEdit("interest-profile", PROFILE, PROFILE.replace("[stated] Mouse data.", "Mouse data.")), PROFILE.replace("[stated] Mouse data.", "Mouse data."));
  // Free text stays as the user wrote it: all of it counts as stated.
  assert.equal(markUserEdit("interest-profile", "", "growth on glucose\n"), "growth on glucose\n");
});

test("a rewrite that keeps every stated line and revises the inferred ones is accepted", () => {
  check(
    "interest-profile",
    PROFILE,
    PROFILE.replace("- Is the lag phase longer in strain C?", "- Does the lag phase differ between strains?").replace("- Log scale for optical density.\n", ""),
  );
});

test("a run never changes, drops or moves a stated line, also after a newer statement of the user", () => {
  const changed = PROFILE.replace("[stated] Mouse data.", "[stated] Mouse and rat data.");
  assertRejected(() => check("interest-profile", PROFILE, changed), /the stated line "Mouse data\." was changed or dropped; only the user changes a stated line\./);
  assertRejected(() => check("interest-profile", PROFILE, changed, ONE_STATEMENT), /changed or dropped/);
  // Dropping the mark changes the line, as does moving it to another section.
  assertRejected(() => check("interest-profile", PROFILE, PROFILE.replace("[stated] Mouse data.", "Mouse data."), ONE_STATEMENT), /changed or dropped/);
  assertRejected(
    () =>
      check(
        "interest-profile",
        PROFILE,
        PROFILE.replace("- [stated] Mouse data.\n", "").replace("## How to show results\n", "## How to show results\n- [stated] Mouse data.\n"),
        ONE_STATEMENT,
      ),
    /changed or dropped/,
  );
  // One unrelated prompt cannot replace two stated decisions with its own line.
  const decisions = "## Goal\n- [stated] Compare human samples only.\n\n## Out of scope\n- [stated] Exclude mice.\n";
  assertRejected(
    () => check("interest-profile", decisions, "## Goal\n- [stated] Show a scatter plot.\n\n## Out of scope\n", ONE_STATEMENT),
    /the stated line "Compare human samples only\." was changed or dropped/,
  );
});

test("a later answer to a question card replaces the stated line of the earlier answer, and no other stated line", () => {
  const answered = (...questionIds: string[]) => ({ userStatements: { statements: questionIds.length, answeredQuestionIds: new Set(questionIds) } });
  const profile = PROFILE.replace("## Out of scope\n", "- [stated] Study the lag phase of strain C. (question: lag-or-growth)\n\n## Out of scope\n");
  const reanswered = profile.replace("Study the lag phase of strain C.", "Study the exponential phase of strain C.");
  check("interest-profile", profile, reanswered, answered("lag-or-growth"));
  check("interest-profile", profile, profile.replace("- [stated] Study the lag phase of strain C. (question: lag-or-growth)\n", ""), answered("lag-or-growth"));
  // Without a new answer to that card, or with an answer to another card, the line stays.
  assertRejected(() => check("interest-profile", profile, reanswered, ONE_STATEMENT), /the stated line "Study the lag phase of strain C\. \(question: lag-or-growth\)" was changed or dropped/);
  assertRejected(() => check("interest-profile", profile, reanswered, answered("other-question")), /changed or dropped/);
  // An answer replaces only the line that names its card.
  assertRejected(() => check("interest-profile", profile, reanswered.replace("[stated] Mouse data.", "[stated] Rat data."), answered("lag-or-growth")), /"Mouse data\." was changed or dropped/);
  // A new line may name only a question card that the user answered.
  assertRejected(
    () => check("interest-profile", PROFILE, PROFILE.replace("## Out of scope\n", "- [stated] Compare strains. (question: lag-or-growth)\n\n## Out of scope\n"), ONE_STATEMENT),
    /"Compare strains\. \(question: lag-or-growth\)" names the question card "lag-or-growth", which the user did not answer in these lines of the log\./,
  );
  // The question card does not count toward the length of the line.
  check("interest-profile", "", `## Goal\n- [stated] ${"x".repeat(200)} (question: lag-or-growth)\n`, answered("lag-or-growth"));
});

test("one statement may add up to 3 stated lines", () => {
  const added = PROFILE.replace("## Out of scope\n", "## Out of scope\n- [stated] Plate reader noise.\n");
  assertRejected(() => check("interest-profile", PROFILE, added), /1 stated line added, such as "Plate reader noise\."; the user made 0 new statements/);
  // A goal, an exclusion and a way to show results from one prompt.
  const threeAdded = PROFILE.replace("## Out of scope\n", "## Out of scope\n- [stated] Plate reader noise.\n")
    .replace("## Open questions\n", "## Open questions\n- [stated] Is strain B slow too?\n")
    .replace("## How to show results\n", "## How to show results\n- [stated] Error bars as 95% intervals.\n");
  check("interest-profile", PROFILE, threeAdded, ONE_STATEMENT);
  assertRejected(
    () => check("interest-profile", PROFILE, threeAdded.replace("## Open questions\n", "## Open questions\n- [stated] Is strain A fast?\n"), ONE_STATEMENT),
    /4 stated lines added/,
  );
});

test("an old free-text interest profile is restructured when each of its lines is kept word for word as a stated line", () => {
  const freeText = "growth of yeast strains\nwhy strain C is slow\n";
  const restructured = "## Goal\n- [stated] growth of yeast strains\n\n## Open questions\n- [stated] why strain C is slow\n- Is the lag longer?\n";
  check("interest-profile", freeText, restructured);
  assertRejected(() => check("interest-profile", freeText, restructured.replace("why strain C is slow", "Why is strain C slow?")), /changed or dropped/);
  assertRejected(() => check("interest-profile", freeText, restructured.replace("- [stated] why strain C is slow", "- why strain C is slow")), /changed or dropped/);
});

test("the caps of the interest profile hold, unless the user's own lines already broke one", () => {
  const openQuestions = (count: number) => Array.from({ length: count }, (_, index) => `- Question ${index + 1}?`).join("\n");
  assertRejected(() => check("interest-profile", "", "## Goal\n- One.\n- Two.\n"), /^Goal: 2 lines, more than 1\./);
  assertRejected(() => check("interest-profile", "", `## Goal\n- One.\n## Open questions\n${openQuestions(10)}\n`), /Goal, Open questions and Out of scope: 11 lines, more than 10/);
  assertRejected(() => check("interest-profile", "", "## How to show results\n- a\n- b\n- c\n- d\n"), /How to show results: 4 lines, more than 3/);
  const userLines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n");
  const restructured = `## Open questions\n${userLines.replace(/^/gm, "- [stated] ")}\n`;
  check("interest-profile", userLines, restructured);
  assertRejected(() => check("interest-profile", userLines, `${restructured}- Question 13?\n`), /13 lines, more than 10/);
});

test("a rewrite with text outside the sections, a heading that is not a section, or no file at all is discarded", () => {
  assertRejected(() => check("interest-profile", PROFILE, `${PROFILE}\n## Notes\n- x\n`), /"Notes" is not a section/);
  assertRejected(() => check("interest-profile", "", "focus on strain C\n"), /"focus on strain C" is outside the sections/);
  assertRejected(() => check("findings", FINDINGS, undefined), /removed the file/);
});

test("an inferred open question leaves the interest profile only for a line of the findings note that answers it, the user's statement that puts it out of scope, or the open question that rewords it", () => {
  const question = "Is the lag phase longer in strain C?";
  const withoutQuestion = PROFILE.replace(`- ${question}\n`, "");
  const close = (closedQuestions: unknown, newText = withoutQuestion, userStatements = NO_STATEMENTS) =>
    readClosedOpenQuestions(PROFILE, newText, closedQuestions, FINDINGS, userStatements);
  // Taken out with no entry: an unchanged, missing or unrelated rewrite of the findings note records no answer.
  assertRejected(() => close(undefined), /the open question "Is the lag phase longer in strain C\?" was taken out, but closed-open-questions\.json does not say which finding answers it/);
  assertRejected(() => close([{ question, finding: "The lag phase is longer in strain C." }]), /the finding that answers the open question "Is the lag phase longer in strain C\?" is not a line of the findings note/);
  // A finding of the note that is not disputed, new or kept, with or without its cards.
  assert.deepEqual(close([{ question, finding: "Strain C doubles 1.4 times slower than strain A." }]), [{ question, finding: "Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)" }]);
  assert.deepEqual(close([{ question, finding: "No difference in final density. (cards: final-od)" }]), [{ question, finding: "No difference in final density. (cards: final-od)" }]);
  assertRejected(() => close([{ question, finding: "The lag phase explains it." }]), /the finding that answers the open question "Is the lag phase longer in strain C\?" is disputed: "The lag phase explains it\. \(cards: lag-times\)"/);
  assertRejected(() => close([{ question, outOfScope: "The user stopped the lag work." }]), /was put out of scope, but the user made no new statement/);
  assert.deepEqual(close([{ question, outOfScope: "The user stopped the lag work." }], withoutQuestion, ONE_STATEMENT.userStatements), [{ question, outOfScope: "The user stopped the lag work." }]);
  const reworded = withoutQuestion.replace("## Out of scope", "- Is the lag phase of strain C longer at 30 degrees?\n\n## Out of scope");
  assert.deepEqual(close([{ question, rewordedAs: "Is the lag phase of strain C longer at 30 degrees?" }], reworded), [{ question, rewordedAs: "Is the lag phase of strain C longer at 30 degrees?" }]);
  assertRejected(() => close([{ question, rewordedAs: "Is the lag phase of strain C longer at 30 degrees?" }]), /which is not an open question of the rewrite/);
  assertRejected(() => close([{ question }]), /has no "finding", "outOfScope" or "rewordedAs"/);
  assertRejected(() => close(null), /closed-open-questions\.json is not a JSON list/);
  // Moved word for word to Out of scope, it is taken out of the open questions, which needs the user's statement.
  const movedOutOfScope = withoutQuestion.replace("## Out of scope\n", `## Out of scope\n- ${question}\n`);
  assertRejected(() => close(undefined, movedOutOfScope), /the open question "Is the lag phase longer in strain C\?" was taken out, but closed-open-questions\.json does not say/);
  assertRejected(() => close([{ question, outOfScope: "The user stopped the lag work." }], movedOutOfScope), /was put out of scope, but the user made no new statement/);
  assert.deepEqual(close([{ question, outOfScope: "The user stopped the lag work." }], movedOutOfScope, ONE_STATEMENT.userStatements), [{ question, outOfScope: "The user stopped the lag work." }]);
  // Kept, or a stated question: nothing to record.
  assert.deepEqual(close(undefined, PROFILE.replace("- Log scale for optical density.\n", "")), []);
  assert.deepEqual(close(undefined, PROFILE.replace("- [stated] Does strain C grow slower on glucose?\n", "")), []);
});

test("an interest profile line that names cards is discarded, since results go to the findings note", () => {
  assertRejected(
    () => check("interest-profile", PROFILE, PROFILE.replace("## Out of scope", "- Strain C is slower. (cards: growth-rates)\n\n## Out of scope")),
    /names cards; results go to the findings note/,
  );
});

test("a finding that names no card, or a card that is neither on the board nor removed, is discarded", () => {
  assertRejected(() => check("findings", FINDINGS, FINDINGS.replace("## Negative results\n", "## Negative results\n- No effect of temperature.\n")), /"No effect of temperature\." names no card/);
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("(cards: final-od)", "(cards: final-od, made-up)")),
    /names "made-up", which is neither on the board nor a removed card/,
  );
  // A removed card backs a finding, and a dead end needs no card.
  check("findings", FINDINGS, FINDINGS.replace("(cards: final-od)", "(cards: removed-card)").replace("## Dead ends\n", "## Dead ends\n- Fitting a logistic curve failed to converge.\n"));
  // A suggestion card, or a removed card whose kind is not known, backs no new finding, but may stand beside a result.
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("(cards: final-od)", "(cards: suggested-paper)")),
    /"No difference in final density\. \(cards: suggested-paper\)" names no card that holds a result or leads to one/,
  );
  assertRejected(() => check("findings", FINDINGS, FINDINGS.replace("(cards: final-od)", "(cards: removed-card-of-unknown-kind)")), /names no card that holds a result/);
  check("findings", FINDINGS, FINDINGS.replace("(cards: final-od)", "(cards: final-od, suggested-paper, removed-card-of-unknown-kind)"));
  // A finding kept word for word passes, also when its card has gone since.
  check("findings", FINDINGS, FINDINGS, { knownCards: new Map() });
  // Moving a cardless dead end word for word into Established still requires a card citation.
  const movedDeadEnd = `## Established
- Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)
- [disputed] The lag phase explains it. (cards: lag-times)
- Clustering the time courses separates nothing.

## Negative results
- No difference in final density. (cards: final-od)

## Dead ends
`;
  assertRejected(
    () => check("findings", FINDINGS.replace("[stated] ", ""), movedDeadEnd),
    /"Clustering the time courses separates nothing\." names no card/,
  );
});

test("a question card is never evidence of a finding, also when it was answered and removed", () => {
  const knownCards = new Map([...KNOWN_CARDS, ["lag-or-growth", "question"], ["answered-question", "question"]]);
  const withFinding = (finding: string) => FINDINGS.replace("## Negative results\n", `## Negative results\n- ${finding}\n`);
  assertRejected(
    () => check("findings", FINDINGS, withFinding("The treatment works. (cards: final-od, lag-or-growth)"), { knownCards }),
    /"The treatment works\. \(cards: final-od, lag-or-growth\)" names the question card "lag-or-growth"; a question is not evidence\./,
  );
  assertRejected(() => check("findings", FINDINGS, withFinding("The treatment works. (cards: answered-question)"), { knownCards }), /names the question card "answered-question"/);
  // A result card beside it is evidence, and a dead end may not name a question card either.
  check("findings", FINDINGS, withFinding("The treatment works. (cards: final-od)"), { knownCards });
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("## Dead ends\n", "## Dead ends\n- Asking about the lag phase led nowhere. (cards: lag-or-growth)\n"), { knownCards }),
    /names the question card "lag-or-growth"/,
  );
});

test("the findings note holds at most 30 lines, each at most 200 characters before its cards", () => {
  const findings = (count: number) => `## Established\n${Array.from({ length: count }, (_, index) => `- Finding ${index + 1}. (cards: final-od)`).join("\n")}\n`;
  check("findings", "", findings(30));
  assertRejected(() => check("findings", "", findings(31)), /The findings note: 31 lines, more than 30/);
  assertRejected(() => check("findings", "", `## Established\n- ${"x".repeat(201)} (cards: final-od)\n`), /longer than 200 characters/);
  check("findings", "", `## Established\n- ${"x".repeat(200)} (cards: final-od, growth-rates, fig-2a)\n`);
});

test("a stated finding stays word for word, and the run may mark it disputed", () => {
  assertRejected(() => check("findings", FINDINGS, FINDINGS.replace("- [stated] Clustering the time courses separates nothing.\n", "")), /changed or dropped/);
  check("findings", FINDINGS, FINDINGS.replace("- [stated] Clustering", "- [stated] [disputed] Clustering"));
});

test("a reworded finding is the same finding, and a finding that leaves the note is dropped", () => {
  const dropped = (newText: string) => findDroppedFindings(parseMemoryFile("findings", FINDINGS).lines, parseMemoryFile("findings", newText).lines, namedCards(FINDINGS)).map((line) => line.text);
  const cases: { change: string; newText: string; expected: string[] }[] = [
    { change: "nothing", newText: FINDINGS, expected: [] },
    { change: "reworded, same cards", newText: FINDINGS.replace("Strain C doubles 1.4 times slower than strain A.", "Strain A outgrows strain C 1.4-fold."), expected: [] },
    { change: "gains a card", newText: FINDINGS.replace("(cards: final-od)", "(cards: final-od, fig-2a)"), expected: [] },
    {
      change: "two merged into one",
      newText: FINDINGS.replace("- [disputed] The lag phase explains it. (cards: lag-times)\n", "").replace(
        "Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)",
        "Strain C doubles 1.4 times slower than strain A, and the lag phase explains it. (cards: growth-rates, fig-2a, lag-times)",
      ),
      expected: [],
    },
    {
      change: "one takes over the card of another",
      newText: FINDINGS.replace("- [disputed] The lag phase explains it. (cards: lag-times)\n", "").replace("(cards: growth-rates, fig-2a)", "(cards: growth-rates, fig-2a, lag-times)"),
      expected: ["The lag phase explains it. (cards: lag-times)"],
    },
    {
      change: "moved to another section",
      newText: FINDINGS.replace("- No difference in final density. (cards: final-od)\n", "").replace("## Dead ends\n", "## Dead ends\n- No difference in final density. (cards: final-od)\n"),
      expected: [],
    },
    {
      change: "loses one of its cards",
      newText: FINDINGS.replace("(cards: growth-rates, fig-2a)", "(cards: growth-rates)"),
      expected: ["Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)"],
    },
    { change: "removed", newText: FINDINGS.replace("- No difference in final density. (cards: final-od)\n", ""), expected: ["No difference in final density. (cards: final-od)"] },
    { change: "cardless line lightly reworded", newText: FINDINGS.replace("separates nothing.", "separates no groups."), expected: [] },
    { change: "cardless line replaced", newText: FINDINGS.replace("Clustering the time courses separates nothing.", "PCA of the endpoints was uninformative."), expected: ["Clustering the time courses separates nothing."] },
  ];
  for (const { change, newText, expected } of cases) assert.deepEqual(dropped(newText), expected, change);
});

test("a finding that holds a disputed finding keeps its mark", () => {
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("- [disputed] The lag phase explains it.", "- The lag phase explains most of it.")),
    /"The lag phase explains most of it\. \(cards: lag-times\)" holds the disputed finding "The lag phase explains it\. \(cards: lag-times\)" without \[disputed\]/,
  );
  check("findings", FINDINGS, FINDINGS.replace("- [disputed] The lag phase explains it.", "- [disputed] The lag phase explains most of it."));
  // Dropped, it goes to the findings archive with its mark.
  check("findings", FINDINGS, FINDINGS.replace("- [disputed] The lag phase explains it. (cards: lag-times)\n", ""));
});

test("a rewrite that drops, rewords or moves a finding naming a pinned card is discarded; marking it disputed is accepted", () => {
  const withoutFinalDensity = FINDINGS.replace("- No difference in final density. (cards: final-od)\n", "");
  const pinnedCardIds = new Set(["final-od"]);
  assertRejected(
    () => check("findings", FINDINGS, withoutFinalDensity, { pinnedCardIds }),
    /"No difference in final density\. \(cards: final-od\)" was dropped, but it names the pinned card "final-od": keep it word for word in its section, and when a result contradicts it, mark it \[disputed\] and add the result as a finding of its own\./,
  );
  // Three of four words shared: the reversed claim would count as the same finding.
  const increases = "## Established\n- The drug increases growth. (cards: final-od)\n";
  assertRejected(
    () => check("findings", increases, increases.replace("increases", "decreases"), { pinnedCardIds }),
    /"The drug increases growth\. \(cards: final-od\)" was reworded or moved, but it names the pinned card "final-od"/,
  );
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("- No difference in final density. (cards: final-od)\n", "").replace("## Dead ends", "## Dead ends\n- No difference in final density. (cards: final-od)"), { pinnedCardIds }),
    /"No difference in final density\. \(cards: final-od\)" was reworded or moved/,
  );
  check("findings", increases, increases.replace("- The drug", "- [disputed] The drug") + "- The drug decreases growth in the second lab. (cards: growth-rates)\n", { pinnedCardIds });
  // Without the pin, the finding may go or be reworded; the app keeps its earlier wording in the findings archive.
  check("findings", FINDINGS, withoutFinalDensity);
  check("findings", increases, increases.replace("increases", "decreases"));
});

/** The cards of `KNOWN_CARDS` when the source of `cardIds` was removed or replaced by another version, which hides them. */
function hideBySourceChange(...cardIds: string[]): Partial<MemoryRewrite> {
  return {
    knownCards: new Map([...KNOWN_CARDS].filter(([cardId]) => !cardIds.includes(cardId))),
    sourceChangedCardIds: new Set(cardIds),
  };
}

test("a finding may leave the note when the source of its pinned card was removed or replaced, but not when its pinned card is hidden for another reason or shown", () => {
  const withoutDoubling = FINDINGS.replace("- Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)\n", "");
  check("findings", FINDINGS, withoutDoubling, { ...hideBySourceChange("fig-2a"), pinnedCardIds: new Set(["fig-2a"]) });
  // Hidden by the card checker for another reason, such as a card file that is being written, the pinned card holds its finding.
  assertRejected(
    () => check("findings", FINDINGS, withoutDoubling, { ...hideBySourceChange("fig-2a"), sourceChangedCardIds: new Set(), pinnedCardIds: new Set(["fig-2a"]) }),
    /was dropped, but it names the pinned card "fig-2a"/,
  );
  assertRejected(
    () => check("findings", FINDINGS, withoutDoubling, { ...hideBySourceChange("fig-2a"), pinnedCardIds: new Set(["fig-2a", "growth-rates"]) }),
    /was dropped, but it names the pinned card "growth-rates"/,
  );
});

test("a finding holds without the cards hidden by a changed source and keeps the cards on the board, and a new line never names such a card", () => {
  const options = hideBySourceChange("fig-2a", "lag-times");
  // Reworded without the hidden card, the finding is held, not dropped.
  check("findings", FINDINGS, FINDINGS.replace("Strain C doubles 1.4 times slower than strain A. (cards: growth-rates, fig-2a)", "Strain C doubles 1.4 times slower than strain A in both tables. (cards: growth-rates)"), options);
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("strain A. (cards: growth-rates, fig-2a)", "strain A in both tables. (cards: growth-rates, fig-2a)"), options),
    /names "fig-2a", which is not shown because a source it was made from was removed or replaced by another version/,
  );
  // A finding that rests only on hidden cards, established again on another card, is the same finding and keeps its mark.
  assertRejected(
    () => check("findings", FINDINGS, FINDINGS.replace("- [disputed] The lag phase explains it. (cards: lag-times)", "- The lag phase explains it. (cards: final-od)"), options),
    /holds the disputed finding "The lag phase explains it\. \(cards: lag-times\)" without \[disputed\]/,
  );
  check("findings", FINDINGS, FINDINGS.replace("(cards: lag-times)", "(cards: final-od)"), options);
  // Kept word for word, a line still names the hidden card: the run decides whether the finding goes.
  check("findings", FINDINGS, FINDINGS, options);
});

test("two findings citing the same card cannot collapse silently, bypass pinned protection, or falsely fail disputed checks", () => {
  const sharedCardFindings = `## Established
- Growth rate increased in strain A. (cards: fig-2a)
- Lag time was unchanged in strain A. (cards: fig-2a)
`;
  const onlyGrowth = `## Established
- Growth rate increased in strain A. (cards: fig-2a)
`;
  // Dropping the second line must report it as dropped (for archiving) and fail pinned protection.
  assert.deepEqual(
    findDroppedFindings(parseMemoryFile("findings", sharedCardFindings).lines, parseMemoryFile("findings", onlyGrowth).lines, namedCards(sharedCardFindings)).map((line) => line.text),
    ["Lag time was unchanged in strain A. (cards: fig-2a)"],
  );
  assertRejected(
    () => check("findings", sharedCardFindings, onlyGrowth, { pinnedCardIds: new Set(["fig-2a"]) }),
    /"Lag time was unchanged in strain A\. \(cards: fig-2a\)" was dropped, but it names the pinned card "fig-2a"/,
  );

  // Ambiguously collapsing both lines into one vague line citing the same card must not hide either original.
  const collapsed = `## Established
- Strain A behaved differently in this assay. (cards: fig-2a)
`;
  assert.deepEqual(
    findDroppedFindings(parseMemoryFile("findings", sharedCardFindings).lines, parseMemoryFile("findings", collapsed).lines, namedCards(sharedCardFindings)).map((line) => line.text),
    ["Growth rate increased in strain A. (cards: fig-2a)", "Lag time was unchanged in strain A. (cards: fig-2a)"],
  );
  assertRejected(
    () => check("findings", sharedCardFindings, collapsed, { pinnedCardIds: new Set(["fig-2a"]) }),
    /was dropped, but it names the pinned card "fig-2a"/,
  );

  // An unrelated undisputed finding sharing a card with a disputed finding must not reject an unchanged note.
  const disputedAndUndisputed = `## Established
- Growth rate increased in strain A. (cards: fig-2a)
- [disputed] Lag time explains the difference. (cards: fig-2a)
`;
  check("findings", disputedAndUndisputed, disputedAndUndisputed);
  // Stripping [disputed] from the disputed sibling must still be rejected.
  assertRejected(
    () => check("findings", disputedAndUndisputed, disputedAndUndisputed.replace("- [disputed] Lag time", "- Lag time")),
    /holds the disputed finding "Lag time explains the difference\. \(cards: fig-2a\)" without \[disputed\]/,
  );
});

test("two findings whose cards overlap without either holding the other cannot be merged into one line", () => {
  const overlapping = `## Established
- Growth rate increased in strain A. (cards: fig-2a, growth-rates)
- Lag time was unchanged in strain A. (cards: growth-rates, lag-times)
`;
  // One line citing every card, whose wording keeps only the first result, holds only the first finding.
  const merged = `## Established
- Growth rate increased in strain A. (cards: fig-2a, growth-rates, lag-times)
`;
  assert.deepEqual(
    findDroppedFindings(parseMemoryFile("findings", overlapping).lines, parseMemoryFile("findings", merged).lines, namedCards(overlapping)).map((line) => line.text),
    ["Lag time was unchanged in strain A. (cards: growth-rates, lag-times)"],
  );
  assertRejected(
    () => check("findings", overlapping, merged, { pinnedCardIds: new Set(["lag-times"]) }),
    /"Lag time was unchanged in strain A\..*" was dropped, but it names the pinned card "lag-times"/,
  );
});

test("a line that takes over the card of another finding holds only the findings whose words it keeps", () => {
  const findings = `## Established
- Senescent cells secrete more IL-6 than proliferating cells. (cards: il6)
- Rapamycin lowers SASP secretion by half. (cards: rapamycin)
`;
  const takenOver = `## Established
- Senescent cells secrete more IL-6 than proliferating cells. (cards: il6, rapamycin)
`;
  const knownCards = new Map([["il6", "computed"], ["rapamycin", "computed"]]);
  assert.deepEqual(
    findDroppedFindings(parseMemoryFile("findings", findings).lines, parseMemoryFile("findings", takenOver).lines, namedCards(findings)).map((line) => line.text),
    ["Rapamycin lowers SASP secretion by half. (cards: rapamycin)"],
  );
  assertRejected(
    () => check("findings", findings, takenOver, { knownCards, pinnedCardIds: new Set(["rapamycin"]) }),
    /"Rapamycin lowers SASP secretion by half\. \(cards: rapamycin\)" was dropped, but it names the pinned card "rapamycin"/,
  );
  check("findings", findings, takenOver, { knownCards });
  // A line that keeps the words of both findings holds both, but a finding that names a pinned card stays word for word.
  const merged = `## Established
- Senescent cells secrete more IL-6 than proliferating cells, and rapamycin lowers SASP secretion by half. (cards: il6, rapamycin)
`;
  assert.deepEqual(findDroppedFindings(parseMemoryFile("findings", findings).lines, parseMemoryFile("findings", merged).lines, namedCards(findings)), []);
  check("findings", findings, merged, { knownCards });
  assertRejected(
    () => check("findings", findings, merged, { knownCards, pinnedCardIds: new Set(["rapamycin"]) }),
    /"Rapamycin lowers SASP secretion by half\. \(cards: rapamycin\)" was reworded or moved, but it names the pinned card "rapamycin"/,
  );
});

test("a line about the same card that says something else holds no finding, while a paraphrase holds it", () => {
  const dropped = (previousText: string, newText: string) =>
    findDroppedFindings(parseMemoryFile("findings", previousText).lines, parseMemoryFile("findings", newText).lines, namedCards(previousText)).map((line) => line.text);
  const yieldFinding = "## Established\n- Yield doubled at 30 degrees. (cards: fig-2a)\n";
  const temperature = "## Established\n- Temperature varied between days. (cards: fig-2a)\n";
  assert.deepEqual(dropped(yieldFinding, temperature), ["Yield doubled at 30 degrees. (cards: fig-2a)"]);
  assertRejected(
    () => check("findings", yieldFinding, temperature, { pinnedCardIds: new Set(["fig-2a"]) }),
    /"Yield doubled at 30 degrees\. \(cards: fig-2a\)" was dropped, but it names the pinned card "fig-2a"/,
  );
  // One card behind several independent findings: replacing one of them drops it, and the others stay held.
  const several = `## Established
- Growth rate increased in strain A. (cards: fig-2a)
- Lag time was unchanged in strain A. (cards: fig-2a)
- Final density was the same in both strains. (cards: fig-2a)
`;
  const oneReplaced = several.replace("Lag time was unchanged in strain A.", "Plates were read every ten minutes.");
  assert.deepEqual(dropped(several, oneReplaced), ["Lag time was unchanged in strain A. (cards: fig-2a)"]);
  assertRejected(() => check("findings", several, oneReplaced, { pinnedCardIds: new Set(["fig-2a"]) }), /"Lag time was unchanged in strain A\..*" was dropped/);
  // A true paraphrase on the same card is the same finding; when the card is pinned it may not be reworded.
  const paraphrased = several.replace("Lag time was unchanged in strain A.", "In strain A, the lag time was unchanged.");
  assert.deepEqual(dropped(several, paraphrased), []);
  check("findings", several, paraphrased);
  assertRejected(() => check("findings", several, paraphrased, { pinnedCardIds: new Set(["fig-2a"]) }), /"Lag time was unchanged in strain A\..*" was reworded or moved/);
  assert.deepEqual(dropped(yieldFinding, "## Established\n- At 30 degrees the yield doubled. (cards: fig-2a)\n"), []);
});

test("the history marks each line of a version against the version before it and sums up the change", () => {
  const before = "## Open questions\n- Is the lag longer?\n- Does C grow slower?\n- Is it the medium?\n";
  const after = "## Open questions\n- Is the lag much longer?\n- Does C grow slower?\n\n- Is it the strain?\n- Is it the plate?\n- Is it the reader?\n";
  const lines = compareVersions(before, after);
  assert.deepEqual(
    lines.map(({ change, text }) => `${change}: ${text}`),
    [
      "kept: ## Open questions",
      "replaced: - Is the lag longer?",
      "changed: - Is the lag much longer?",
      "kept: - Does C grow slower?",
      "replaced: - Is it the medium?",
      "changed: - Is it the strain?",
      "added: - Is it the plate?",
      "added: - Is it the reader?",
    ],
  );
  assert.equal(summarizeComparison(lines), "+2 lines, 2 changed");
  assert.equal(summarizeComparison(compareVersions(before, "## Open questions\n- Does C grow slower?\n")), "−2 lines");
  assert.equal(summarizeComparison(compareVersions(before, before)), "No line changed");
});

test("a run's proposal names a stated line word for word with a reason, and a waiting line only with a retirement after a statement of the user", () => {
  const statements = ONE_STATEMENT.userStatements;
  const reason = 'The later prompt "study the lag phase" contradicts it.';
  assert.deepEqual(parseStatedLineProposal({ statedLine: "Mouse data.", newText: "[stated] Mouse and rat data.", reason }, PROFILE, NO_STATEMENTS), {
    statedLine: "Mouse data.",
    newText: "Mouse and rat data.",
    reason,
  });
  assert.deepEqual(parseStatedLineProposal({ statedLine: "Mouse data.", reason }, PROFILE, NO_STATEMENTS), { statedLine: "Mouse data.", reason });
  assert.deepEqual(parseStatedLineProposal({ statedLine: "Mouse data.", reason, waitingLine: { section: "out of scope", text: "Rat data." } }, PROFILE, statements), {
    statedLine: "Mouse data.",
    reason,
    waitingLine: { section: "Out of scope", text: "Rat data." },
  });
  const assertProposalRejected = (proposal: unknown, reasonPattern: RegExp, userStatements = statements) =>
    assertRejected(() => parseStatedLineProposal(proposal, PROFILE, userStatements), reasonPattern);
  assertProposalRejected({ statedLine: "Is the lag phase longer in strain C?", reason }, /is not a stated line/);
  assertProposalRejected({ statedLine: "Mouse data", reason }, /is not a stated line/);
  assertProposalRejected({ statedLine: "Mouse data." }, /has no reason/);
  assertProposalRejected({ statedLine: "Mouse data.", newText: "Mouse data.", reason }, /with the same text/);
  assertProposalRejected({ statedLine: "Mouse data.", newText: "Mouse data. (cards: fig-2a)", reason }, /names cards/);
  assertProposalRejected({ statedLine: "Mouse data.", newText: "x".repeat(201), reason }, /longer than 200 characters/);
  assertProposalRejected({ statedLine: "Mouse data.", newText: "Rat data.", reason, waitingLine: { section: "Out of scope", text: "Fly data." } }, /also has a waiting line/);
  assertProposalRejected({ statedLine: "Mouse data.", reason, waitingLine: { section: "Methods", text: "Fly data." } }, /names no section/);
  assertProposalRejected({ statedLine: "Mouse data.", reason, waitingLine: { section: "Out of scope", text: "Fly data." } }, /made no new statement/, NO_STATEMENTS);
  // Accepted, a waiting Goal beside the Goal that stays would make two.
  assertProposalRejected({ statedLine: "Mouse data.", reason, waitingLine: { section: "Goal", text: "Find what slows strain D." } }, /accepting the proposal about "Mouse data\." would leave Goal: 2 lines, more than 1\./);
  parseStatedLineProposal({ statedLine: "Find what slows strain C.", reason, waitingLine: { section: "Goal", text: "Find what slows strain D." } }, PROFILE, ONE_STATEMENT.userStatements);
});

test("an accepted proposal changes only its stated line, which keeps its mark and section, or retires it and adds the waiting line", () => {
  assert.equal(
    applyStatedLineProposal(PROFILE, { statedLine: "Mouse data.", newText: "Mouse and rat data." }),
    PROFILE.replace("- [stated] Mouse data.", "- [stated] Mouse and rat data."),
  );
  assert.equal(applyStatedLineProposal(PROFILE, { statedLine: "Mouse data." }), PROFILE.replace("- [stated] Mouse data.\n", ""));
  assert.equal(
    applyStatedLineProposal(PROFILE, { statedLine: "Does strain C grow slower on glucose?", waitingLine: { section: "Out of scope", text: "Rat data." } }),
    PROFILE.replace("- [stated] Does strain C grow slower on glucose?\n", "").replace("- [stated] Mouse data.\n", "- [stated] Mouse data.\n- [stated] Rat data.\n"),
  );
  assert.throws(() => applyStatedLineProposal(PROFILE, { statedLine: "Is the lag phase longer in strain C?" }), /no stated line/);
  assert.equal(addStatedLine("", "Goal", "Find what slows strain C."), "## Goal\n- [stated] Find what slows strain C.\n");
  assert.equal(addStatedLine("growth of yeast", "Out of scope", "Mouse data."), "growth of yeast\n\n## Out of scope\n- [stated] Mouse data.\n");
});

test("earlier decisions are the stated lines that left the interest profile, newest first, without those that came back or were inferred", () => {
  const version = (time: string, text: string) => ({ time, text });
  const decisions = findEarlierDecisions([
    version("2026-12-01T10:00:00.000Z", PROFILE),
    // The user retires "Mouse data." and drops an inferred line.
    version("2026-12-02T10:00:00.000Z", PROFILE.replace("- [stated] Mouse data.\n", "").replace("- Is the lag phase longer in strain C?\n", "")),
    // The first answer to a question card, which a later answer replaces.
    version("2026-12-03T10:00:00.000Z", PROFILE.replace("- [stated] Mouse data.\n", "- [stated] Lag phase. (question: q-1)\n")),
    version("2026-12-04T10:00:00.000Z", PROFILE.replace("- [stated] Mouse data.\n", "- [stated] Stationary phase. (question: q-1)\n").replace("- [stated] Find what slows strain C.\n", "")),
  ]);
  assert.deepEqual(decisions, [
    { section: "Goal", text: "Find what slows strain C.", time: "2026-12-04T10:00:00.000Z" },
    { section: "Out of scope", text: "Mouse data.", time: "2026-12-02T10:00:00.000Z" },
  ]);
});
