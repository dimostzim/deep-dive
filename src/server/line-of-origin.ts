// The one line of origin that the enlarged card shows, taken from the card record.

import { readCardRecordFields, type CardRecordFields } from "../shared/card-record.ts";

/**
 * Returns where the card came from, by its card kind: the figure, source and page of an extracted card,
 * the data files of a computed card, the number of cards an insight card rests on, and the link or
 * reason of a suggestion card. A card record that lacks these says who made the card instead.
 */
export function writeLineOfOrigin(record: Record<string, unknown>): string {
  const fields = readCardRecordFields(record);
  const parts = findOriginParts(fields);
  if (parts.length > 0) return parts.join(", ");
  const { agentProgram, model, date } = fields;
  const maker = [agentProgram && `by ${agentProgram}`, model && `with ${model}`, date && `on ${date}`].filter((part) => part !== undefined);
  return maker.length > 0 ? `Made ${maker.join(" ")}` : "The card record names no origin";
}

function findOriginParts(fields: CardRecordFields): string[] {
  switch (fields.kind) {
    case "extracted":
      return [fields.figure, fields.source, fields.page === undefined ? undefined : `page ${fields.page}`].filter((part) => part !== undefined);
    case "computed":
      return fields.inputFiles === undefined || fields.inputFiles.length === 0 ? [] : [`Computed from ${fields.inputFiles.join(", ")}`];
    case "insight": {
      const cardCount = new Set(fields.restsOn).size;
      return cardCount === 0 ? [] : [`Rests on ${cardCount} ${cardCount === 1 ? "card" : "cards"}`];
    }
    case "suggestion": {
      const suggested = fields.link ?? fields.reason;
      return suggested === undefined ? [] : [`Suggested: ${suggested}`];
    }
    case undefined:
      return [];
  }
}
