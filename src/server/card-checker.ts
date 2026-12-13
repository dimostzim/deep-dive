// The card checker: decides whether a finished card may be shown. A finished card is shown only when its
// card record is a card record of its card kind, it leads with a picture, and, for an extracted card, its
// card record points at a page that exists in a PDF source, and, for a computed card, it leads with an <svg>
// using the shared Nature figure style and its card record names data files among the sources and, for a
// recreated figure, an original figure on a page of a PDF source. A text card, a direction or question card or a
// suggestion card without a figure of its paper, needs no picture: it shows text and passes the strict HTML checks of
// a user card. A direction card rests on at least two cards on the board, and a question card on at least one, and
// offers an option with its recommended answer. A direction card also states its conclusion, limitation and next test
// and rests on two independent results, and a question card also offers two options backed by cards on the board; a
// start-up question card, and a direction or question card made before these rules, need neither. A question card is
// short: a question, answers and a why within their word limits, and options without what they do next; a start-up
// question card, which the app wrote from a start-up question checked the same way, and a question card made before
// this rule, which named the preference only the user can decide instead of a why, are checked as before. The cards an
// insight card, a direction card and an option of a question card rest on lead to results: a suggestion or question
// card is no evidence; cards made before this rule are checked as before.

import { createHash } from "node:crypto";
import path from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { CARD_WIDTHS, type CardWidth } from "../shared/api.ts";
import {
  CARD_KINDS,
  cardRecordFieldChecks,
  findSourcePage,
  isCardKind,
  isPdfFileName,
  readCardRecordFields,
  type CardKind,
  type CardRecordFields,
  findLongQuestionProblem,
  type QuestionOption,
} from "../shared/card-record.ts";
import {
  AXIS_LABEL_PX,
  CARD_FIGURE_WIDTHS,
  CARD_STYLE,
  FIGURE_BACKGROUND,
  FIGURE_STYLE_ID,
  FIGURE_SVG_STYLE,
  FIGURE_TEXT_COLOUR,
  FIGURE_WIDTH_TOLERANCE_RATIO,
  LEGACY_CARD_STYLES,
  MAX_FIGURE_ASPECT_RATIO,
  MAX_FIGURE_HEIGHT,
  MAX_TEXT_PX,
  MIN_FIGURE_HEIGHT,
  MIN_TEXT_PX,
  normaliseCssWhitespace,
  PANEL_LABEL_PX,
  TEXT_PX,
  TICK_LABEL_PX,
  WONG_PALETTE,
} from "./figure-style.ts";
import { countPdfPages } from "./pdf-tools.ts";
import { START_UP_QUESTION_CARD_ID_PREFIX } from "./start-up-questions.ts";
import { stripCssComments } from "./user-card.ts";

/** What a card's body shows first: an image inside the card file, a drawing (<svg> or <canvas>), or something else or nothing. */
export type LeadPicture = "image" | "drawing" | undefined;

/** What the card checker learns by parsing a finished card file once. */
export interface CardHtmlCheck {
  leadPicture: LeadPicture;
  /** Raw content of the first `<meta name="card-width">` element parsed from the DOM, or undefined if absent. */
  widthText: string | undefined;
  /** First `<h1>` (or `<title>`) text extracted from the card HTML for process labels, or undefined if absent. */
  title?: string;
  /** Text of the first `<h1>` of the card body with its white space collapsed, or undefined if absent; a question card shows its question there. */
  heading?: string;
  /** Why a computed card's figure does not conform to the shared Nature figure style; checked only for computed cards. */
  figureStyleProblem: string | undefined;
  /** Why a non-user card's HTML fails basic safety checks (inline event handlers or scripts inside SVG). */
  cardSafetyProblem?: string;
  /**
   * Why a non-user card's HTML shows no text or fails the strict safety checks, completing "it is a direction card "; used
   * only when its card record is a text card's.
   */
  textCardProblem?: string;
  /** True only when the text and strict safety checks of a text card were run during inspection. */
  textCardChecked?: boolean;
  /** True only when user-card HTML safety checks were run during inspection. */
  userCardChecked?: boolean;
  /** Why a user card's HTML fails basic safety or content checks; checked only for registered user cards. */
  userCardProblem?: string;
}

/** What the card checker needs to know about the board around a card, read once per board read. */
export interface CardContext {
  sourcesFolder: string;
  /** The files in the sources folder by their name in Unicode form NFC; links and folders are left out. */
  sourceNames: Map<string, string>;
  /** The ids of the card files in the cards folder. */
  cardIds: string[];
  /** The cards that passed the check, with the fields of their card records: the only cards a card can rest on. */
  shownCardRecords: ReadonlyMap<string, CardRecordFields>;
  /**
   * By card id, the hash (see `hashCardRecord`) of the card record of each direction and question card that was on the
   * board before the card checker asked for their evidence; such a card is checked as before while its card record stays the same.
   */
  cardsBeforeEvidenceRules: ReadonlyMap<string, string>;
  /**
   * By card id, the hash of the card record of each insight, direction and question card that was on the board before
   * the card checker asked that the cards it rests on lead to results; such a card is checked as before while its card
   * record stays the same.
   */
  cardsBeforeResultRules: ReadonlyMap<string, string>;
  /**
   * By card id, the hash of the card record of each question card that was on the board before the card checker asked
   * for short questions; such a card is checked as before while its card record stays the same.
   */
  cardsBeforeShortQuestionRules: ReadonlyMap<string, string>;
  /** By card id, the hash of the card record of each start-up question card, as the app wrote it. */
  startUpQuestionCards: ReadonlyMap<string, string>;
  /** The ids of cards registered by the server in user-cards.json. */
  userCardIds: ReadonlySet<string>;
}

/**
 * The card kinds that show only text, as a suggestion card without a figure of its paper does; their HTML passes the
 * strict safety checks: no scripts, no active elements and no external addresses.
 */
