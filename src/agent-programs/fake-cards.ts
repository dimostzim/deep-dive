// The fixed cards the fake agent program writes in the app: one of each card kind.

import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../server/figure-style.ts";
import { FAKE_AGENT_PROGRAM_NAME, FAKE_MODEL, type FakeCard } from "./fake-agent-program.ts";

const RECORD_BASE = { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, date: "2026-12-08" };

function cardHtml(width: number, title: string, figure: string, text: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="${width}">
<title>${title}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<div class="figure">${figure}</div>
<h1>${title}</h1>
<p>${text}</p>
</body>
</html>
`;
}


// An extracted card leads with an image, as a crop does; this one is an SVG image, so that it needs no PNG here.
const GROWTH_FIGURE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 150" font-family="Arial, Helvetica, sans-serif">
<g stroke="#000" stroke-width="1" fill="none"><path d="M30 10 V120 H230"/></g>
<g font-size="7" fill="#000"><text x="130" y="140" text-anchor="middle">Time (h)</text>
<text transform="translate(10 65) rotate(-90)" text-anchor="middle">OD600 (a.u.)</text>
<text x="2" y="10" font-size="8" font-weight="bold">b</text></g>
<g fill="none" stroke-width="1.6">
<path stroke="#0072b2" d="M30 115 C70 112 90 60 130 35 S200 22 228 20"/>
<path stroke="#e69f00" d="M30 116 C80 114 110 80 150 55 S205 42 228 40"/>
<path stroke="#009e73" d="M30 117 C90 116 130 100 170 80 S210 70 228 68"/></g></svg>`;

const DOUBLING_FIGURE = buildStyledSvg(
  183,
  55,
  "Doubling time per strain",
  `<path class="axis" d="M 44 12 V 124 H 504"/>
<line class="tick" x1="41" y1="124" x2="44" y2="124"/><text class="tick-label" x="39" y="126" text-anchor="end">0</text>
<line class="tick" x1="41" y1="88" x2="44" y2="88"/><text class="tick-label" x="39" y="90" text-anchor="end">20</text>
<line class="tick" x1="41" y1="52" x2="44" y2="52"/><text class="tick-label" x="39" y="54" text-anchor="end">40</text>
<line class="tick" x1="41" y1="16" x2="44" y2="16"/><text class="tick-label" x="39" y="18" text-anchor="end">60</text>
<line class="tick" x1="124" y1="124" x2="124" y2="127"/><text class="tick-label" x="124" y="134" text-anchor="middle">Strain A</text>
<line class="tick" x1="274" y1="124" x2="274" y2="127"/><text class="tick-label" x="274" y="134" text-anchor="middle">Strain B</text>
<line class="tick" x1="424" y1="124" x2="424" y2="127"/><text class="tick-label" x="424" y="134" text-anchor="middle">Strain C</text>
<text class="axis-label" x="274" y="148" text-anchor="middle">Strain</text>
<text class="axis-label" transform="translate(14 68) rotate(-90)" text-anchor="middle">Doubling time (min)</text>
<rect x="89" y="48.4" width="70" height="75.6" fill="${WONG_PALETTE.blue}" data-tip="Strain A: 42 min"/>
<rect x="239" y="32.2" width="70" height="91.8" fill="${WONG_PALETTE.orange}" data-tip="Strain B: 51 min"/>
<rect x="389" y="16" width="70" height="108" fill="${WONG_PALETTE.bluish_green}" data-tip="Strain C: 60 min"/>
<text x="124" y="45" text-anchor="middle" font-size="6">42 min</text>
<text x="274" y="29" text-anchor="middle" font-size="6">51 min</text>
<text x="424" y="13" text-anchor="middle" font-size="6">60 min</text>`,
);

const INSIGHT_FIGURE = `<svg viewBox="0 0 240 90" role="img" aria-label="Two cards this insight rests on">
<rect x="10" y="10" width="100" height="70" fill="none" stroke="#000"/>
<path d="M18 70 C40 68 50 35 70 25 S95 18 104 17" stroke="#0072b2" stroke-width="1.6" fill="none"/>
<rect x="130" y="10" width="100" height="70" fill="none" stroke="#000"/>
<rect x="145" y="45" width="18" height="35" fill="#0072b2"/><rect x="171" y="35" width="18" height="45" fill="#e69f00"/>
<rect x="197" y="25" width="18" height="55" fill="#009e73"/></svg>`;

const SUGGESTION_FIGURE = `<svg viewBox="0 0 240 110" role="img" aria-label="First page of the suggested paper">
<rect x="80" y="6" width="80" height="98" fill="#fff" stroke="#000"/>
<g fill="#000"><rect x="88" y="14" width="64" height="5"/><rect x="88" y="24" width="40" height="3"/></g>
<g fill="#9aa0a6"><rect x="88" y="34" width="64" height="2"/><rect x="88" y="39" width="64" height="2"/>
<rect x="88" y="44" width="52" height="2"/></g>
<path d="M90 92 C105 90 112 62 125 55 S145 50 150 50" stroke="#56b4e9" stroke-width="1.6" fill="none"/></svg>`;

const ANALYSIS_SUGGESTION_FIGURE = `<svg viewBox="0 0 240 110" role="img" aria-label="Bootstrap resampling of growth curves">
<g stroke="#000" stroke-width="1" fill="none"><path d="M30 12 V88 H222"/></g>
<g fill="none" stroke-width="1.4">
<path stroke="#0072b2" d="M62 72 H102"/><circle cx="82" cy="72" r="3" fill="#0072b2"/>
<path stroke="#e69f00" d="M95 52 H145"/><circle cx="120" cy="52" r="3" fill="#e69f00"/>
<path stroke="#009e73" d="M142 32 H208"/><circle cx="175" cy="32" r="3" fill="#009e73"/></g>
<g font-size="7" fill="#000"><text x="126" y="104" text-anchor="middle">Lag phase 95% interval (h)</text>
<text x="24" y="74" text-anchor="end">A</text><text x="24" y="54" text-anchor="end">B</text><text x="24" y="34" text-anchor="end">C</text></g></svg>`;

const BOOTSTRAP_RESULT_FIGURE = buildStyledSvg(
  89,
  50,
  "Bootstrap 95% confidence intervals for lag phase",
  `<path class="axis" d="M 42 12 V 110 H 238"/>
<line class="tick" x1="42" y1="110" x2="42" y2="113"/><text class="tick-label" x="42" y="120" text-anchor="middle">0</text>
<line class="tick" x1="132" y1="110" x2="132" y2="113"/><text class="tick-label" x="132" y="120" text-anchor="middle">2</text>
<line class="tick" x1="222" y1="110" x2="222" y2="113"/><text class="tick-label" x="222" y="120" text-anchor="middle">4</text>
<line class="tick" x1="39" y1="88" x2="42" y2="88"/><text class="tick-label" x="37" y="90" text-anchor="end">Strain A</text>
<line class="tick" x1="39" y1="60" x2="42" y2="60"/><text class="tick-label" x="37" y="62" text-anchor="end">Strain B</text>
<line class="tick" x1="39" y1="32" x2="42" y2="32"/><text class="tick-label" x="37" y="34" text-anchor="end">Strain C</text>
<text class="axis-label" x="140" y="134" text-anchor="middle">Lag phase (h)</text>
<g stroke-width="1.5">
<g data-tip="Strain A: 1.5 h (95% CI 1.3–1.7 h)"><line x1="100.5" y1="88" x2="118.5" y2="88" stroke="${WONG_PALETTE.blue}"/><circle cx="109.5" cy="88" r="2.8" fill="${WONG_PALETTE.blue}"/></g>
<g data-tip="Strain B: 2.0 h (95% CI 1.8–2.3 h)"><line x1="123" y1="60" x2="145.5" y2="60" stroke="${WONG_PALETTE.orange}"/><circle cx="132" cy="60" r="2.8" fill="${WONG_PALETTE.orange}"/></g>
<g data-tip="Strain C: 3.5 h (95% CI 3.1–3.9 h)"><line x1="181.5" y1="32" x2="217.5" y2="32" stroke="${WONG_PALETTE.bluish_green}"/><circle cx="199.5" cy="32" r="2.8" fill="${WONG_PALETTE.bluish_green}"/></g></g>`,
);

export const FIXED_CARDS: FakeCard[] = [
  {
    id: "growth-curves",
    html: cardHtml(
      1,
      "Figure 2b: growth curves",
      `<img src="data:image/svg+xml;base64,${Buffer.from(GROWTH_FIGURE).toString("base64")}" alt="Growth curves of three strains">`,
      "Optical density of three strains over 48 hours.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "extracted",
      source: "paper.pdf",
      page: 1,
      figure: "Figure 2b",
      caption: "Figure 2. Growth of three strains at 30 °C. b, Optical density of strains A, B and C over 48 hours; lines show the mean of three cultures.",
      followUpQuestion: "Why does strain C grow more slowly?",
    },
  },
  {
    id: "doubling-times",
    html: cardHtml(
      2,
      "Doubling time per strain",
      DOUBLING_FIGURE,
      "Computed from the growth table.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "computed",
      code: "doubling_time = log(2) / growth_rate",
      inputFiles: ["growth.csv"],
      packageVersions: { python: "3.12.0" },
      followUpQuestion: "Do the doubling times depend on temperature?",
    },
  },
  {
    id: "doubling-matches-figure",
    html: cardHtml(
      1,
      "The computed doubling times agree with Figure 2b",
      INSIGHT_FIGURE,
      "The strain that grows slowest in Figure 2b also has the longest doubling time in the table.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "insight",
      restsOn: ["growth-curves", "doubling-times"],
      reasoning: "Both cards rank the three strains in the same order.",
      followUpQuestion: "Is the ranking the same at other temperatures?",
    },
  },
  {
    id: "lag-phase-paper",
    html: cardHtml(
      1,
      "Suggested paper: lag phase in bacterial growth",
      SUGGESTION_FIGURE,
      "Explains the long lag of strain C.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "suggestion",
      reason: "Explains the long lag of strain C.",
      link: "https://example.org/lag-phase",
      followUpQuestion: "Which other papers measure lag phase?",
    },
  },
  {
    id: "bootstrap-growth-fit",
    html: cardHtml(
      1,
      "Suggested analysis: bootstrap lag-phase intervals",
      ANALYSIS_SUGGESTION_FIGURE,
      "Estimate 95% confidence intervals for each strain's lag phase with 10,000 bootstrap fits on growth.csv.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "suggestion",
      reason: "Estimates 95% confidence intervals for each strain's lag phase with 10,000 bootstrap fits on growth.csv.",
      followUpQuestion: "How wide is the confidence interval for strain C?",
    },
  },
];

/** Computed cards the fake agent program writes when the user presses "Run" on the matching analysis suggestion card. */
export const FIXED_ANALYSIS_CARDS: Record<string, FakeCard> = {
  "bootstrap-growth-fit": {
    id: "bootstrap-growth-fit-result",
    html: cardHtml(
      1,
      "Bootstrap 95% intervals for lag phase",
      BOOTSTRAP_RESULT_FIGURE,
      "Estimated from 10,000 bootstrap fits of growth.csv.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "computed",
      code: "intervals = bootstrap_lag_phase(growth_df, n=10000)",
      inputFiles: ["growth.csv"],
      packageVersions: { python: "3.12.0" },
      followUpQuestion: "Does the confidence interval of strain C overlap strain B?",
    },
  },
};
