// The one line of origin that the enlarged card shows, taken from the card record.

import { nameFigure, readCardRecordFields, type CardRecordFields } from "../shared/card-record.ts";

/**
 * Returns where the card came from, by its card kind: the figure, source and page of an extracted card,
 * the data files of a computed card and the figure it recreates, the number of cards an insight, direction or
 * question card rests on, and the link or reason of a suggestion card. A card record that lacks these says who made the card instead.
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
    case "extracted": {
      const figure = nameFigure(fields);
      return figure === "" ? [] : [figure];
    }
    case "computed": {
      if (fields.inputFiles === undefined) return [];
      const computedFrom = `Computed from ${fields.inputFiles.join(", ")}`;
      return [fields.originalFigure === undefined ? computedFrom : `${computedFrom}, recreating ${nameFigure(fields.originalFigure)}`];
    }
    case "insight":
    case "direction":
    case "question": {
      const cardCount = new Set(fields.restsOn).size;
      if (cardCount > 0) return [`Rests on ${cardCount} ${cardCount === 1 ? "card" : "cards"}`];
      return fields.sources === undefined || fields.sources.length === 0 ? [] : [`About ${fields.sources.join(", ")}`];
    }
    case "suggestion": {
      const suggested = fields.link ?? fields.reason;
      return suggested === undefined ? [] : [`Suggested: ${suggested}`];
    }
    case "user": {
      const added = fields.date === undefined ? "Added by you" : `Added by you on ${fields.date}`;
      return fields.imageName === undefined ? [added] : [added, fields.imageName];
    }
    case undefined:
      return [];
  }
}
