// The card record: what is kept about where a card came from and how it was made, one JSON file per card.

export const CARD_KINDS = ["extracted", "computed", "insight", "suggestion"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

/** What the card record of every card holds. */
interface CommonFields {
  kind: CardKind;
  agentProgram: string;
  model: string;
  /** When the card was made. */
  date: string;
  /** The one follow-up question that fills the prompt box of the enlarged card. */
  followUpQuestion: string;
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
  /** The version of each package the code used, by package name. */
  packageVersions: Record<string, string>;
}

interface InsightFields {
  /** The ids of the cards the insight card rests on. */
  restsOn: string[];
  /** The reasoning, in a few sentences. */
  reasoning: string;
}

interface SuggestionFields {
  reason: string;
  link: string;
}

export type CardRecord = Omit<CommonFields, "kind"> &
  (
    | ({ kind: "extracted" } & ExtractedFields)
    | ({ kind: "computed" } & ComputedFields)
    | ({ kind: "insight" } & InsightFields)
    | ({ kind: "suggestion" } & SuggestionFields)
  );

/** The fields of a card record that have the type their name asks for; an empty text counts as missing. */
export type CardRecordFields = Partial<CommonFields & ExtractedFields & ComputedFields & InsightFields & SuggestionFields>;
export type CardRecordField = keyof CardRecordFields;

/** The type of a field of the card record: its name in messages, and the check of a value. */
export interface FieldCheck {
  type: string;
  hasType(value: unknown): boolean;
}

const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const TEXT: FieldCheck = { type: "text", hasType: isText };
const PAGE_NUMBER: FieldCheck = { type: "page number", hasType: (value) => Number.isInteger(value) && (value as number) >= 1 };
// A list that holds an empty text is wrong.
const TEXT_LIST: FieldCheck = { type: "list of texts", hasType: (value) => Array.isArray(value) && value.every(isText) };
const NON_EMPTY_TEXT_LIST: FieldCheck = { type: "non-empty list of texts", hasType: (value) => TEXT_LIST.hasType(value) && (value as unknown[]).length > 0 };
// A field that a card record may leave out; when it is there, it is a text.
const TEXT_IF_PRESENT: FieldCheck = { type: "text, when it is there", hasType: (value) => value === undefined || isText(value) };
const TEXT_MAP: FieldCheck = {
  type: "map of texts",
  hasType: (value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(isText),
};

export function isCardKind(value: unknown): value is CardKind {
  return CARD_KINDS.includes(value as CardKind);
}

/** The checks of the fields besides `kind` that every card record holds. */
export const COMMON_FIELD_CHECKS: Record<Exclude<keyof CommonFields, "kind">, FieldCheck> = {
  agentProgram: TEXT,
  model: TEXT,
  date: TEXT,
  followUpQuestion: TEXT,
};

/** The checks of the fields that the card record of each card kind holds besides the common fields. */
export const KIND_FIELD_CHECKS: {
  extracted: Record<keyof ExtractedFields, FieldCheck>;
  computed: Record<keyof ComputedFields, FieldCheck>;
  insight: Record<keyof InsightFields, FieldCheck>;
  suggestion: Record<keyof SuggestionFields, FieldCheck>;
} = {
  extracted: { source: TEXT, page: PAGE_NUMBER, figure: TEXT, caption: TEXT_IF_PRESENT },
  computed: { code: TEXT, inputFiles: TEXT_LIST, packageVersions: TEXT_MAP },
  insight: { restsOn: NON_EMPTY_TEXT_LIST, reasoning: TEXT },
  suggestion: { reason: TEXT, link: TEXT },
};

const FIELD_CHECKS: Record<Exclude<CardRecordField, "kind">, FieldCheck> = {
  ...COMMON_FIELD_CHECKS,
  ...KIND_FIELD_CHECKS.extracted,
  ...KIND_FIELD_CHECKS.computed,
  ...KIND_FIELD_CHECKS.insight,
  ...KIND_FIELD_CHECKS.suggestion,
};

/** Says whether a source is a PDF file, by its name. */
export function isPdfFileName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(".pdf");
}

/** Returns the fields of a card record that have their type; an agent program may leave a field out or write it wrongly. */
export function readCardRecordFields(record: Record<string, unknown>): CardRecordFields {
  const fields = Object.entries(FIELD_CHECKS).filter(([field, check]) => Object.hasOwn(record, field) && check.hasType(record[field]));
  const kind = isCardKind(record.kind) ? { kind: record.kind } : {};
  return { ...Object.fromEntries(fields.map(([field]) => [field, record[field]])), ...kind };
}
