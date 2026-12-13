// The start-up questions of a new board: the questions a short run asks while the sources are read, which the first
// analysis run is given with their answers, and the question cards they become once that run has ended.

import type { AgentProgramChoice, StartUpQuestionReport } from "../shared/api.ts";
import { findLongQuestionProblem, KIND_FIELD_CHECKS, type CardRecord, type QuestionOption } from "../shared/card-record.ts";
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
  /** What the choice changes, in one sentence, which the window shows when the user asks why. */
  why: string;
  /** The file names of the sources the question is about. */
  sources: string[];
  options: QuestionOption[];
  recommendedAnswer: string;
}

/** A start-up question as the first analysis run is given it: with its card id, and the user's answer or decline when there is one. */
export interface AnsweredStartUpQuestion extends StartUpQuestion {
  cardId: string;
  answer: string | undefined;
  isDeclined: boolean;
}

/**
 * What the user did last to a start-up question, answer it or decline it, either of which settles it, and the number of
 * the line of the log of interactions that holds it.
 */
export type StartUpAnswer = { answer: string; lineNumber: number } | { isDeclined: true; lineNumber: number };

/** A question card made from a start-up question: its card file and card record, and whether the user answered or declined it. */
export interface StartUpQuestionCard {
  id: string;
  html: string;
  record: Extract<CardRecord, { kind: "question" }>;
  isSettled: boolean;
}

/** The card id of the start-up question with this 0-based index. */
export function nameStartUpQuestionCard(index: number): string {
  return `${START_UP_QUESTION_CARD_ID_PREFIX}${index + 1}`;
}

/** The start-up question whose card id is `cardId`; undefined when there is none. */
export function findStartUpQuestion(questions: readonly StartUpQuestion[], cardId: string): StartUpQuestion | undefined {
  return questions.find((_, index) => nameStartUpQuestionCard(index) === cardId);
}

/**
 * What the window shows of the start-up questions, each with the user's latest answer or decline from `answers`, by card
 * id, and what becomes of it: saved until the first analysis run takes the first `startUpAnswersLines` lines of the log
 * of interactions, then given to that run when it is in them, else applied from the next run.
 */
export function reportStartUpQuestions(
  questions: readonly StartUpQuestion[],
  answers: ReadonlyMap<string, StartUpAnswer>,
  startUpAnswersLines: number | undefined,
): StartUpQuestionReport[] {
  return questions.map(({ question, why, options, recommendedAnswer }, index) => {
    const cardId = nameStartUpQuestionCard(index);
    const report: StartUpQuestionReport = { cardId, question: { text: question, options, recommendedAnswer, why } };
    const answer = answers.get(cardId);
    if (answer === undefined) return report;
    const answerUse = startUpAnswersLines === undefined ? "saved" : answer.lineNumber > startUpAnswersLines ? "next-run" : "first-analysis";
    return { ...report, ...("isDeclined" in answer ? { isDeclined: true } : { answer: answer.answer }), answerUse };
  });
}

/** A question of the start-up questions run that the app refused because a text of it is too long to answer quickly. */
export interface TooLongStartUpQuestion {
  /** The question as the run wrote it. */
  written: unknown;
  /** Why the app refused it, as `findLongQuestionProblem` says. */
  problem: string;
}

/**
 * Reads the questions from the text of the start-up questions file: a JSON array of questions. A question that is not
 * in the form the run instruction asks for, is too long, or names no source of the board, is left out, with a warning,
 * as the card checker leaves out a card that breaks a rule; the questions after the first MAX_START_UP_QUESTIONS are
 * left out too. When every question is left out, the board has no start-up questions and its first analysis run starts
 * once its sources are read.
 */
export function parseStartUpQuestions(text: string, sourceNames: readonly string[]): StartUpQuestion[] {
  return readStartUpQuestionsText(text, sourceNames).questions;
}

/**
 * As `parseStartUpQuestions`, and also returns the questions left out because a text of them is too long to answer
 * quickly, with why, which the start-up questions run is asked to write again within the limits.
 */
