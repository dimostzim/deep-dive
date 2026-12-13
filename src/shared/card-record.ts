// The card record: what is kept about where a card came from and how it was made, one JSON file per card.

/** The folder of a board that holds its sources. */
export const SOURCES_FOLDER = "sources";
/** The Python version of every board's Python environment: not the newest, so that most packages have builds for it. */
export const PYTHON_VERSION = "3.12";

export const CARD_KINDS = ["extracted", "computed", "insight", "direction", "question", "suggestion", "user"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

/** What the card record of every card holds. */
interface CommonFields {
  kind: CardKind;
  agentProgram: string;
  model: string;
  /** When the card was made. */
  date: string;
  /**
   * The next question the card raises and does not answer, which fills the prompt box of the enlarged card; left out
   * when the card raises none. A question card, itself a question, has none.
   */
  followUpQuestion?: string;
  /**
   * The question the card answers, in one sentence; an open question of the interest profile word for word when it
   * answers one. Cards made before the field was asked for have none.
   */
  answers?: string;
}

interface ExtractedFields {
  /** The file name of the source in the board's sources folder. */
  source: string;
  /** The page in the source, counting from 1. */
  page: number;
  /** The figure or table number as the source names it, such as "Figure 2b" or "Table 1". */
  figure: string;
  /**
   * The caption, word for word from the source; for one panel of a figure with several panels, the part
   * about that panel, after the caption's opening sentence when the part needs it. A piece of code, or a
   * figure or table without a caption in the source, has none.
   */
  caption?: string;
}

interface ComputedFields {
  code: string;
  /** The file names of the data files the card was computed from. */
  inputFiles: string[];
  /** The version of python and of each package the code used, by package name; without python, the code used the board's Python, PYTHON_VERSION. */
  packageVersions: Record<string, string>;
  /** Only when the card recreates a figure of a paper from a data file: that figure. */
  originalFigure?: OriginalFigure;
  /** Only for a card made by a run of a spec: the board-relative paths of the saved scripts that produced it, in the order they ran. */
  scripts?: string[];
}

/** A figure in a PDF source, named as the card record of an extracted card names it. */
export interface OriginalFigure {
  source: string;
  page: number;
  figure: string;
}

interface InsightFields {
  /** The ids of the cards the insight card rests on. */
  restsOn: string[];
  /** The reasoning, in a few sentences. */
  reasoning: string;
}

/**
 * A direction card made before its card record held its three parts has none of them; the card checker asks the card
 * record of any other direction card for its three parts.
 */
interface DirectionFields {
  /** The ids of the cards the direction card rests on; the card checker asks for at least two independent cards that hold results. */
  restsOn: string[];
  /** What the cards it rests on have in common, in one or two sentences. */
  conclusion?: string;
  /** The strongest limitation of the conclusion, or a competing explanation, in one or two sentences. */
  limitation?: string;
  /** The next observation or analysis that would tell the conclusion and its limitation apart, in one or two sentences. */
  nextTest?: string;
  /** The spec id of the spec in Jobs that carries out the next test, when the next test is an analysis the app can run. */
  nextTestSpec?: string;
  /** The card id of the strongest result for the conclusion; the card checker asks for one of the results that `restsOn` leads to. */
  supports?: string;
  /**
   * The card id of the strongest result against the conclusion, or of the one the limitation is about, when there is
   * one; the card checker asks for one of the results that `restsOn` leads to.
   */
  against?: string;
}

interface QuestionFields {
  /** The question to the user, in one line of at most MAX_QUESTION_WORDS words. */
  question: string;
  /** The answers the user can pick, 2 to 4, each with the cards that support it. */
  options: QuestionOption[];
  /**
   * What the choice changes, in one sentence of at most MAX_WHY_WORDS words, which the window shows when the user asks
   * why. A question card made before short questions has none; the card checker asks any other question card for it.
   */
  why?: string;
  /** Only in a question card made before short questions: what only the user can decide, in one sentence. */
  preference?: string;
  /** The answer of the option the run recommends. */
  recommendedAnswer: string;
  /** The ids of the cards the question is about; the card checker asks for at least one, or for a source in "sources". */
  restsOn: string[];
  /** In a start-up question card: the file names of the sources the question is about, which the app writes. */
  sources?: string[];
}

/** One answer of a question card that the user can pick. */
export interface QuestionOption {
  /** The answer, a label of at most MAX_OPTION_WORDS words. */
  answer: string;
  /** Only in a question card made before short questions: what the app does next when the user picks this answer. */
  effect?: string;
  /** The ids of the cards on the board that support picking this answer. */
  restsOn?: string[];
}

/** The fewest and most options of a question card. */
export const MIN_QUESTION_OPTIONS = 2;
export const MAX_QUESTION_OPTIONS = 4;
/** The most words of a question, of the answer of an option, and of the why of a question. */
export const MAX_QUESTION_WORDS = 12;
export const MAX_OPTION_WORDS = 8;
export const MAX_WHY_WORDS = 30;

/** The number of words of a text: its runs of characters between white space. */
function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

/**
 * What makes a question too long to answer quickly, for the start-up questions and the question cards a run writes,
 * whose fields have the types their checks ask for: a question, an answer or a why with more words than its limit, a
 * missing why, or an option that says what it does next; undefined when there is none. The app never shortens a text.
 */
export function findLongQuestionProblem({ question, options, why }: { question: string; options: readonly QuestionOption[]; why: unknown }): string | undefined {
  if (countWords(question) > MAX_QUESTION_WORDS) return `has a question of ${countWords(question)} words, more than ${MAX_QUESTION_WORDS}`;
  const longAnswer = options.find((option) => countWords(option.answer) > MAX_OPTION_WORDS);
  if (longAnswer !== undefined) return `has the answer ${JSON.stringify(longAnswer.answer)} of ${countWords(longAnswer.answer)} words, more than ${MAX_OPTION_WORDS}`;
  if (options.some((option) => option.effect !== undefined)) return 'has an option with an "effect": an option is its answer alone';
  if (typeof why !== "string" || why.trim() === "") return 'has no "why", what the choice changes';
  if (countWords(why) > MAX_WHY_WORDS) return `has a why of ${countWords(why)} words, more than ${MAX_WHY_WORDS}`;
  return undefined;
}

interface SuggestionFields {
  reason: string;
  /** The web address (http or https) of the suggested paper or online resource. */
  link?: string;
  /** Only in an analysis suggestion card of an earlier version, which the card checker rejects and the app turns into a spec: its Python script. */
  code?: string;
  /** Only in an analysis suggestion card of an earlier version: the Python packages its script imports. */
  packages?: string[];
}

interface UserFields {
  /** Optional user-written note text shown in the card. */
  note?: string;
  /** Original file name of the user's uploaded figure or image, when one was attached. */
  imageName?: string;
}

export type CardRecord =
  | (Omit<CommonFields, "kind"> &
      (
        | ({ kind: "extracted" } & ExtractedFields)
        | ({ kind: "computed" } & ComputedFields)
        | ({ kind: "insight" } & InsightFields)
        | ({ kind: "direction" } & DirectionFields)
        | ({ kind: "suggestion" } & SuggestionFields)
        | ({ kind: "user" } & UserFields)
      ))
  | (Omit<CommonFields, "kind" | "followUpQuestion" | "answers"> & { kind: "question" } & QuestionFields);

/** The fields of a card record that have the type their name asks for; an empty text counts as missing. */
export type CardRecordFields = Partial<
  CommonFields & ExtractedFields & ComputedFields & InsightFields & DirectionFields & QuestionFields & SuggestionFields & UserFields
>;
export type CardRecordField = keyof CardRecordFields;

/** The type of a field of the card record: its name in messages, and the check of a value. */
export interface FieldCheck {
  type: string;
  hasType(value: unknown): boolean;
}

const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const TEXT: FieldCheck = { type: "text", hasType: isText };
const ANY_STRING: FieldCheck = { type: "string", hasType: (value) => typeof value === "string" };
const ANY_STRING_IF_PRESENT: FieldCheck = { type: "string, when it is there", hasType: (value) => value === undefined || typeof value === "string" };
const PAGE_NUMBER: FieldCheck = { type: "page number", hasType: (value) => Number.isInteger(value) && (value as number) >= 1 };
// A list that holds an empty text is wrong.
const TEXT_LIST: FieldCheck = { type: "list of texts", hasType: (value) => Array.isArray(value) && value.every(isText) };
const NON_EMPTY_TEXT_LIST: FieldCheck = { type: "non-empty list of texts", hasType: (value) => TEXT_LIST.hasType(value) && (value as unknown[]).length > 0 };
// A field that a card record may leave out; when it is there, it is a text.
const TEXT_IF_PRESENT: FieldCheck = { type: "text, when it is there", hasType: (value) => value === undefined || isText(value) };
// A list field that a card record may leave out; when it is there, it is a list of texts.
const TEXT_LIST_IF_PRESENT: FieldCheck = { type: "list of texts, when it is there", hasType: (value) => value === undefined || TEXT_LIST.hasType(value) };
/** Parses an http or https address with a host and no credentials or whitespace; undefined otherwise. */
export function parseHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value === "" || value !== value.trim() || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "" || url.username !== "" || url.password !== "") {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}
// A suggested paper or online resource has an http or https link.
const HTTP_LINK_IF_PRESENT: FieldCheck = {
  type: "http or https address, when it is there",
  hasType: (value) => value === undefined || parseHttpUrl(value) !== undefined,
};
const TEXT_MAP: FieldCheck = {
  type: "map of texts to texts",
  hasType: (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.entries(value).every(([key, text]) => isText(key) && isText(text)),
};
const QUESTION_OPTIONS: FieldCheck = {
  type: `list of ${MIN_QUESTION_OPTIONS} to ${MAX_QUESTION_OPTIONS} options, each {"answer": a text, "restsOn": a list of texts, when it is there}, with different answers`,
  hasType: (value) => {
    if (!Array.isArray(value) || value.length < MIN_QUESTION_OPTIONS || value.length > MAX_QUESTION_OPTIONS) return false;
    const isOption = (option: unknown) =>
      typeof option === "object" &&
      option !== null &&
      !Array.isArray(option) &&
      isText((option as Record<string, unknown>).answer) &&
      TEXT_IF_PRESENT.hasType((option as Record<string, unknown>).effect) &&
      TEXT_LIST_IF_PRESENT.hasType((option as Record<string, unknown>).restsOn);
    return value.every(isOption) && new Set(value.map((option: QuestionOption) => option.answer.trim())).size === value.length;
  },
};
const ORIGINAL_FIGURE_IF_PRESENT: FieldCheck = {
  type: 'figure of a PDF source, {"source": a text, "page": a page number, "figure": a text}, when it is there',
  hasType: (value) => {
    if (value === undefined) return true;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const { source, page, figure } = value as Record<string, unknown>;
    return TEXT.hasType(source) && PAGE_NUMBER.hasType(page) && TEXT.hasType(figure);
  },
};

export function isCardKind(value: unknown): value is CardKind {
  return CARD_KINDS.includes(value as CardKind);
}

/** The checks of the fields besides `kind` that every card record holds. */
export const COMMON_FIELD_CHECKS: Record<Exclude<keyof CommonFields, "kind">, FieldCheck> = {
  agentProgram: TEXT,
  model: TEXT,
  date: TEXT,
  followUpQuestion: TEXT_IF_PRESENT,
  answers: TEXT_IF_PRESENT,
};

/** The checks of the fields that the card record of each card kind holds besides the common fields. */
export const KIND_FIELD_CHECKS: {
  extracted: Record<keyof ExtractedFields, FieldCheck>;
  computed: Record<keyof ComputedFields, FieldCheck>;
  insight: Record<keyof InsightFields, FieldCheck>;
  direction: Record<keyof DirectionFields, FieldCheck>;
  question: Record<keyof QuestionFields, FieldCheck>;
  suggestion: Record<keyof SuggestionFields, FieldCheck>;
  user: Record<keyof UserFields, FieldCheck>;
} = {
  extracted: { source: TEXT, page: PAGE_NUMBER, figure: TEXT, caption: TEXT_IF_PRESENT },
  computed: {
    code: TEXT,
    inputFiles: NON_EMPTY_TEXT_LIST,
    packageVersions: TEXT_MAP,
    originalFigure: ORIGINAL_FIGURE_IF_PRESENT,
    scripts: TEXT_LIST_IF_PRESENT,
  },
  insight: { restsOn: NON_EMPTY_TEXT_LIST, reasoning: TEXT },
  direction: { restsOn: NON_EMPTY_TEXT_LIST, conclusion: TEXT_IF_PRESENT, limitation: TEXT_IF_PRESENT, nextTest: TEXT_IF_PRESENT, nextTestSpec: TEXT_IF_PRESENT, supports: TEXT_IF_PRESENT, against: TEXT_IF_PRESENT },
  question: {
    question: TEXT,
    options: QUESTION_OPTIONS,
    why: TEXT_IF_PRESENT,
    preference: TEXT_IF_PRESENT,
    recommendedAnswer: TEXT,
    restsOn: TEXT_LIST,
    sources: TEXT_LIST_IF_PRESENT,
  },
  suggestion: { reason: TEXT, link: HTTP_LINK_IF_PRESENT, code: TEXT_IF_PRESENT, packages: TEXT_LIST_IF_PRESENT },
  user: { note: TEXT_IF_PRESENT, imageName: TEXT_IF_PRESENT },
};

/**
 * Returns the field checks for a card record of the given kind. User cards allow an empty model string and, as user
 * cards made before the follow-up question was optional hold, an empty followUpQuestion string; a question card's
 * record needs no followUpQuestion.
 */
export function cardRecordFieldChecks(kind: CardKind): Record<string, FieldCheck> {
  if (kind === "user") {
    return {
      ...COMMON_FIELD_CHECKS,
      model: ANY_STRING,
      followUpQuestion: ANY_STRING_IF_PRESENT,
      ...KIND_FIELD_CHECKS.user,
    };
  }
  if (kind === "question") {
    const { followUpQuestion, answers, ...checks } = COMMON_FIELD_CHECKS;
    return { ...checks, ...KIND_FIELD_CHECKS.question };
  }
  return { ...COMMON_FIELD_CHECKS, ...KIND_FIELD_CHECKS[kind] };
}

const FIELD_CHECKS: Record<Exclude<CardRecordField, "kind">, FieldCheck> = {
  ...COMMON_FIELD_CHECKS,
  ...KIND_FIELD_CHECKS.extracted,
  ...KIND_FIELD_CHECKS.suggestion,
  ...KIND_FIELD_CHECKS.computed,
  ...KIND_FIELD_CHECKS.insight,
  ...KIND_FIELD_CHECKS.direction,
  ...KIND_FIELD_CHECKS.question,
  ...KIND_FIELD_CHECKS.user,
};

/** Says whether a source is a PDF file, by its name. */
export function isPdfFileName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(".pdf");
}

