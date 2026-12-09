// The card checker: decides whether a finished card may be shown. A finished card is shown only when its
// card record is a card record of its card kind, it leads with a picture, and, for an extracted card, its
// card record points at a page that exists in a PDF source.

import path from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { CardRecord } from "./board-store.ts";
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

type FieldType = "text" | "page number" | "list of texts" | "non-empty list of texts" | "map of texts";

const COMMON_FIELDS: Record<string, FieldType> = { agentProgram: "text", model: "text", date: "text", followUpQuestion: "text" };
const KIND_FIELDS: Record<CardRecord["kind"], Record<string, FieldType>> = {
  extracted: { source: "text", page: "page number", figure: "text" },
  computed: { code: "text", inputFiles: "list of texts", packageVersions: "map of texts" },
  insight: { restsOn: "non-empty list of texts", reasoning: "text" },
  suggestion: { reason: "text", link: "text" },
};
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
  if (record.kind === "insight") {
    const missing = (record.restsOn as string[]).filter((cardId) => !context.cardIds.includes(cardId));
    if (missing.length > 0) return `its card record rests on cards that are not on the board: ${missing.join(", ")}`;
  }
  return undefined;
}

function findCardRecordProblem(record: Record<string, unknown>): string | undefined {
  const kind = record.kind;
  if (typeof kind !== "string" || !Object.hasOwn(KIND_FIELDS, kind)) {
    return `has the kind ${JSON.stringify(kind)}, not one of: ${Object.keys(KIND_FIELDS).join(", ")}`;
  }
  const fields = { ...COMMON_FIELDS, ...KIND_FIELDS[kind as CardRecord["kind"]] };
  for (const [field, type] of Object.entries(fields)) {
    if (!isOfFieldType(record[field], type)) return `needs ${field} as a ${type}`;
  }
  return undefined;
}

function isOfFieldType(value: unknown, type: FieldType): boolean {
  switch (type) {
    case "text":
      return isText(value);
    case "page number":
      return Number.isInteger(value) && (value as number) >= 1;
    case "list of texts":
      return Array.isArray(value) && value.every(isText);
    case "non-empty list of texts":
      return Array.isArray(value) && value.length > 0 && value.every(isText);
    case "map of texts":
      return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(isText);
  }
}

function isText(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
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