export function readStartUpQuestionsText(text: string, sourceNames: readonly string[]): { questions: StartUpQuestion[]; tooLong: TooLongStartUpQuestion[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.warn(`The start-up questions are not JSON: ${(error as Error).message}`);
    return { questions: [], tooLong: [] };
  }
  if (!Array.isArray(parsed)) {
    console.warn("The start-up questions are not a JSON array.");
    return { questions: [], tooLong: [] };
  }
  if (parsed.length > MAX_START_UP_QUESTIONS) console.warn(`The start-up questions after the first ${MAX_START_UP_QUESTIONS} were left out.`);
  const questions: StartUpQuestion[] = [];
  const tooLong: TooLongStartUpQuestion[] = [];
  for (const item of parsed.slice(0, MAX_START_UP_QUESTIONS)) {
    const problem = findStartUpQuestionProblem(item, sourceNames);
    if (problem !== undefined) {
      console.warn(`A start-up question was left out: it ${problem.text}.`);
      if (problem.isTooLong) tooLong.push({ written: item, problem: problem.text });
      continue;
    }
    const { question, why, sources, options, recommendedAnswer } = item as StartUpQuestion;
    questions.push({ question, why, sources, options, recommendedAnswer });
  }
  return { questions, tooLong };
}

function findStartUpQuestionProblem(item: unknown, sourceNames: readonly string[]): { text: string; isTooLong: boolean } | undefined {
  const problem = (text: string) => ({ text, isTooLong: false });
  if (typeof item !== "object" || item === null || Array.isArray(item)) return problem("is not a JSON object");
  const fields = item as Record<string, unknown>;
  // The fields a question card's record shares with a start-up question are checked as the card checker checks them.
  const { question: text, options, recommendedAnswer } = KIND_FIELD_CHECKS.question;
  for (const [field, check] of Object.entries({ question: text, why: text, options, recommendedAnswer })) {
    if (!check.hasType(fields[field])) return problem(`needs ${field} as a ${check.type}`);
  }
  const longQuestionProblem = findLongQuestionProblem({ question: fields.question as string, options: fields.options as QuestionOption[], why: fields.why });
  if (longQuestionProblem !== undefined) return { text: longQuestionProblem, isTooLong: true };
  const answers = (fields.options as QuestionOption[]).map((option) => option.answer);
  if (!answers.includes(fields.recommendedAnswer as string)) return problem(`recommends ${JSON.stringify(fields.recommendedAnswer)}, which is not the answer of one of its options`);
  const sources = fields.sources;
  if (!Array.isArray(sources) || sources.length === 0 || !sources.every((source) => sourceNames.includes(source))) {
    return problem(`needs sources as a non-empty list of the board's sources, one of: ${sourceNames.join(", ")}`);
  }
  return undefined;
}

/**
 * Makes the question cards of the start-up questions. A question card rests on the sources its question is about alone,
 * so that it stays while they do, whatever happens to the cards made from them. An answered or declined question gets
 * its card too, so that the prompt history can show its options; the card is never shown.
 */
export function makeStartUpQuestionCards(
  questions: readonly StartUpQuestion[],
  settledCardIds: ReadonlySet<string>,
  choice: AgentProgramChoice,
  date: Date,
): StartUpQuestionCard[] {
  return questions.map((question, index) => {
    const id = nameStartUpQuestionCard(index);
    const record: StartUpQuestionCard["record"] = {
      kind: "question",
      agentProgram: choice.agentProgram,
      model: choice.model,
      date: formatLocalDate(date),
      question: question.question,
      options: question.options,
      why: question.why,
      recommendedAnswer: question.recommendedAnswer,
      restsOn: [],
      sources: question.sources,
    };
    return { id, html: writeQuestionCardHtml(question), record, isSettled: settledCardIds.has(id) };
  });
}

/** A question card is text only: the question; the app draws its why and its options below it. */
function writeQuestionCardHtml({ question }: StartUpQuestion): string {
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
</body>
</html>
`;
}
