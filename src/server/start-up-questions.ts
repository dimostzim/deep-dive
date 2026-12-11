// The start-up questions of a new board: the questions a short run asks while the sources are read, and the question
// cards they become once the board's first cards are made.

import type { AgentProgramChoice, PromptHistoryItem, StartUpQuestionReport } from "../shared/api.ts";
import { KIND_FIELD_CHECKS, readCardRecordFields, type CardRecord, type QuestionOption } from "../shared/card-record.ts";
import { CARD_STYLE } from "./figure-style.ts";
import { escapeHtml, formatLocalDate } from "./user-card.ts";

/** The file, in the run's working folder, in which the start-up questions run writes its questions. */
export const START_UP_QUESTIONS_FILE = "start-up-questions.json";
/** The most questions the start-up questions run asks. */
export const MAX_START_UP_QUESTIONS = 4;
/** A start-up question has this card id, followed by its number, from its first answer on; its question card keeps it. */
export const START_UP_QUESTION_CARD_ID_PREFIX = "start-up-question-";

/** One question of the start-up questions run, as it writes it. */
export interface StartUpQuestion {
  question: string;
  /** At most two sentences: what in the sources the question is about and what changes depending on the answer. */
  about: string;
  /** The file names of the sources the question is about. */
  sources: string[];
  options: QuestionOption[];
  recommendedAnswer: string;
}

/** A question card made from a start-up question: its card file and card record, and whether the user answered it. */
export interface StartUpQuestionCard {
  id: string;
  html: string;
  record: Extract<CardRecord, { kind: "question" }>;
  isAnswered: boolean;
}

/** The card id of the start-up question with this 0-based index. */
export function nameStartUpQuestionCard(index: number): string {
  return `${START_UP_QUESTION_CARD_ID_PREFIX}${index + 1}`;
}

/** The start-up question whose card id is `cardId`; undefined when there is none. */
export function findStartUpQuestion(questions: readonly StartUpQuestion[], cardId: string): StartUpQuestion | undefined {
  return questions.find((_, index) => nameStartUpQuestionCard(index) === cardId);
}

/** What the window shows of the start-up questions, each with the user's latest answer as the prompt history holds it. */
export function reportStartUpQuestions(questions: readonly StartUpQuestion[], promptHistory: readonly PromptHistoryItem[]): StartUpQuestionReport[] {
  return questions.map(({ question, about, options, recommendedAnswer }, index) => {
    const cardId = nameStartUpQuestionCard(index);
    const answer = promptHistory.find((item) => item.answeredQuestion?.cardId === cardId)?.answeredQuestion?.answer;
    return { cardId, question: { text: question, options, recommendedAnswer }, about, ...(answer === undefined ? {} : { answer }) };
  });
}

/**
 * Writes revision `revision` of the start-up answers file that the first board run of a board with one source reads:
 * each start-up question with its options, its recommended answer and, once the user answered it, the user's latest
 * answer from `answers`, by card id.
 */
export function writeStartUpAnswersText(revision: number, questions: readonly StartUpQuestion[], answers: ReadonlyMap<string, string>): string {
  const listed = questions.map(({ question, about, options, recommendedAnswer }, index) => {
    const cardId = nameStartUpQuestionCard(index);
    const answer = answers.get(cardId);
    return { cardId, question, about, options, recommendedAnswer, ...(answer === undefined ? {} : { answer }) };
  });
  return JSON.stringify({ revision, questions: listed }, null, 2) + "\n";
}

/**
 * Reads the questions from the text of the start-up questions file: a JSON array of questions. A question that is not
 * in the form the run instruction asks for, or names no source of the board, is left out, with a warning, as the card
 * checker leaves out a card that breaks a rule; the questions after the first MAX_START_UP_QUESTIONS are left out too.
 */
export function parseStartUpQuestions(text: string, sourceNames: readonly string[]): StartUpQuestion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.warn(`The start-up questions are not JSON: ${(error as Error).message}`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn("The start-up questions are not a JSON array.");
    return [];
  }
  if (parsed.length > MAX_START_UP_QUESTIONS) console.warn(`The start-up questions after the first ${MAX_START_UP_QUESTIONS} were left out.`);
  const questions: StartUpQuestion[] = [];
  for (const item of parsed.slice(0, MAX_START_UP_QUESTIONS)) {
    const problem = findStartUpQuestionProblem(item, sourceNames);
    if (problem !== undefined) {
      console.warn(`A start-up question was left out: it ${problem}.`);
      continue;
    }
    const { question, about, sources, options, recommendedAnswer } = item as StartUpQuestion;
    questions.push({ question, about, sources, options, recommendedAnswer });
  }
  return questions;
}

function findStartUpQuestionProblem(item: unknown, sourceNames: readonly string[]): string | undefined {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return "is not a JSON object";
  const fields = item as Record<string, unknown>;
  // The fields a question card's record shares with a start-up question are checked as the card checker checks them.
  const { question: text, options, recommendedAnswer } = KIND_FIELD_CHECKS.question;
  for (const [field, check] of Object.entries({ question: text, about: text, options, recommendedAnswer })) {
    if (!check.hasType(fields[field])) return `needs ${field} as a ${check.type}`;
  }
  const answers = (fields.options as QuestionOption[]).map((option) => option.answer);
  if (!answers.includes(fields.recommendedAnswer as string)) return `recommends ${JSON.stringify(fields.recommendedAnswer)}, which is not the answer of one of its options`;
  const sources = fields.sources;
  if (!Array.isArray(sources) || sources.length === 0 || !sources.every((source) => sourceNames.includes(source))) {
    return `needs sources as a non-empty list of the board's sources, one of: ${sourceNames.join(", ")}`;
  }
  return undefined;
}

/**
 * Makes the question cards of the start-up questions. A question card rests on the cards made from the sources its
 * question is about: extracted cards from them and computed cards from their data. An unanswered question about sources
 * that no card was made from gets no card, since a question card rests on at least one card. An answered question gets
 * its card even then, so that the prompt history can show its options; the card is never shown.
 */
export function makeStartUpQuestionCards(
  questions: readonly StartUpQuestion[],
  shownCards: readonly { id: string; record: Record<string, unknown> }[],
  answeredCardIds: ReadonlySet<string>,
  choice: AgentProgramChoice,
  date: Date,
): StartUpQuestionCard[] {
  return questions.flatMap((question, index) => {
    const id = nameStartUpQuestionCard(index);
    const restsOn = shownCards
      .filter(({ record }) => {
        const fields = readCardRecordFields(record);
        const cardSources = fields.kind === "extracted" ? [fields.source] : fields.kind === "computed" ? (fields.inputFiles ?? []) : [];
        return cardSources.some((source) => source !== undefined && question.sources.includes(source));
      })
      .map((card) => card.id);
    const isAnswered = answeredCardIds.has(id);
    if (restsOn.length === 0 && !isAnswered) return [];
    const record: StartUpQuestionCard["record"] = {
      kind: "question",
      agentProgram: choice.agentProgram,
      model: choice.model,
      date: formatLocalDate(date),
      question: question.question,
      options: question.options,
      recommendedAnswer: question.recommendedAnswer,
      restsOn,
    };
    return [{ id, html: writeQuestionCardHtml(question), record, isAnswered }];
  });
}

/** A question card is text only: the question and what it is about; the app draws the options below it. */
function writeQuestionCardHtml({ question, about }: StartUpQuestion): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="card-width" content="2">
<title>${escapeHtml(question)}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<h1>${escapeHtml(question)}</h1>
<p>${escapeHtml(about)}</p>
</body>
</html>
`;
}