const TEXT_CARD_KINDS: readonly CardKind[] = ["direction", "question"];
/** The fewest cards a direction card rests on, and the fewest options with cards behind them a question card offers. */
const MIN_DIRECTION_RESTS_ON = 2;
const MIN_SUPPORTED_QUESTION_OPTIONS = 2;
/** The card kinds that hold a result, which a direction card made before the card checker followed its cards to their results counts. */
const RESULT_CARD_KINDS: readonly CardKind[] = ["extracted", "computed", "insight", "user"];
/** The card kinds that are results themselves; an insight or direction card leads to the results of the cards it rests on. */
const OWN_RESULT_CARD_KINDS: readonly CardKind[] = ["extracted", "computed", "user"];
/** Elements whose content is not shown as the card's content. */
const UNSHOWN_ELEMENTS = new Set(["script", "style", "template", "noscript"]);
/** Maximum HTML DOM nesting depth accepted before rejecting a card without traversing deeply nested trees. */
const MAX_HTML_NESTING_DEPTH = 512;
/** A card loads nothing, so an image shows only when its address holds an image. */
const IMAGE_DATA_ADDRESS = /^data:image\/[^,]+,./i;
/** Rounding tolerance (in SVG user units) for viewBox bounds and full-bleed background coverage. */
const DIMENSION_TOLERANCE = 0.5;
/** Minimum opacity for black text on white to stay above 4.5:1 WCAG contrast. */
const MIN_TEXT_OPACITY = 0.55;
const ALLOWED_FIGURE_COLOURS = new Set<string>([...Object.values(WONG_PALETTE), FIGURE_BACKGROUND]);
const ALLOWED_FONT_FAMILIES = new Set(["arial", "helvetica", "sans-serif"]);
const FORBIDDEN_SVG_TAGS = new Set([
  "filter",
  "pattern",
  "foreignobject",
  "script",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
]);
const STRICT_FORBIDDEN_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "foreignobject",
  "base",
  "applet",
  "link",
  "select",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "audio",
  "video",
  // Form controls: the app draws the answers under a question card, so no text card holds a control of its own.
  "form",
  "input",
  "button",
  "textarea",
]);
const STRICT_FORBIDDEN_ATTRS = new Set(["ping", "cursor"]);
const STRICT_URL_ATTRS = new Set(["src", "href", "xlink:href", "action", "formaction", "poster", "data", "srcset", "background", "ping"]);
const STRICT_CSS_URL_ATTRS = new Set(["fill", "stroke", "clip-path", "mask", "filter", "marker-start", "marker-mid", "marker-end", "cursor"]);
const SAFE_FRAGMENT_REF = /^#[^\s"'()<>\\]+$/;
const IMAGE_SET_PATTERN = /(?:^|[^a-z0-9_-])(?:-[a-z]+-)?image-set\s*\(/i;
const FILTER_PRIMITIVE_TAG = /^fe[a-z]/;
const PANEL_LABEL_TEXT = /^[a-z]$/;
const SCALE_OR_MATRIX_TRANSFORM = /\b(?:scale|scalex|scaley|scale3d|matrix|matrix3d)\s*\(/i;
const CANONICAL_CARD_STYLES = new Set([CARD_STYLE, ...LEGACY_CARD_STYLES].map(normaliseCssWhitespace));
const CANONICAL_SVG_STYLE = FIGURE_SVG_STYLE.trim();

type LeadNode =
  | { kind: "image" }
  | { kind: "svg"; element: DefaultTreeAdapterTypes.Element; ancestors: DefaultTreeAdapterTypes.Element[] }
  | { kind: "canvas" }
  | { kind: "other" };

interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CompoundSelector {
  tag: string | undefined;
  classes: string[];
  ids: string[];
  attrs: { name: string; value: string | undefined }[];
}

interface ParsedSelector {
  raw: string;
  parts: CompoundSelector[];
  combinators: (" " | ">" | "+" | "~")[];
}

interface ParsedCssRule {
  selectors: ParsedSelector[];
  declarations: Map<string, string>;
}

interface ElementWithAncestors {
  element: DefaultTreeAdapterTypes.Element;
  ancestors: DefaultTreeAdapterTypes.Element[];
}

interface InheritedTextStyle {
  fontSize: number;
  fontWeight: string;
  fontStyle: string;
  opacity: number;
  fillOpacity: number;
  fillAlpha: number;
  hasScaleTransform: boolean;
  inPanelLabel: boolean;
  inText: boolean;
}

/** Reads what the card file shows first, its parsed `<meta name="card-width">`, and its lead figure; parses the card file once. */
export function inspectCardHtml(html: string, options: { checkUserCard?: boolean } = {}): CardHtmlCheck {
  const document = parse(html);
  if (exceedsMaxDomDepth(document, MAX_HTML_NESTING_DEPTH)) {
    if (options.checkUserCard) {
      return {
        leadPicture: undefined,
        widthText: undefined,
        figureStyleProblem: undefined,
        userCardChecked: true,
        userCardProblem: `it is a user card whose HTML exceeds the maximum nesting depth (${MAX_HTML_NESTING_DEPTH})`,
      };
    }
    return {
      leadPicture: undefined,
      widthText: undefined,
      figureStyleProblem: undefined,
      cardSafetyProblem: `its HTML exceeds the maximum nesting depth (${MAX_HTML_NESTING_DEPTH})`,
    };
  }
  const widthText = readCardWidthMetaText(document);
  const htmlElement = document.childNodes.find((node) => node.nodeName === "html") as DefaultTreeAdapterTypes.Element;
  // A frameset document has no body, and shows nothing of its own.
  const body = htmlElement.childNodes.find((node) => node.nodeName === "body") as DefaultTreeAdapterTypes.Element | undefined;
  const title = readCardTitle(document, body);
  const heading = body === undefined ? undefined : readHeading(body);
  const lead = body === undefined ? undefined : findLeadNode(body, [htmlElement, body]);
  const leadPicture: LeadPicture =
    lead === undefined || lead.kind === "other" ? undefined : lead.kind === "image" ? "image" : "drawing";
  if (options.checkUserCard) {
    const userCardProblem =
      prefixUserCardProblem(findStrictSafetyProblem(document)) ??
      (leadPicture === undefined && (body === undefined || !hasVisibleText(body))
        ? "it is a user card with no picture or text"
        : undefined);
    return userCardProblem === undefined
      ? { leadPicture, widthText, ...(title === undefined ? {} : { title }), figureStyleProblem: undefined, userCardChecked: true }
      : { leadPicture, widthText, ...(title === undefined ? {} : { title }), figureStyleProblem: undefined, userCardChecked: true, userCardProblem };
  }
  const cardSafetyProblem = findAgentCardSafetyProblem(document);
  const textCardProblem = findStrictSafetyProblem(document) ?? (body === undefined || !hasVisibleText(body) ? "with no text" : undefined);
  const figureStyleProblem =
    lead === undefined || lead.kind === "other" || lead.kind === "image"
      ? undefined
      : lead.kind === "canvas"
        ? "its figure is a <canvas>, not an <svg> using the shared figure style"
        : findFigureStyleProblem(document, lead.element, lead.ancestors, widthText);
  return {
    leadPicture,
    widthText,
    ...(title === undefined ? {} : { title }),
    ...(heading === undefined ? {} : { heading }),
    figureStyleProblem,
    ...(cardSafetyProblem === undefined ? {} : { cardSafetyProblem }),
    ...(textCardProblem === undefined ? {} : { textCardProblem }),
    textCardChecked: true,
  };
}

/** The check kept for a card file whose inspection threw; it hides the card whatever its card kind. */
export function describeUninspectedHtml(error: unknown): CardHtmlCheck {
  return {
    leadPicture: undefined,
    widthText: undefined,
    figureStyleProblem: undefined,
    cardSafetyProblem: `its HTML could not be inspected safely (${error instanceof Error ? error.message : String(error)})`,
  };
}

/**
 * Returns why a finished card is not shown, or undefined when it is shown. A finished card has a card
 * file that ends with </html> and a card record that is a JSON object.
 */
export async function findCardProblem(
  context: CardContext,
  htmlCheck: CardHtmlCheck,
  record: Record<string, unknown>,
  cardId: string,
): Promise<string | undefined> {
  const recordProblem = findCardRecordProblem(record);
  if (recordProblem !== undefined) return `its card record ${recordProblem}`;
  if (record.kind === "user") {
    if (!context.userCardIds.has(cardId)) {
      return `its card record claims kind "user" but "${cardId}" is not registered in user-cards.json`;
    }
    if (!htmlCheck.userCardChecked) {
      return "it is a user card that has not passed user-card HTML safety checks";
    }
    return htmlCheck.userCardProblem;
  }
  if (context.userCardIds.has(cardId)) {
    return `its card id "${cardId}" is registered in user-cards.json as a user panel, not kind "${String(record.kind)}"`;
  }
  if (htmlCheck.cardSafetyProblem !== undefined) return htmlCheck.cardSafetyProblem;
  if (TEXT_CARD_KINDS.includes(record.kind as CardKind) || (record.kind === "suggestion" && htmlCheck.leadPicture === undefined)) {
    if (!htmlCheck.textCardChecked) return `it is a ${String(record.kind)} card that has not passed the text-card HTML checks`;
    if (htmlCheck.textCardProblem !== undefined) return `it is a ${String(record.kind)} card ${htmlCheck.textCardProblem}`;
  }
  if (record.kind === "question") {
    // The answer is recorded against the record's question, so the card must show that question.
    if (htmlCheck.heading === undefined) return "it is a question card whose card file has no <h1> holding the question";
    const recordedQuestion = collapseWhiteSpace(record.question as string);
    if (htmlCheck.heading !== recordedQuestion) {
      return `its card file shows the question ${JSON.stringify(htmlCheck.heading)}, not the question of its card record, ${JSON.stringify(recordedQuestion)}`;
    }
    const restsOn = (record.restsOn as string[]).filter((restsOnId) => restsOnId !== cardId);
    const sources = (record.sources as string[] | undefined) ?? [];
    if (restsOn.length === 0 && sources.length === 0) return "its card record rests on no card other than itself and names no source";
    const missingSources = sources.filter((source) => !context.sourceNames.has(source.normalize("NFC")));
    if (missingSources.length > 0) return `its card record names sources that are not in the sources folder: ${missingSources.join(", ")}`;
    const options = record.options as QuestionOption[];
    if (!options.some((option) => option.answer === record.recommendedAnswer)) {
      return `its card record recommends ${JSON.stringify(record.recommendedAnswer)}, which is not the answer of one of its options`;
    }
    const restsOnProblem = findRestsOnProblem(context, restsOn);
    if (restsOnProblem !== undefined || isStartUpQuestionCard(context, record, cardId)) return restsOnProblem;
    if (!isBeforeShortQuestionRules(context, record, cardId)) {
      const longQuestionProblem = findLongQuestionProblem({ question: record.question as string, options, why: record.why });
      if (longQuestionProblem !== undefined) return `its card record ${longQuestionProblem}`;
    }
    if (isBeforeEvidenceRules(context, record, cardId)) return undefined;
    return findQuestionEvidenceProblem(context, record, options, cardId);
  }
  if (record.kind === "direction") {
    const restsOn = record.restsOn as string[];
    if (restsOn.includes(cardId)) return "its card record rests on itself";
    const restsOnProblem = findRestsOnProblem(context, restsOn);
    if (restsOnProblem !== undefined) return restsOnProblem;
    const resultIds = [...new Set(restsOn)].filter((restsOnId) => RESULT_CARD_KINDS.includes(context.shownCardRecords.get(restsOnId)!.kind!));
    if (isBeforeEvidenceRules(context, record, cardId)) {
      if (resultIds.length < MIN_DIRECTION_RESTS_ON) {
        return `its card record rests on ${resultIds.length} card, not on at least ${MIN_DIRECTION_RESTS_ON} cards that hold results`;
      }
      return undefined;
    }
    const missingPart = (["conclusion", "limitation", "nextTest"] as const).find((field) => record[field] === undefined);
    if (missingPart !== undefined) return `its card record has no ${missingPart}`;
    if (isBeforeResultRules(context, record, cardId)) {
      const independentResultCount = new Set(resultIds.map((resultId) => nameEvidenceByLabel(resultId, context.shownCardRecords.get(resultId)!))).size;
      if (independentResultCount < MIN_DIRECTION_RESTS_ON) {
        return `its card record rests on ${independentResultCount} independent card that holds results, not on at least ${MIN_DIRECTION_RESTS_ON}: extracted cards of the same figure of the same source, and computed cards with the same input files and code, count once`;
      }
      return undefined;
    }
    const independentResultCount = listResults(context, restsOn).size;
    if (independentResultCount < MIN_DIRECTION_RESTS_ON) {
      return `its card record rests on cards that lead to ${independentResultCount} independent result, not to at least ${MIN_DIRECTION_RESTS_ON}: an insight or direction card counts as the results it rests on, extracted cards of the same figure of the same source, whatever the panel, count once, and so do computed cards with the same input files and code`;
    }
    return undefined;
  }
  if (htmlCheck.leadPicture === undefined && record.kind !== "suggestion") return "it does not lead with a picture: an <img> with an image data: address, an <svg> or a <canvas>, before any text";
  if (record.kind === "extracted") {
    if (htmlCheck.leadPicture !== "image") return "it is an extracted card that does not lead with an image, the crop";
    const pageProblem = await findPageProblem(context, findSourcePage(readCardRecordFields(record))!);
    if (pageProblem !== undefined) return `its card record ${pageProblem}`;
  }
  if (record.kind === "computed") {
    if (htmlCheck.leadPicture !== "drawing") return "it is a computed card that does not lead with a drawing, an <svg> or a <canvas>";
    if (htmlCheck.figureStyleProblem !== undefined) return htmlCheck.figureStyleProblem;
    const computedProblem = await findComputedCardProblem(context, record);
    if (computedProblem !== undefined) return `its card record ${computedProblem}`;
  }
  if (record.kind === "insight") {
    if ((record.restsOn as string[]).includes(cardId)) return "its card record rests on itself";
    const restsOnProblem = findRestsOnProblem(context, record.restsOn as string[]);
    if (restsOnProblem !== undefined) return restsOnProblem;
    if (!isBeforeResultRules(context, record, cardId) && listResults(context, record.restsOn as string[]).size === 0) {
      return "its card record rests on no card that leads to a result: a suggestion or question card is no evidence";
    }
  }
  if (record.kind === "suggestion" && (record.code !== undefined || record.packages !== undefined)) {
    return "its card record carries analysis code or packages, but a suggestion card is for a paper or online resource and an analysis is written as an analysis plan";
  }
  if (record.kind === "suggestion" && record.link === undefined) {
    return "its card record has no link, but a suggestion card proposes a paper or online resource to add as a source";
  }
  return undefined;
}

function findRestsOnProblem(context: CardContext, restsOn: string[]): string | undefined {
  const missing = restsOn.filter((cardId) => !context.shownCardRecords.has(cardId));
  return missing.length > 0 ? `its card record rests on cards that are not on the board: ${missing.join(", ")}` : undefined;
}

/** The hash of a card record as it was parsed, which `CardContext.cardsBeforeEvidenceRules` keeps. */
export function hashCardRecord(record: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

function isBeforeEvidenceRules(context: CardContext, record: Record<string, unknown>, cardId: string): boolean {
  return context.cardsBeforeEvidenceRules.get(cardId) === hashCardRecord(record);
}

function isBeforeResultRules(context: CardContext, record: Record<string, unknown>, cardId: string): boolean {
  return context.cardsBeforeResultRules.get(cardId) === hashCardRecord(record);
}

function isBeforeShortQuestionRules(context: CardContext, record: Record<string, unknown>, cardId: string): boolean {
  return context.cardsBeforeShortQuestionRules.get(cardId) === hashCardRecord(record);
}

/**
 * Whether a question card is a start-up question card: one the app wrote, as its record of them says, or, on a board
 * made before the app kept that record, one whose card id says so and whose card record is unchanged since.
 */
export function isStartUpQuestionCard(context: Pick<CardContext, "startUpQuestionCards" | "cardsBeforeResultRules">, record: Record<string, unknown>, cardId: string): boolean {
  const hash = hashCardRecord(record);
  return context.startUpQuestionCards.get(cardId) === hash || (cardId.startsWith(START_UP_QUESTION_CARD_ID_PREFIX) && context.cardsBeforeResultRules.get(cardId) === hash);
}

/**
 * The results that a shown direction card's "supports" and "against" name, each kept only when it is one of the results
 * that its "restsOn" leads to, and why a field was left out. A wrong field costs the card its link, not its place.
 */
export function readDirectionResultLinks(context: CardContext, record: Record<string, unknown>): { supports?: string; against?: string; problem?: string } {
  const { restsOn = [], supports, against } = readCardRecordFields(record);
  const resultCardIds = listResultCardIds(context, restsOn);
  const named = { supports, against };
  const wrongFields = (["supports", "against"] as const).filter((field) => named[field] !== undefined && !resultCardIds.includes(named[field]!));
  const problems = wrongFields.map(
    (field) => `its card record names ${JSON.stringify(named[field])} in "${field}", which is not one of the results its "restsOn" leads to (${resultCardIds.join(", ")}), so that link is left out`,
  );
  return {
    ...(supports === undefined || wrongFields.includes("supports") ? {} : { supports }),
    ...(against === undefined || wrongFields.includes("against") ? {} : { against }),
    ...(problems.length === 0 ? {} : { problem: problems.join("; ") }),
  };
}

/** The results that the cards `cardIds` lead to (see `listResultCardIds`), each named by `nameResult`. */
function listResults(context: CardContext, cardIds: readonly string[]): Set<string> {
  return new Set(listResultCardIds(context, cardIds).map((cardId) => nameResult(cardId, context.shownCardRecords.get(cardId)!)));
}

/**
 * The card ids of the results that the cards `cardIds` lead to: an extracted, computed or user card is a result, an
 * insight or direction card leads to the results of the cards it rests on, and a suggestion or question card leads to
 * none. Each card is visited once.
 */
function listResultCardIds(context: CardContext, cardIds: readonly string[]): string[] {
  const resultCardIds: string[] = [];
  const visited = new Set<string>();
  const pending = [...cardIds];
  for (let cardId = pending.pop(); cardId !== undefined; cardId = pending.pop()) {
    if (visited.has(cardId)) continue;
    visited.add(cardId);
    const fields = context.shownCardRecords.get(cardId);
    if (fields === undefined) continue;
    if (OWN_RESULT_CARD_KINDS.includes(fields.kind!)) resultCardIds.push(cardId);
    else if (fields.kind === "insight" || fields.kind === "direction") pending.push(...(fields.restsOn ?? []));
  }
  return resultCardIds;
}

/**
 * At least two options of a question card rest on cards on the board; a question card made before short questions also
 * names what only the user can decide.
 */
function findQuestionEvidenceProblem(context: CardContext, record: Record<string, unknown>, options: QuestionOption[], cardId: string): string | undefined {
  if (isBeforeShortQuestionRules(context, record, cardId) && record.preference === undefined) return "its card record has no preference, what only the user can decide";
  const optionRestsOn = options.flatMap((option) => option.restsOn ?? []);
  if (optionRestsOn.includes(cardId)) return "its card record has an option that rests on the question card itself";
  const restsOnProblem = findRestsOnProblem(context, optionRestsOn);
  if (restsOnProblem !== undefined) return restsOnProblem;
  if (isBeforeResultRules(context, record, cardId)) {
    const supportedCount = options.filter((option) => (option.restsOn ?? []).length > 0).length;
    if (supportedCount < MIN_SUPPORTED_QUESTION_OPTIONS) {
      return `its card record has ${supportedCount} option that rests on cards on the board, not at least ${MIN_SUPPORTED_QUESTION_OPTIONS}`;
    }
    return undefined;
  }
  const supportedCount = options.filter((option) => listResults(context, option.restsOn ?? []).size > 0).length;
  if (supportedCount < MIN_SUPPORTED_QUESTION_OPTIONS) {
    return `its card record has ${supportedCount} option that rests on cards that lead to a result, not at least ${MIN_SUPPORTED_QUESTION_OPTIONS}: a suggestion or question card is no evidence`;
  }
  return undefined;
}

/**
 * Names what a result card shows, so that two cards of the same result count once: an extracted card by its source and
 * the figure or table its "figure" names, whatever the panel (see `nameParentFigure`), a computed card by its input
 * files and code, any other card by itself.
 */
function nameResult(cardId: string, fields: CardRecordFields): string {
  if (fields.kind === "extracted") return JSON.stringify([fields.kind, fields.source, nameParentFigure(fields.figure!, fields.page!)]);
  if (fields.kind === "computed") return JSON.stringify([fields.kind, [...(fields.inputFiles ?? [])].sort(), fields.code]);
  return JSON.stringify(["card", cardId]);
}

/** A figure or table as a paper numbers it, such as "Fig. 2b", "Figure S3" or "Extended Data Table 1", before its panel. */
const FIGURE_LABEL = /^(supplementary |extended data )?(fig(?:ure)?|tab(?:le)?)\.? ?(s?\d+)/;

/**
 * Names the figure or table that the "figure" of an extracted card shows, without its panel: "Figure 2b" and "Fig. 2c"
 * name the same figure. A label that numbers no figure or table, such as "the code of step 3", names itself on its page.
 */
function nameParentFigure(figure: string, page: number): string {
  const label = collapseWhiteSpace(figure).toLowerCase();
  const match = FIGURE_LABEL.exec(label);
  if (match === null) return JSON.stringify(["label", page, label]);
  const [, collection = "", type, number] = match;
  return JSON.stringify([collection.trim(), type!.startsWith("fig") ? "figure" : "table", number]);
}

/**
 * How a direction card made before the card checker followed its cards to their results named what a result card
 * shows: an extracted card by its source, page and figure as written, a computed card by its input files and code, any
 * other card by itself.
 */
function nameEvidenceByLabel(cardId: string, fields: CardRecordFields): string {
  if (fields.kind === "extracted") return JSON.stringify([fields.kind, fields.source, fields.page, fields.figure]);
  return nameResult(cardId, fields);
}

function findCardRecordProblem(record: Record<string, unknown>): string | undefined {
  const kind = record.kind;
  if (!isCardKind(kind)) return `has the kind ${JSON.stringify(kind)}, not one of: ${CARD_KINDS.join(", ")}`;
  for (const [field, check] of Object.entries(cardRecordFieldChecks(kind))) {
    if (!check.hasType(record[field])) return `needs ${field} as a ${check.type}`;
  }
  return undefined;
}

/** A computed card is computed from data files, so a PDF, which holds a paper, is no input file. */
async function findComputedCardProblem(context: CardContext, record: Record<string, unknown>): Promise<string | undefined> {
  const fields = readCardRecordFields(record);
  for (const inputFile of fields.inputFiles!) {
    if (inputFile.startsWith(".")) return `names the hidden input file "${inputFile}", which is not allowed`;
    if (!context.sourceNames.has(inputFile.normalize("NFC"))) return `names the input file "${inputFile}", which is not a file in the sources folder`;
    if (isPdfFileName(inputFile)) return `names the input file "${inputFile}", which is a PDF, not a data file`;
  }
  const sourcePage = findSourcePage(fields);
  if (sourcePage === undefined) return undefined;
  const pageProblem = await findPageProblem(context, sourcePage);
  return pageProblem === undefined ? undefined : `has an original figure that ${pageProblem}`;
}

async function findPageProblem(context: CardContext, { source, page }: { source: string; page: number }): Promise<string | undefined> {
  if (source.startsWith(".")) return `names the hidden source "${source}", which is not allowed`;
  const sourceName = context.sourceNames.get(source.normalize("NFC"));
  if (sourceName === undefined) return `names the source "${source}", which is not a file in the sources folder`;
  const pageCount = await countPdfPages(path.join(context.sourcesFolder, sourceName));
  if (pageCount === undefined) return `names the source "${source}", which is not a PDF that can be read`;
  if (page > pageCount) return `points at page ${page} of "${source}", which has ${pageCount} pages`;
  return undefined;
}

/** What the node shows first: an image, an <svg> (with its ancestors), a <canvas>, or something else; undefined when it shows nothing. */
function findLeadNode(node: DefaultTreeAdapterTypes.ParentNode, initialAncestors: DefaultTreeAdapterTypes.Element[]): LeadNode | undefined {
  const ancestors = [...initialAncestors];
  const stack: { node: DefaultTreeAdapterTypes.ParentNode; index: number; pushedAncestor: boolean }[] = [
    { node, index: 0, pushedAncestor: false },
  ];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.index >= top.node.childNodes.length) {
      stack.pop();
      if (top.pushedAncestor) ancestors.pop();
      continue;
    }
    const child = top.node.childNodes[top.index++]!;
    if (child.nodeName === "#text") {
      if ((child as DefaultTreeAdapterTypes.TextNode).value.trim() !== "") return { kind: "other" };
      continue;
    }
    if (!("tagName" in child) || UNSHOWN_ELEMENTS.has(child.tagName)) continue;
    if (child.tagName === "svg") return { kind: "svg", element: child, ancestors: [...ancestors] };
    if (child.tagName === "canvas") return { kind: "canvas" };
    if (child.tagName === "img") {
      const isImage = child.attrs.some((attribute) => attribute.name === "src" && IMAGE_DATA_ADDRESS.test(attribute.value.trim()));
      return isImage ? { kind: "image" } : { kind: "other" };
    }
    ancestors.push(child);
    stack.push({ node: child, index: 0, pushedAncestor: true });
  }
  return undefined;
}

/**
 * Checks that a computed card's lead <svg> conforms to the shared Nature figure style:
 * - carries data-figure-style matching FIGURE_STYLE_ID
 * - first <style> child of the lead <svg> is active and holds FIGURE_SVG_STYLE exactly (trimmed)
 * - any added <style> inside the lead <svg>, and any rule outside it that matches the lead <svg>,
 *   one of its ancestors, or an element inside it (skipping whitespace-normalised CARD_STYLE),
 *   forbids !important, @keyframes, animation and the font/all shorthands and conforms to figure rules
 * - viewBox width matches the card's width (1..4 -> 300/650/1000/1350 ±20%), height in 80..960 and <= 2x width
 * - visible, un-transformed light (#ffffff) background <rect> covering the figure (with no CSS geometry override)
 * - visible lead <svg> and container (no display:none or visibility:hidden)
 * - sans-serif Arial or Helvetica font family, 10-14 px regular text, 15 px bold upright lowercase panel labels
 * - Wong (2011) palette + #ffffff only, opaque black (#000000) text with effective opacity * fill-opacity * fill-alpha >= 0.55
 * - no <filter>, <pattern>, <foreignObject>, fe*, nested <svg viewBox>, <symbol viewBox>, scale/matrix transform on text or <use>, or multi-hue gradients
 */
function findFigureStyleProblem(
  document: DefaultTreeAdapterTypes.Document,
  svg: DefaultTreeAdapterTypes.Element,
  ancestors: DefaultTreeAdapterTypes.Element[],
  widthText: string | undefined,
): string | undefined {
  if (getAttribute(svg, "data-figure-style")?.trim() !== FIGURE_STYLE_ID) {
    return `its figure does not use the shared figure style (missing data-figure-style="${FIGURE_STYLE_ID}")`;
  }
  const viewBox = parseViewBox(getAttribute(svg, "viewbox"));
  if (viewBox === undefined) return "its figure needs a valid positive 4-number viewBox";
  const cardWidth = resolveCardWidth(widthText);
  if (cardWidth === undefined) {
    return "its figure card asks for an unsupported card-width (expected 1, 2, 3 or 4)";
  }
  const nominalWidth = CARD_FIGURE_WIDTHS[cardWidth];
  const minWidth = nominalWidth * (1 - FIGURE_WIDTH_TOLERANCE_RATIO);
  const maxWidth = nominalWidth * (1 + FIGURE_WIDTH_TOLERANCE_RATIO);
  if (viewBox.width < minWidth - DIMENSION_TOLERANCE || viewBox.width > maxWidth + DIMENSION_TOLERANCE) {
    return `its figure width is ${viewBox.width}, outside ${minWidth}–${maxWidth} for a width-${cardWidth} card (standard ${nominalWidth})`;
  }
  if (viewBox.height < MIN_FIGURE_HEIGHT - DIMENSION_TOLERANCE || viewBox.height > MAX_FIGURE_HEIGHT + DIMENSION_TOLERANCE) {
    return `its figure height is ${viewBox.height}, outside ${MIN_FIGURE_HEIGHT}–${MAX_FIGURE_HEIGHT}`;
  }
  if (viewBox.height > viewBox.width * MAX_FIGURE_ASPECT_RATIO + DIMENSION_TOLERANCE) {
    return `its figure height (${viewBox.height}) exceeds ${MAX_FIGURE_ASPECT_RATIO}x its width (${viewBox.width})`;
  }

  const svgStyles = collectElements(svg, "style");
  const firstSvgStyle = svgStyles[0];
  if (firstSvgStyle === undefined || readTextContent(firstSvgStyle).trim() !== CANONICAL_SVG_STYLE) {
    return "its figure must include the shared figure stylesheet as its first <style> element";
  }
  const firstStyleMedia = getAttribute(firstSvgStyle, "media")?.trim().toLowerCase();
  if (firstStyleMedia !== undefined && firstStyleMedia !== "" && firstStyleMedia !== "all" && firstStyleMedia !== "screen") {
    return `its figure disables the shared stylesheet with media="${firstStyleMedia}"`;
  }

  const svgTargets = collectElementsWithAncestors(svg, ancestors);
  const ancestorTargets: ElementWithAncestors[] = ancestors.map((element, index) => ({
    element,
    ancestors: ancestors.slice(0, index),
  }));
  const allFigureTargets = [...ancestorTargets, ...svgTargets];

  const svgStyleSet = new Set(svgStyles);
  const outsideStyles = collectElements(document, "style").filter((element) => !svgStyleSet.has(element));
  const addedRules: ParsedCssRule[] = [];

  for (const styleElement of svgStyles.slice(1)) {
    const cssResult = parseAndCheckStylesheet(readTextContent(styleElement), undefined, undefined);
    if (cssResult.problem !== undefined) return cssResult.problem;
    addedRules.push(...cssResult.rules);
  }
  for (const styleElement of outsideStyles) {
    const cssText = readTextContent(styleElement);
    if (CANONICAL_CARD_STYLES.has(normaliseCssWhitespace(cssText))) continue;
    const cssResult = parseAndCheckStylesheet(cssText, allFigureTargets, svgTargets);
    if (cssResult.problem !== undefined) return cssResult.problem;
    addedRules.push(...cssResult.rules);
  }

  // Check ancestors of the lead <svg> (html, body, .figure, etc.) for opacity, scale/matrix transforms, filters, visibility or dark .figure backgrounds.
  let inheritedOpacity = 1;
  let inheritedScaleTransform = false;
  for (let index = 0; index < ancestors.length; index++) {
    const ancestor = ancestors[index]!;
    const ancestorAncestors = ancestors.slice(0, index);
    const rawAncestorInlineStyle = getAttribute(ancestor, "style");
    if (rawAncestorInlineStyle !== undefined) {
      const inlineCssProblem = findMalformedOrEscapedFigureCss(rawAncestorInlineStyle, "its figure container inline style");
      if (inlineCssProblem !== undefined) return inlineCssProblem;
    }
    const ancestorStyle = collectElementCssDeclarations(ancestor, ancestorAncestors, addedRules);
    const ancestorClasses = readClassSet(ancestor);
    const filterValue = ancestorStyle.get("filter");
    if (filterValue !== undefined && filterValue.trim().toLowerCase() !== "none") {
      return `its figure container uses disallowed filter "${filterValue}"`;
    }
    const animationValue = ancestorStyle.get("animation");
    if (animationValue !== undefined && animationValue.trim().toLowerCase() !== "none") {
      return `its figure container uses disallowed animation "${animationValue}"`;
    }
    const displayValue = ancestorStyle.get("display")?.trim().toLowerCase();
    if (displayValue === "none") return "its figure container is hidden with display: none";
    const visibilityValue = ancestorStyle.get("visibility")?.trim().toLowerCase();
    if (visibilityValue === "hidden" || visibilityValue === "collapse") return `its figure container is hidden with visibility: ${visibilityValue}`;
    const rawOpacity = ancestorStyle.get("opacity");
    if (rawOpacity !== undefined) {
      const parsed = parseUnitOpacity(rawOpacity);
      if (parsed === undefined) return `its figure container uses invalid opacity "${rawOpacity}"`;
      inheritedOpacity *= parsed;
    }
    const transformValue = ancestorStyle.get("transform");
    if (transformValue !== undefined && SCALE_OR_MATRIX_TRANSFORM.test(transformValue)) {
      inheritedScaleTransform = true;
    }
    if (ancestorClasses.has("figure")) {
      for (const bgProp of ["background", "background-color"] as const) {
        const bgValue = ancestorStyle.get(bgProp);
        if (bgValue === undefined) continue;
        const color = normalizeColour(bgValue.trim().toLowerCase());
        if (color === undefined || color.hex !== FIGURE_BACKGROUND || color.alpha < 1) {
          return `its figure container uses background "${bgValue}" instead of a light (${FIGURE_BACKGROUND}) background`;
        }
      }
    }
  }

  const backgroundProblem = findLightBackgroundProblem(svg, ancestors, viewBox, addedRules);
  if (backgroundProblem !== undefined) return backgroundProblem;

  return checkSvgElement(
    svg,
    ancestors,
    {
      fontSize: TEXT_PX,
      fontWeight: "normal",
      fontStyle: "normal",
      opacity: inheritedOpacity,
      fillOpacity: 1,
      fillAlpha: 1,
      hasScaleTransform: inheritedScaleTransform,
      inPanelLabel: false,
      inText: false,
    },
    true,
    addedRules,
  );
}

function checkSvgElement(
  rootElement: DefaultTreeAdapterTypes.Element,
  rootAncestors: DefaultTreeAdapterTypes.Element[],
  rootInherited: InheritedTextStyle,
  rootIsRoot: boolean,
  addedRules: readonly ParsedCssRule[],
): string | undefined {
  const stack: {
    element: DefaultTreeAdapterTypes.Element;
    ancestors: DefaultTreeAdapterTypes.Element[];
    inherited: InheritedTextStyle;
    isRoot: boolean;
  }[] = [{ element: rootElement, ancestors: rootAncestors, inherited: rootInherited, isRoot: rootIsRoot }];

  while (stack.length > 0) {
    const { element, ancestors, inherited, isRoot } = stack.pop()!;
    const tag = element.tagName.toLowerCase();
    if (FORBIDDEN_SVG_TAGS.has(tag) || FILTER_PRIMITIVE_TAG.test(tag)) {
      return `its figure uses disallowed <${tag}> (no drop shadows, patterns, animations, scripts or embedded HTML)`;
    }
    if (!isRoot && tag === "svg" && getAttribute(element, "viewbox") !== undefined) {
      return "its figure uses a nested <svg> with a viewBox";
    }
    if (tag === "symbol" && getAttribute(element, "viewbox") !== undefined) {
      return "its figure uses a <symbol> with a viewBox";
    }

    const filterAttr = getAttribute(element, "filter");
    if (filterAttr !== undefined && filterAttr.trim().toLowerCase() !== "none") {
      return `its figure uses disallowed filter "${filterAttr}"`;
    }

    const rawInlineStyle = getAttribute(element, "style");
    if (rawInlineStyle !== undefined) {
      const inlineCssProblem = findMalformedOrEscapedFigureCss(rawInlineStyle, "its figure inline style");
      if (inlineCssProblem !== undefined) return inlineCssProblem;
    }
    const inlineStyle = parseDeclarations(rawInlineStyle ?? "");
    const classes = readClassSet(element);
    const isTextElement = tag === "text" || tag === "tspan";
    const isPanelLabel = inherited.inPanelLabel || classes.has("panel-label");

    // Validate every added stylesheet rule that matches this element and then inline styles.
    const matchedDeclarations = new Map<string, string>();
    for (const rule of addedRules) {
      if (!rule.selectors.some((selector) => selectorMatchesWithAncestors(selector, element, ancestors))) continue;
      for (const [property, value] of rule.declarations) {
        const problem = checkStyleDeclaration(property, value, {
          isRootSvg: isRoot,
          isText: isTextElement || inherited.inText,
          isPanelLabel,
        });
        if (problem !== undefined) return problem;
        matchedDeclarations.set(property, value);
      }
    }
    for (const [property, value] of inlineStyle) {
      const problem = checkStyleDeclaration(property, value, {
        isRootSvg: isRoot,
        isText: isTextElement || inherited.inText,
        isPanelLabel,
      });
      if (problem !== undefined) return problem;
      matchedDeclarations.set(property, value);
    }

    if (isRoot) {
      const displayValue = (matchedDeclarations.get("display") ?? getAttribute(element, "display") ?? "").trim().toLowerCase();
      if (displayValue === "none") return "its figure <svg> is hidden with display: none";
      const visibilityValue = (matchedDeclarations.get("visibility") ?? getAttribute(element, "visibility") ?? "").trim().toLowerCase();
      if (visibilityValue === "hidden" || visibilityValue === "collapse") {
        return `its figure <svg> is hidden with visibility: ${visibilityValue}`;
      }
    }

    const fontFamilyAttr = getAttribute(element, "font-family");
    if (fontFamilyAttr !== undefined && !isAllowedFontFamily(fontFamilyAttr)) {
      return `its figure uses disallowed font family "${fontFamilyAttr}"`;
    }

    for (const colourAttr of ["fill", "stroke", "stop-color", "color"] as const) {
      const value = getAttribute(element, colourAttr);
      if (value === undefined) continue;
      const problem = checkColourValue(colourAttr, value, { isText: isTextElement || inherited.inText, isRootSvg: isRoot });
      if (problem !== undefined) return problem;
    }

    if (tag === "lineargradient" || tag === "radialgradient") {
      const gradientProblem = findGradientProblem(element, [...ancestors, element], addedRules);
      if (gradientProblem !== undefined) return gradientProblem;
    }

    // Carry multiplicative opacity and inherited fill-opacity down the DOM tree to text.
    const rawOpacity = matchedDeclarations.get("opacity") ?? getAttribute(element, "opacity");
    let effectiveOpacity = inherited.opacity;
    if (rawOpacity !== undefined) {
      const parsedOpacity = parseUnitOpacity(rawOpacity);
      if (parsedOpacity === undefined) return `its figure uses invalid opacity "${rawOpacity}"`;
      effectiveOpacity *= parsedOpacity;
    }
    const rawFillOpacity = matchedDeclarations.get("fill-opacity") ?? getAttribute(element, "fill-opacity");
    let effectiveFillOpacity = inherited.fillOpacity;
    if (rawFillOpacity !== undefined) {
      const parsedFillOpacity = parseUnitOpacity(rawFillOpacity);
      if (parsedFillOpacity === undefined) return `its figure uses invalid fill-opacity "${rawFillOpacity}"`;
      effectiveFillOpacity = parsedFillOpacity;
    }

    const rawTransform = matchedDeclarations.get("transform") ?? getAttribute(element, "transform");
    const hasScaleTransform = inherited.hasScaleTransform || (rawTransform !== undefined && SCALE_OR_MATRIX_TRANSFORM.test(rawTransform));

    if (tag === "use" && hasScaleTransform) {
      return "its figure scales a <use> element with a scale or matrix transform";
    }

    let defaultSize = inherited.fontSize;
    let defaultWeight = inherited.fontWeight;
    let defaultStyle = inherited.fontStyle;
    if (classes.has("panel-label")) {
      defaultSize = PANEL_LABEL_PX;
      defaultWeight = "700";
      defaultStyle = "normal";
    } else if (classes.has("tick-label")) {
      defaultSize = TICK_LABEL_PX;
    } else if (classes.has("axis-label")) {
      defaultSize = AXIS_LABEL_PX;
    }

    const rawFontSize = matchedDeclarations.get("font-size") ?? getAttribute(element, "font-size");
    let effectiveSize = defaultSize;
    if (rawFontSize !== undefined) {
      const parsedSize = parseFontSize(rawFontSize);
      if (parsedSize === undefined) return `its figure uses an unsupported font-size "${rawFontSize}"`;
      effectiveSize = parsedSize;
      if (!isPanelLabel && (parsedSize < MIN_TEXT_PX || parsedSize > MAX_TEXT_PX)) {
        return `its figure uses font-size ${parsedSize} px, outside the ${MIN_TEXT_PX} to ${MAX_TEXT_PX} px range`;
      }
    }

    const effectiveWeight = (matchedDeclarations.get("font-weight") ?? getAttribute(element, "font-weight") ?? defaultWeight).trim().toLowerCase();
    const effectiveStyle = (matchedDeclarations.get("font-style") ?? getAttribute(element, "font-style") ?? defaultStyle).trim().toLowerCase();

    let effectiveFillAlpha = inherited.fillAlpha;
    if (isTextElement) {
      if (hasScaleTransform) {
        return "its figure scales text with a scale or matrix transform";
      }
      const rawFill = matchedDeclarations.get("fill") ?? getAttribute(element, "fill");
      if (rawFill !== undefined) {
        effectiveFillAlpha = normalizeColour(rawFill.trim().toLowerCase())?.alpha ?? 1;
      }
      const totalOpacity = effectiveOpacity * effectiveFillOpacity * effectiveFillAlpha;
      if (totalOpacity < MIN_TEXT_OPACITY) {
        return `its figure uses low-contrast text (effective opacity ${totalOpacity.toFixed(2)})`;
      }
      if (isPanelLabel) {
        if (Math.abs(effectiveSize - PANEL_LABEL_PX) > 0.01) {
          return `its figure has a panel label at ${effectiveSize} px instead of ${PANEL_LABEL_PX} px`;
        }
        if (!isBoldWeight(effectiveWeight)) {
          return "its figure has a panel label that is not bold";
        }
        if (effectiveStyle !== "normal") {
          return `its figure has a panel label that is not upright (font-style: ${effectiveStyle})`;
        }
        if (tag === "text") {
          const label = readTextContent(element).trim();
          if (!PANEL_LABEL_TEXT.test(label)) {
            return `its figure has panel label "${label}", not a single lowercase letter (a, b, c)`;
          }
        }
      } else if (effectiveSize < MIN_TEXT_PX || effectiveSize > MAX_TEXT_PX) {
        return `its figure uses font-size ${effectiveSize} px, outside the ${MIN_TEXT_PX} to ${MAX_TEXT_PX} px range`;
      }
    }

    const nextInherited: InheritedTextStyle = {
      fontSize: effectiveSize,
      fontWeight: effectiveWeight,
      fontStyle: effectiveStyle,
      opacity: effectiveOpacity,
      fillOpacity: effectiveFillOpacity,
      fillAlpha: effectiveFillAlpha,
      hasScaleTransform,
      inPanelLabel: isPanelLabel,
      inText: isTextElement || inherited.inText,
    };
    const nextAncestors = [...ancestors, element];

    for (let index = element.childNodes.length - 1; index >= 0; index--) {
      const child = element.childNodes[index]!;
      if (!("tagName" in child) || child.tagName.toLowerCase() === "style") continue;
      stack.push({ element: child, ancestors: nextAncestors, inherited: nextInherited, isRoot: false });
    }
  }
  return undefined;
}

/** Rejects rainbow or multi-hue gradients: at most one Wong colour plus #ffffff may appear across a gradient's stops. */
function findGradientProblem(
  gradient: DefaultTreeAdapterTypes.Element,
  gradientAncestors: DefaultTreeAdapterTypes.Element[],
  addedRules: readonly ParsedCssRule[],
): string | undefined {
  const nonWhiteColours = new Set<string>();
  for (const { element: stop, ancestors: stopAncestors } of collectElementsWithAncestors(gradient, gradientAncestors.slice(0, -1))) {
    if (stop.tagName.toLowerCase() !== "stop") continue;
    const css = collectElementCssDeclarations(stop, stopAncestors, addedRules);
    const rawColour = css.get("stop-color") ?? getAttribute(stop, "stop-color");
    if (rawColour === undefined) continue;
    const lowered = rawColour.trim().toLowerCase();
    if (lowered === "none" || lowered === "transparent" || lowered === "currentcolor") continue;
    const normalized = normalizeColour(lowered);
    if (normalized === undefined || !ALLOWED_FIGURE_COLOURS.has(normalized.hex)) {
      return `its figure gradient uses colour "${rawColour}", which is not in the Wong (2011) palette`;
    }
    if (normalized.hex !== FIGURE_BACKGROUND) nonWhiteColours.add(normalized.hex);
  }
  if (nonWhiteColours.size > 1) {
    return `its figure uses a multi-colour gradient (${[...nonWhiteColours].join(", ")}); use at most one Wong colour plus ${FIGURE_BACKGROUND}`;
  }
  return undefined;
}

/**
 * Parses and checks a stylesheet. When `allFigureTargets` and `svgTargets` are provided (for a `<style>`
 * outside the lead `<svg>`), rules whose selectors match no figure target or ancestor are ignored, and rules
 * that match only an ancestor are kept for container checks without applying SVG typography/colour rules to
 * unrelated card chrome.
 */
function findMalformedOrEscapedFigureCss(css: string, label: string): string | undefined {
  if (css.includes("\\")) {
    return `${label} uses disallowed CSS escape sequences`;
  }
  const { unterminatedString, unclosedComment } = stripCssComments(css);
  if (unterminatedString) {
    return `${label} contains an unterminated CSS string`;
  }
  if (unclosedComment) {
    return `${label} contains an unclosed CSS comment`;
  }
  return undefined;
}

function parseAndCheckStylesheet(
  css: string,
  allFigureTargets: readonly ElementWithAncestors[] | undefined,
  svgTargets: readonly ElementWithAncestors[] | undefined,
): { problem: string | undefined; rules: ParsedCssRule[] } {
  const cssSyntaxProblem = findMalformedOrEscapedFigureCss(css, "its figure stylesheet");
  if (cssSyntaxProblem !== undefined) {
    return { problem: cssSyntaxProblem, rules: [] };
  }
  const { stripped } = stripCssComments(css);
  if (/@import\b|@font-face\b/i.test(stripped)) {
    return { problem: "its figure stylesheet loads external resources with @import or @font-face", rules: [] };
  }
  if (/@keyframes\b/i.test(stripped)) {
    return { problem: "its figure stylesheet uses disallowed @keyframes", rules: [] };
  }
  const rules: ParsedCssRule[] = [];
  const rulePattern = /([^{}@]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(rulePattern)) {
    const rawSelectorList = match[1]!.trim();
    const declarations = parseDeclarations(match[2]!);
    const rawSelectors = rawSelectorList.split(",").map((selector) => selector.trim()).filter(Boolean);
    const parsedSelectors: ParsedSelector[] = [];
    for (const raw of rawSelectors) {
      const parsed = parseSelector(raw);
      if (parsed === undefined) {
        return { problem: `its figure CSS uses unsupported selector "${raw}"`, rules: [] };
      }
      parsedSelectors.push(parsed);
    }

    let activeSelectors = parsedSelectors;
    let touchesSvg = true;
    if (allFigureTargets !== undefined && svgTargets !== undefined) {
      activeSelectors = parsedSelectors.filter((selector) =>
        allFigureTargets.some((target) => selectorMatchesWithAncestors(selector, target.element, target.ancestors)),
      );
      if (activeSelectors.length === 0) continue;
      touchesSvg = activeSelectors.some((selector) =>
        svgTargets.some((target) => selectorMatchesWithAncestors(selector, target.element, target.ancestors)),
      );
    }

    for (const [property, value] of declarations) {
      if (/!important\b/i.test(value)) {
        return { problem: `its figure CSS uses !important on ${property}`, rules: [] };
      }
      if (property === "animation" || property.startsWith("animation-")) {
        if (value.trim().toLowerCase() !== "none") {
          return { problem: `its figure CSS uses disallowed ${property}: ${value}`, rules: [] };
        }
      }
    }

    if (touchesSvg) {
      const loweredSelectors = activeSelectors.map((selector) => selector.raw.toLowerCase());
      const isPanelLabel = loweredSelectors.length > 0 && loweredSelectors.every((selector) => selector.includes(".panel-label"));
      const isText = loweredSelectors.some(
        (selector) =>
          /(?:^|[\s>+~])(?:text|tspan)(?:$|[.#:\s>+~\[])/.test(selector) ||
          /\.(?:panel-label|tick-label|axis-label)(?:$|[.#:\s>+~\[])/.test(selector),
      );
      const isRootSvg = loweredSelectors.some((selector) => /(?:^|[\s>+~])svg(?:$|[.#:\s>+~\[])/.test(selector));

      for (const [property, value] of declarations) {
        const problem = checkStyleDeclaration(property, value, { isRootSvg, isText, isPanelLabel });
        if (problem !== undefined) return { problem, rules: [] };
      }
    }
    rules.push({ selectors: activeSelectors, declarations });
  }
  return { problem: undefined, rules };
}

function checkStyleDeclaration(
  property: string,
  value: string,
  context: { isRootSvg: boolean; isText: boolean; isPanelLabel: boolean },
): string | undefined {
  const trimmed = value.trim();
  const lowered = trimmed.toLowerCase();
  if (/!important\b/i.test(trimmed)) {
    return `its figure CSS uses !important on ${property}`;
  }
  if (property === "font" || property === "all") {
    return `its figure uses disallowed "${property}" CSS shorthand`;
  }
  if (property === "animation" || property.startsWith("animation-")) {
    if (lowered !== "none") return `its figure uses disallowed ${property}: ${trimmed}`;
    return undefined;
  }
  if (property === "filter" || property === "box-shadow" || property === "text-shadow") {
    if (lowered !== "none") return `its figure uses disallowed ${property}: ${trimmed} (no drop shadows or filters)`;
    return undefined;
  }
  if (property === "font-family") {
    if (!isAllowedFontFamily(trimmed)) return `its figure uses disallowed font family "${trimmed}"`;
    return undefined;
  }
  if (property === "font-size") {
    const size = parseFontSize(trimmed);
    if (size === undefined) return `its figure uses an unsupported font-size "${trimmed}"`;
    if (context.isPanelLabel) {
      if (Math.abs(size - PANEL_LABEL_PX) > 0.01) return `its figure sets panel-label font-size to ${size} px instead of ${PANEL_LABEL_PX} px`;
    } else if (size < MIN_TEXT_PX || size > MAX_TEXT_PX) {
      return `its figure sets font-size to ${size} px, outside the ${MIN_TEXT_PX} to ${MAX_TEXT_PX} px range`;
    }
    return undefined;
  }
  if (property === "font-style" && context.isPanelLabel && lowered !== "normal") {
    return `its figure sets panel-label font-style to "${trimmed}" instead of upright`;
  }
  if (property === "font-weight" && context.isPanelLabel && !isBoldWeight(lowered)) {
    return `its figure sets panel-label font-weight to "${trimmed}" instead of bold`;
  }
  if (property === "fill" || property === "stroke" || property === "stop-color" || property === "color" || property === "background" || property === "background-color") {
    return checkColourValue(property, trimmed, context);
  }
  return undefined;
}

function checkColourValue(
  property: string,
  rawValue: string,
  context: { isRootSvg: boolean; isText: boolean },
): string | undefined {
  const lowered = rawValue.trim().toLowerCase();
  if (lowered === "none" || lowered === "transparent" || lowered === "currentcolor") {
    if (context.isText && property === "fill" && lowered !== "currentcolor") {
      return `its figure has invisible text (${property}: ${rawValue})`;
    }
    return undefined;
  }
  if (/^url\(\s*#[^)]+\)$/.test(lowered)) {
    if (context.isText && (property === "fill" || property === "color")) {
      return `its figure uses painted text (${property}: ${rawValue}) instead of black text`;
    }
    return undefined;
  }
  const normalized = normalizeColour(lowered);
  if (normalized === undefined) {
    return `its figure uses colour "${rawValue}", which is not in the Wong (2011) palette`;
  }
  if ((property === "background" || property === "background-color") && context.isRootSvg) {
    if (normalized.hex !== FIGURE_BACKGROUND || normalized.alpha < 1) {
      return `its figure uses background "${rawValue}" instead of a light (${FIGURE_BACKGROUND}) background`;
    }
    return undefined;
  }
  if (property === "color" || (context.isText && property === "fill")) {
    if (normalized.hex !== FIGURE_TEXT_COLOUR || normalized.alpha < MIN_TEXT_OPACITY) {
      return `its figure uses coloured or low-contrast text (${property}: ${rawValue}); text must be black (${FIGURE_TEXT_COLOUR})`;
    }
    return undefined;
  }
  if (context.isText && property === "stroke") {
    return `its figure strokes text with "${rawValue}"`;
  }
  if (!ALLOWED_FIGURE_COLOURS.has(normalized.hex)) {
    return `its figure uses colour "${rawValue}", which is not in the Wong (2011) palette`;
  }
  return undefined;
}

/** Normalizes hex, rgb()/rgba() and black/white to #rrggbb + alpha; returns undefined for other formats or names. */
function normalizeColour(value: string): { hex: string; alpha: number } | undefined {
  if (value === "black") return { hex: "#000000", alpha: 1 };
  if (value === "white") return { hex: "#ffffff", alpha: 1 };
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(value);
  if (shortHex !== null) {
    return { hex: `#${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`, alpha: 1 };
  }
  if (/^#[0-9a-f]{6}$/.test(value)) return { hex: value, alpha: 1 };
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(\d*\.?\d+))?\s*\)$/.exec(value);
  if (rgbMatch !== null) {
    const [r, g, b] = rgbMatch.slice(1, 4).map(Number);
    const alpha = rgbMatch[4] === undefined ? 1 : Number(rgbMatch[4]);
    if (r! <= 255 && g! <= 255 && b! <= 255 && alpha >= 0 && alpha <= 1) {
      const hex = `#${[r!, g!, b!].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
      return { hex, alpha };
    }
  }
  return undefined;
}

function findLightBackgroundProblem(
  svg: DefaultTreeAdapterTypes.Element,
  svgAncestors: DefaultTreeAdapterTypes.Element[],
  viewBox: ViewBox,
  addedRules: readonly ParsedCssRule[],
): string | undefined {
  const missing = `its figure needs a visible, un-transformed light (${FIGURE_BACKGROUND}) background <rect> covering its viewBox`;
  const rectAncestors = [...svgAncestors, svg];
  for (const child of svg.childNodes) {
    if (!("tagName" in child)) continue;
    const tag = child.tagName.toLowerCase();
    if (tag === "style" || tag === "defs" || tag === "title" || tag === "desc") continue;
    if (tag !== "rect") return missing;
    const css = collectElementCssDeclarations(child, rectAncestors, addedRules);
    const fill = (css.get("fill") ?? getAttribute(child, "fill") ?? "").trim().toLowerCase();
    const color = normalizeColour(fill);
    if (color === undefined || color.hex !== FIGURE_BACKGROUND || color.alpha < 1) return missing;

    for (const geomProp of ["width", "height", "x", "y"] as const) {
      if (css.has(geomProp)) return missing;
    }
    for (const opacityProp of ["opacity", "fill-opacity"] as const) {
      const rawOpacity = css.get(opacityProp) ?? getAttribute(child, opacityProp);
      if (rawOpacity !== undefined) {
        const opacity = parseUnitOpacity(rawOpacity);
        if (opacity === undefined || opacity < 1) return missing;
      }
    }
    const display = (css.get("display") ?? getAttribute(child, "display") ?? "").trim().toLowerCase();
    if (display === "none") return missing;
    const visibility = (css.get("visibility") ?? getAttribute(child, "visibility") ?? "").trim().toLowerCase();
    if (visibility === "hidden" || visibility === "collapse") return missing;
    const transform = (css.get("transform") ?? getAttribute(child, "transform") ?? "").trim().toLowerCase();
    if (transform !== "" && transform !== "none") return missing;

    const x = parseCoord(getAttribute(child, "x"), 0, viewBox.width);
    const y = parseCoord(getAttribute(child, "y"), 0, viewBox.height);
    const width = parseCoord(getAttribute(child, "width"), 0, viewBox.width);
    const height = parseCoord(getAttribute(child, "height"), 0, viewBox.height);
    if (x === undefined || y === undefined || width === undefined || height === undefined) return missing;
    const covers =
      x <= viewBox.x + DIMENSION_TOLERANCE &&
      y <= viewBox.y + DIMENSION_TOLERANCE &&
      x + width >= viewBox.x + viewBox.width - DIMENSION_TOLERANCE &&
      y + height >= viewBox.y + viewBox.height - DIMENSION_TOLERANCE;
    return covers ? undefined : missing;
  }
  return missing;
}

/** Collects CSS declarations applying to an element from matching added rules followed by its inline style. */
function collectElementCssDeclarations(
  element: DefaultTreeAdapterTypes.Element,
  ancestors: DefaultTreeAdapterTypes.Element[],
  addedRules: readonly ParsedCssRule[],
): Map<string, string> {
  const combined = new Map<string, string>();
  for (const rule of addedRules) {
    if (!rule.selectors.some((selector) => selectorMatchesWithAncestors(selector, element, ancestors))) continue;
    for (const [property, value] of rule.declarations) combined.set(property, value);
  }
  for (const [property, value] of parseDeclarations(getAttribute(element, "style") ?? "")) {
    combined.set(property, value);
  }
  return combined;
}

/**
 * Parses a CSS selector composed of tag / `*`, `.class`, `#id`, simple attribute conditions
 * (`[name]`, `[name="value"]`, `[name='value']`, `[name=value]`), and combinators (` `, `>`, `+`, `~`).
 * Returns undefined for unsupported selector syntax (pseudo-classes, substring attribute operators, etc.).
 */
function parseSelector(raw: string): ParsedSelector | undefined {
  const text = raw.trim();
  if (text === "") return undefined;
  const parts: CompoundSelector[] = [];
  const combinators: (" " | ">" | "+" | "~")[] = [];
  let i = 0;

  const isIdentStart = (ch: string) => /[a-zA-Z_-]/.test(ch);
  const isIdentChar = (ch: string) => /[a-zA-Z0-9_-]/.test(ch);
  const readIdent = (): string => {
    const start = i;
    while (i < text.length && isIdentChar(text[i]!)) i++;
    return text.slice(start, i);
  };

  while (i < text.length) {
    let tag: string | undefined;
    const classes: string[] = [];
    const ids: string[] = [];
    const attrs: { name: string; value: string | undefined }[] = [];

    if (text[i] === "*") {
      tag = "*";
      i++;
    } else if (/[a-zA-Z]/.test(text[i]!)) {
      tag = readIdent().toLowerCase();
    }

    while (i < text.length) {
      const ch = text[i]!;
      if (ch === ".") {
        i++;
        if (i >= text.length || !isIdentStart(text[i]!)) return undefined;
        classes.push(readIdent());
      } else if (ch === "#") {
        i++;
        if (i >= text.length || !isIdentStart(text[i]!)) return undefined;
        ids.push(readIdent());
      } else if (ch === "[") {
        i++;
        while (i < text.length && /\s/.test(text[i]!)) i++;
        const nameStart = i;
        while (i < text.length && /[a-zA-Z0-9_.:-]/.test(text[i]!)) i++;
        const name = text.slice(nameStart, i).toLowerCase();
        if (name === "") return undefined;
        while (i < text.length && /\s/.test(text[i]!)) i++;
        let value: string | undefined;
        if (text[i] === "]") {
          i++;
        } else if (text[i] === "=") {
          i++;
          while (i < text.length && /\s/.test(text[i]!)) i++;
          if (i >= text.length) return undefined;
          const quote = text[i];
          if (quote === '"' || quote === "'") {
            i++;
            let parsedValue = "";
            while (i < text.length && text[i] !== quote) {
              if (text[i] === "\\" && i + 1 < text.length) {
                parsedValue += text[++i]!;
              } else {
                parsedValue += text[i]!;
              }
              i++;
            }
            if (text[i] !== quote) return undefined;
            i++;
            value = parsedValue;
          } else {
            const valStart = i;
            while (i < text.length && !/[\s\]"'=<>`]/.test(text[i]!)) i++;
            value = text.slice(valStart, i);
            if (value === "") return undefined;
          }
          while (i < text.length && /\s/.test(text[i]!)) i++;
          if (text[i] !== "]") return undefined;
          i++;
        } else {
          return undefined;
        }
        attrs.push({ name, value });
      } else if (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~") {
        break;
      } else {
        return undefined;
      }
    }

    if (tag === undefined && classes.length === 0 && ids.length === 0 && attrs.length === 0) return undefined;
    parts.push({ tag, classes, ids, attrs });

    if (i >= text.length) break;
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    const next = text[i]!;
    if (next === ">" || next === "+" || next === "~") {
      combinators.push(next);
      i++;
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (i >= text.length) return undefined;
    } else {
      combinators.push(" ");
    }
  }

  return parts.length > 0 ? { raw: text, parts, combinators } : undefined;
}

function compoundMatchesElement(compound: CompoundSelector, element: DefaultTreeAdapterTypes.Element): boolean {
  if (compound.tag !== undefined && compound.tag !== "*" && element.tagName.toLowerCase() !== compound.tag) return false;
  if (compound.classes.length > 0) {
    const classes = readClassSet(element);
    for (const cls of compound.classes) {
      if (!classes.has(cls)) return false;
    }
  }
  if (compound.ids.length > 0) {
    const id = getAttribute(element, "id")?.trim();
    for (const expectedId of compound.ids) {
      if (id !== expectedId) return false;
    }
  }
  for (const attr of compound.attrs) {
    const actual = getAttribute(element, attr.name);
    if (actual === undefined) return false;
    if (attr.value !== undefined && actual !== attr.value) return false;
  }
  return true;
}

function selectorMatchesWithAncestors(
  selector: ParsedSelector,
  element: DefaultTreeAdapterTypes.Element,
  ancestors: readonly DefaultTreeAdapterTypes.Element[],
): boolean {
  const matchAt = (
    partIndex: number,
    current: DefaultTreeAdapterTypes.Element,
    currentAncestors: readonly DefaultTreeAdapterTypes.Element[],
  ): boolean => {
    if (!compoundMatchesElement(selector.parts[partIndex]!, current)) return false;
    if (partIndex === 0) return true;
    const combinator = selector.combinators[partIndex - 1]!;
    if (combinator === ">") {
      if (currentAncestors.length === 0) return false;
      return matchAt(partIndex - 1, currentAncestors.at(-1)!, currentAncestors.slice(0, -1));
    }
    if (combinator === " ") {
      for (let k = currentAncestors.length - 1; k >= 0; k--) {
        if (matchAt(partIndex - 1, currentAncestors[k]!, currentAncestors.slice(0, k))) return true;
      }
      return false;
    }
    const parent = currentAncestors.at(-1);
    if (parent === undefined) return false;
    const siblingElements = parent.childNodes.filter((node): node is DefaultTreeAdapterTypes.Element => "tagName" in node);
    const pos = siblingElements.indexOf(current);
    if (pos <= 0) return false;
    if (combinator === "+") return matchAt(partIndex - 1, siblingElements[pos - 1]!, currentAncestors);
    for (let s = pos - 1; s >= 0; s--) {
      if (matchAt(partIndex - 1, siblingElements[s]!, currentAncestors)) return true;
    }
    return false;
  };
  return matchAt(selector.parts.length - 1, element, ancestors);
}

function collectElementsWithAncestors(
  root: DefaultTreeAdapterTypes.Element,
  rootAncestors: readonly DefaultTreeAdapterTypes.Element[],
): ElementWithAncestors[] {
  const list: ElementWithAncestors[] = [];
  const stack: ElementWithAncestors[] = [{ element: root, ancestors: [...rootAncestors] }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    list.push(current);
    const childAncestors = [...current.ancestors, current.element];
    for (let index = current.element.childNodes.length - 1; index >= 0; index--) {
      const child = current.element.childNodes[index]!;
      if (!("tagName" in child)) continue;
      stack.push({ element: child, ancestors: childAncestors });
    }
  }
  return list;
}

function readClassSet(element: DefaultTreeAdapterTypes.Element): Set<string> {
  return new Set((getAttribute(element, "class") ?? "").split(/\s+/).filter(Boolean));
}

function parseUnitOpacity(raw: string): number | undefined {
  const value = Number(raw.trim());
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function parseCoord(raw: string | undefined, fallback: number, fullSize: number): number | undefined {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "100%") return fullSize;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

function readCardWidthMetaText(document: DefaultTreeAdapterTypes.Document): string | undefined {
  for (const meta of collectElements(document, "meta")) {
    if (getAttribute(meta, "name") !== "card-width") continue;
    return getAttribute(meta, "content") ?? "";
  }
  return undefined;
}

function readCardTitle(
  document: DefaultTreeAdapterTypes.Document,
  body: DefaultTreeAdapterTypes.Element | undefined,
): string | undefined {
  const candidates = [...(body === undefined ? [] : collectElements(body, "h1")), ...collectElements(document, "title")];
  for (const element of candidates) {
    const text = collapseWhiteSpace(readTextContent(element));
    if (text !== "") return text;
  }
  return undefined;
}

function readHeading(body: DefaultTreeAdapterTypes.Element): string | undefined {
  const [heading] = collectElements(body, "h1");
  return heading === undefined ? undefined : collapseWhiteSpace(readTextContent(heading));
}

function collapseWhiteSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function resolveCardWidth(widthText: string | undefined): CardWidth | undefined {
  if (widthText === undefined) return 1;
  const content = widthText.trim();
  return CARD_WIDTHS.find((width) => String(width) === content);
}

function parseViewBox(raw: string | undefined): ViewBox | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) return undefined;
  const [x, y, width, height] = parts as [number, number, number, number];
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

function isAllowedFontFamily(raw: string): boolean {
  const families = raw
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, "").trim().toLowerCase())
    .filter(Boolean);
  if (families.length === 0) return false;
  if (families[0] !== "arial" && families[0] !== "helvetica") return false;
  return families.every((family) => ALLOWED_FONT_FAMILIES.has(family));
}

function parseFontSize(raw: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(raw.trim());
  if (match === null) return undefined;
  const size = Number(match[1]);
  return Number.isFinite(size) ? size : undefined;
}

function isBoldWeight(weight: string): boolean {
  if (weight === "bold" || weight === "bolder") return true;
  const numeric = Number(weight);
  return Number.isFinite(numeric) && numeric >= 700;
}

function parseDeclarations(raw: string): Map<string, string> {
  const { stripped } = stripCssComments(raw);
  const declarations = new Map<string, string>();
  for (const part of stripped.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const property = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (property !== "" && value !== "") declarations.set(property, value);
  }
  return declarations;
}

function getAttribute(element: DefaultTreeAdapterTypes.Element, nameLower: string): string | undefined {
  return element.attrs.find((attribute) => attribute.name.toLowerCase() === nameLower)?.value;
}

function getTemplateContent(element: DefaultTreeAdapterTypes.Element): DefaultTreeAdapterTypes.DocumentFragment | undefined {
  if (element.tagName.toLowerCase() !== "template" || !("content" in element)) return undefined;
  return (element as DefaultTreeAdapterTypes.Template).content;
}

function exceedsMaxDomDepth(root: DefaultTreeAdapterTypes.ParentNode, maxDepth: number): boolean {
  const stack: { node: DefaultTreeAdapterTypes.ParentNode; depth: number }[] = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) return true;
    for (let index = node.childNodes.length - 1; index >= 0; index--) {
      const child = node.childNodes[index]!;
      if ("childNodes" in child) {
        stack.push({ node: child, depth: depth + 1 });
      }
      if ("tagName" in child) {
        const templateContent = getTemplateContent(child);
        if (templateContent !== undefined) {
          stack.push({ node: templateContent, depth: depth + 1 });
        }
      }
    }
  }
  return false;
}

function collectElements(root: DefaultTreeAdapterTypes.ParentNode, tagName: string): DefaultTreeAdapterTypes.Element[] {
  const found: DefaultTreeAdapterTypes.Element[] = [];
  const stack: DefaultTreeAdapterTypes.ParentNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (let index = current.childNodes.length - 1; index >= 0; index--) {
      const child = current.childNodes[index]!;
      if (!("tagName" in child)) continue;
      stack.push(child);
    }
    if ("tagName" in current && current !== root && current.tagName.toLowerCase() === tagName) {
      found.push(current);
    }
  }
  return found;
}

function readTextContent(root: DefaultTreeAdapterTypes.ParentNode): string {
  let text = "";
  const stack: DefaultTreeAdapterTypes.Node[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) {
    stack.push(root.childNodes[index]!);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      text += (node as DefaultTreeAdapterTypes.TextNode).value;
    } else if ("childNodes" in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) {
        stack.push(node.childNodes[index]!);
      }
    }
  }
  return text;
}

function hasVisibleText(root: DefaultTreeAdapterTypes.ParentNode): boolean {
  const stack: DefaultTreeAdapterTypes.Node[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) {
    stack.push(root.childNodes[index]!);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      if ((node as DefaultTreeAdapterTypes.TextNode).value.trim() !== "") return true;
      continue;
    }
    if (!("tagName" in node) || UNSHOWN_ELEMENTS.has(node.tagName.toLowerCase())) continue;
    for (let index = node.childNodes.length - 1; index >= 0; index--) {
      stack.push(node.childNodes[index]!);
    }
  }
  return false;
}

/**
 * Checks that a non-user card contains no inline event handlers and no <script> elements inside <svg> or
 * <template> document fragments (including declarative shadow roots).
 */
function findAgentCardSafetyProblem(root: DefaultTreeAdapterTypes.ParentNode): string | undefined {
  const stack: { node: DefaultTreeAdapterTypes.Node; insideSvg: boolean; insideTemplate: boolean }[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) {
    stack.push({ node: root.childNodes[index]!, insideSvg: false, insideTemplate: false });
  }
  while (stack.length > 0) {
    const { node, insideSvg, insideTemplate } = stack.pop()!;
    if (!("tagName" in node)) continue;
    const tag = node.tagName.toLowerCase();
    if (insideSvg && tag === "script") {
      return "it contains a disallowed <script> inside <svg>";
    }
    if (insideTemplate && tag === "script") {
      return "it contains a disallowed <script> inside <template>";
    }
    for (const attr of node.attrs) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        return `it contains a disallowed inline event handler "${attr.name}"`;
      }
      if (name === "ping") {
        return `it contains a disallowed attribute "${attr.name}"`;
      }
    }
    const nextInsideSvg = insideSvg || tag === "svg";
    for (let index = node.childNodes.length - 1; index >= 0; index--) {
      stack.push({ node: node.childNodes[index]!, insideSvg: nextInsideSvg, insideTemplate });
    }
    const templateContent = getTemplateContent(node);
    if (templateContent !== undefined) {
      for (let index = templateContent.childNodes.length - 1; index >= 0; index--) {
        stack.push({ node: templateContent.childNodes[index]!, insideSvg: nextInsideSvg, insideTemplate: true });
      }
    }
  }
  return undefined;
}

function prefixUserCardProblem(problem: string | undefined): string | undefined {
  return problem === undefined ? undefined : `it is a user card ${problem}`;
}

/**
 * Checks that a user or text card contains no scripts, event handlers, embedded active elements, or external URLs,
 * including inside <template> document fragments and declarative shadow roots. A problem completes "it is a user card ".
 */
function findStrictSafetyProblem(root: DefaultTreeAdapterTypes.ParentNode): string | undefined {
  const stack: DefaultTreeAdapterTypes.Node[] = [];
  for (let index = root.childNodes.length - 1; index >= 0; index--) {
    stack.push(root.childNodes[index]!);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!("tagName" in node)) continue;
    const tag = node.tagName.toLowerCase();
    if (STRICT_FORBIDDEN_TAGS.has(tag)) {
      return `with disallowed <${tag}>`;
    }
    if (tag === "meta" && getAttribute(node, "http-equiv")?.trim().toLowerCase() === "refresh") {
      return `with disallowed meta refresh`;
    }
    if (tag === "style") {
      const cssProblem = findUnsafeCss(readTextContent(node));
      if (cssProblem !== undefined) return cssProblem;
    }
    for (const attr of node.attrs) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on")) {
        return `with disallowed event handler "${attr.name}"`;
      }
      if (STRICT_FORBIDDEN_ATTRS.has(name)) {
        return `with disallowed attribute "${attr.name}"`;
      }
      if (name === "style") {
        const cssProblem = findUnsafeCss(value);
        if (cssProblem !== undefined) return cssProblem;
      } else if (IMAGE_SET_PATTERN.test(value)) {
        return `with disallowed image-set() in ${attr.name}`;
      }
      if (STRICT_URL_ATTRS.has(name)) {
        if (tag === "img" && name === "src") {
          if (!IMAGE_DATA_ADDRESS.test(value)) {
            return `whose <img> src is not an embedded image data URI`;
          }
        } else if (!SAFE_FRAGMENT_REF.test(value)) {
          return `with disallowed URL in ${attr.name}`;
        }
      }
      if (STRICT_CSS_URL_ATTRS.has(name)) {
        if (value.includes("\\")) {
          return `with disallowed CSS escape sequence in ${attr.name}`;
        }
        if (/\burl\s*\(/i.test(value)) {
          const urlProblem = findUnsafeCssUrls(value);
          if (urlProblem !== undefined) return urlProblem;
        }
      }
    }
    for (let index = node.childNodes.length - 1; index >= 0; index--) {
      stack.push(node.childNodes[index]!);
    }
    const templateContent = getTemplateContent(node);
    if (templateContent !== undefined) {
      for (let index = templateContent.childNodes.length - 1; index >= 0; index--) {
        stack.push(templateContent.childNodes[index]!);
      }
    }
  }
  return undefined;
}

