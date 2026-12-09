// The card checker: decides whether a finished card may be shown. A finished card is shown only when its
// card record is a card record of its card kind, it leads with a picture, and, for an extracted card, its
// card record points at a page that exists in a PDF source, and, for a computed card, it leads with a
// drawing and its card record names data files among the sources and, for a recreated figure, an original
// figure on a page of a PDF source.

import path from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import {
  CARD_KINDS,
  COMMON_FIELD_CHECKS,
  isCardKind,
  isPdfFileName,
  KIND_FIELD_CHECKS,
  type OriginalFigure,
} from "../shared/card-record.ts";
import { countPdfPages } from "./pdf-tools.ts";

/** What a card's body shows first: an image inside the card file, a drawing (<svg> or <canvas>), or something else or nothing. */
export type LeadPicture = "image" | "drawing" | undefined;

/** What the card checker needs to know about the board around a card, read once per board read. */
export interface CardContext {
  sourcesFolder: string;
  /** The files in the sources folder by their name in Unicode form NFC; links and folders are left out. */
  sourceNames: Map<string, string>;
  /** The ids of the card files in the cards folder. */
  cardIds: string[];
}

/** Elements whose content is not shown as the card's content. */
const UNSHOWN_ELEMENTS = new Set(["script", "style", "template", "noscript"]);
/** A card loads nothing, so an image shows only when its address holds an image. */
const IMAGE_DATA_ADDRESS = /^data:image\/[^,]+,./i;

/** Reads what the card file shows first; this parses the card file, which is costly for a large one. */
export function readLeadPicture(html: string): LeadPicture {
  const document = parse(html);
  const htmlElement = document.childNodes.find((node) => node.nodeName === "html") as DefaultTreeAdapterTypes.Element;
  // A frameset document has no body, and shows nothing of its own.
  const body = htmlElement.childNodes.find((node) => node.nodeName === "body") as DefaultTreeAdapterTypes.Element | undefined;
  const lead = body === undefined ? undefined : findLeadContent(body);
  return lead === "image" || lead === "drawing" ? lead : undefined;
}

/**
 * Returns why a finished card is not shown, or undefined when it is shown. A finished card has a card
 * file that ends with </html> and a card record that is a JSON object.
 */
export async function findCardProblem(context: CardContext, leadPicture: LeadPicture, record: Record<string, unknown>): Promise<string | undefined> {
  const recordProblem = findCardRecordProblem(record);
  if (recordProblem !== undefined) return `its card record ${recordProblem}`;
  if (leadPicture === undefined) return "it does not lead with a picture: an <img> with an image data: address, an <svg> or a <canvas>, before any text";
  if (record.kind === "extracted") {
    if (leadPicture !== "image") return "it is an extracted card that does not lead with an image, the crop";
    const pageProblem = await findPageProblem(context, record.source as string, record.page as number);
    if (pageProblem !== undefined) return `its card record ${pageProblem}`;
  }
  if (record.kind === "computed") {
    if (leadPicture !== "drawing") return "it is a computed card that does not lead with a drawing, an <svg> or a <canvas>";
    const computedProblem = await findComputedCardProblem(context, record);
    if (computedProblem !== undefined) return `its card record ${computedProblem}`;
  }
  if (record.kind === "insight") {
    const missing = (record.restsOn as string[]).filter((cardId) => !context.cardIds.includes(cardId));
    if (missing.length > 0) return `its card record rests on cards that are not on the board: ${missing.join(", ")}`;
  }
  return undefined;
}

function findCardRecordProblem(record: Record<string, unknown>): string | undefined {
  const kind = record.kind;
  if (!isCardKind(kind)) return `has the kind ${JSON.stringify(kind)}, not one of: ${CARD_KINDS.join(", ")}`;
  const fields = { ...COMMON_FIELD_CHECKS, ...KIND_FIELD_CHECKS[kind] };
  for (const [field, check] of Object.entries(fields)) {
    if (!check.hasType(record[field])) return `needs ${field} as a ${check.type}`;
  }
  return undefined;
}

/** A computed card is computed from data files, so a PDF, which holds a paper, is no input file. */
async function findComputedCardProblem(context: CardContext, record: Record<string, unknown>): Promise<string | undefined> {
  for (const inputFile of record.inputFiles as string[]) {
    if (!context.sourceNames.has(inputFile.normalize("NFC"))) return `names the input file "${inputFile}", which is not a file in the sources folder`;
    if (isPdfFileName(inputFile)) return `names the input file "${inputFile}", which is a PDF, not a data file`;
  }
  const originalFigure = record.originalFigure as OriginalFigure | undefined;
  if (originalFigure === undefined) return undefined;
  const pageProblem = await findPageProblem(context, originalFigure.source, originalFigure.page);
  return pageProblem === undefined ? undefined : `has an original figure that ${pageProblem}`;
}

async function findPageProblem(context: CardContext, source: string, page: number): Promise<string | undefined> {
  const sourceName = context.sourceNames.get(source.normalize("NFC"));
  if (sourceName === undefined) return `names the source "${source}", which is not a file in the sources folder`;
  const pageCount = await countPdfPages(path.join(context.sourcesFolder, sourceName));
  if (pageCount === undefined) return `names the source "${source}", which is not a PDF that can be read`;
  if (page > pageCount) return `points at page ${page} of "${source}", which has ${pageCount} pages`;
  return undefined;
}

/** What the node shows first: "image", "drawing" or "other"; undefined when it shows nothing. */
function findLeadContent(node: DefaultTreeAdapterTypes.ParentNode): "image" | "drawing" | "other" | undefined {
  for (const child of node.childNodes) {
    if (child.nodeName === "#text") {
      if ((child as DefaultTreeAdapterTypes.TextNode).value.trim() !== "") return "other";
      continue;
    }
    if (!("tagName" in child) || UNSHOWN_ELEMENTS.has(child.tagName)) continue;
    if (child.tagName === "svg" || child.tagName === "canvas") return "drawing";
    if (child.tagName === "img") {
      const isImage = child.attrs.some((attribute) => attribute.name === "src" && IMAGE_DATA_ADDRESS.test(attribute.value.trim()));
      return isImage ? "image" : "other";
    }
    const lead = findLeadContent(child);
    if (lead !== undefined) return lead;
  }
  return undefined;
}