/** Names a figure of a PDF source as the line of origin of an extracted card does, such as "Figure 2b, paper.pdf, page 1". */
export function nameFigure({ figure, source, page }: Partial<OriginalFigure>): string {
  return [figure, source, page === undefined ? undefined : `page ${page}`].filter((part) => part !== undefined).join(", ");
}

/** Returns the page of a source that a card record points at: an extracted card's own, or the original figure of a computed card that recreates one. */
export function findSourcePage(fields: CardRecordFields): { source: string; page: number } | undefined {
  if (fields.kind === "extracted" && fields.source !== undefined && fields.page !== undefined) return { source: fields.source, page: fields.page };
  if (fields.kind === "computed" && fields.originalFigure !== undefined) return fields.originalFigure;
  return undefined;
}

/** Returns the file names in the sources folder that a card record names: an extracted card's source, a computed card's input files and the paper of the figure it recreates. */
export function listCardSources(fields: CardRecordFields): string[] {
  if (fields.kind === "extracted") return fields.source === undefined ? [] : [fields.source];
  if (fields.kind === "computed") return [...(fields.inputFiles ?? []), ...(fields.originalFigure === undefined ? [] : [fields.originalFigure.source])];
  return [];
}

/**
 * Returns the file name that a card record names as a file in the sources folder. An agent program may write the
 * sources folder in front, as "sources/paper.pdf" or "./sources/paper.pdf"; any other path stays as written, so that
 * it names no file in the sources folder.
 */