function findUnsafeCss(css: string): string | undefined {
  if (css.includes("\\")) {
    return `with disallowed CSS escape sequences`;
  }
  const { stripped, unterminatedString, unclosedComment } = stripCssComments(css);
  if (unterminatedString) {
    return `with an unterminated CSS string`;
  }
  if (unclosedComment) {
    return `with an unclosed CSS comment`;
  }
  if (/@import\b/i.test(stripped)) {
    return `with disallowed CSS @import`;
  }
  if (IMAGE_SET_PATTERN.test(stripped)) {
    return `with disallowed CSS image-set()`;
  }
  if (/\bexpression\s*\(/i.test(stripped) || /\bbehavior\s*:/i.test(stripped)) {
    return `with disallowed CSS expressions`;
  }
  return findUnsafeCssUrls(stripped);
}

function findUnsafeCssUrls(text: string): string | undefined {
  const urlCall = /\burl\s*\(/gi;
  for (const match of text.matchAll(urlCall)) {
    const rest = text.slice(match.index + match[0].length);
    const closed = /^\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/.exec(rest);
    const target = (closed?.[1] ?? closed?.[2] ?? closed?.[3])?.trim();
    if (target === undefined || !SAFE_FRAGMENT_REF.test(target)) {
      return `with an external or disallowed CSS url()`;
    }
  }
  return undefined;
}
