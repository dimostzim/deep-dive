// A computed card made from the source growth.csv: a card that rests on no other card, for the tests whose boards hold that source.

import type { FakeCard } from "../src/agent-programs/fake-agent-program.ts";
import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../src/server/figure-style.ts";
import type { CardWidth } from "../src/shared/api.ts";

export function makeGrowthCard(id: string, title: string, width: CardWidth = 2, code = "print(open('sources/growth.csv').read())"): FakeCard {
  const svg = buildStyledSvg(
    width,
    200,
    title,
    `<path class="axis" d="M 48 16 V 156 H 284"/>
<line class="tick" x1="44" y1="156" x2="48" y2="156"/><text class="tick-label" x="40" y="160" text-anchor="end">0</text>
<text class="axis-label" x="166" y="186" text-anchor="middle">Strain</text>
<rect x="116" y="52" width="100" height="104" fill="${WONG_PALETTE.blue}" data-tip="A: 0.5"/>`,
  );
  return {
    id,
    html: `<!doctype html><html><head><meta name="card-width" content="${width}"><style>${CARD_STYLE}</style></head><body><div class="figure">${svg}</div><h1>${title}</h1><p>Summary for ${title}.</p></body></html>`,
    record: {
      kind: "computed",
      agentProgram: "fake agent program",
      model: "fake-model",
      date: "2026-12-10",
      followUpQuestion: "What next?",
      code,
      inputFiles: ["growth.csv"],
      packageVersions: { python: "3.12.7" },
    },
  };
}