function readSourceFileName(name: string): string {
  const folder = [`./${SOURCES_FOLDER}/`, `${SOURCES_FOLDER}/`].find((start) => name.startsWith(start));
  const fileName = folder === undefined ? name : name.slice(folder.length);
  return fileName === "" || fileName.includes("/") ? name : fileName;
}

/** Reads the number out of a Python version written as `python --version` prints it, such as "Python 3.12.13". */
function readPythonVersion(version: string): string {
  return /^\s*python\s+(\d+(?:\.\d+)*)\s*$/i.exec(version)?.[1] ?? version;
}

/**
 * Returns the fields of a card record that have their type; an agent program may leave a field out or write it wrongly.
 * A file in the sources folder is named by its file name, package versions that name no python hold the board's Python, and a
 * Python version written as `python --version` prints it, such as "Python 3.12.13", is read as its number.
 */
export function readCardRecordFields(record: Record<string, unknown>): CardRecordFields {
  const fields = Object.entries(FIELD_CHECKS).filter(
    ([field, check]) => Object.hasOwn(record, field) && record[field] !== undefined && check.hasType(record[field]),
  );
  const kind = isCardKind(record.kind) ? { kind: record.kind } : {};
  const read: CardRecordFields = { ...Object.fromEntries(fields.map(([field]) => [field, record[field]])), ...kind };
  if (read.source !== undefined) read.source = readSourceFileName(read.source);
  if (read.inputFiles !== undefined) read.inputFiles = read.inputFiles.map(readSourceFileName);
  if (read.originalFigure !== undefined) read.originalFigure = { ...read.originalFigure, source: readSourceFileName(read.originalFigure.source) };
  if (read.packageVersions !== undefined && !Object.keys(read.packageVersions).some((name) => name.trim().toLowerCase() === "python")) {
    read.packageVersions = { python: PYTHON_VERSION, ...read.packageVersions };
  } else if (read.packageVersions !== undefined) {
    read.packageVersions = Object.fromEntries(
      Object.entries(read.packageVersions).map(([name, version]) => [name, name.trim().toLowerCase() === "python" ? readPythonVersion(version) : version]),
    );
  }
  return read;
}
