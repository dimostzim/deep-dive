// The fixed cards the fake agent program writes in the app: one of each card kind.

import { CARD_STYLE } from "../server/run-instruction.ts";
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

const DOUBLING_FIGURE = `<svg viewBox="0 0 480 150" role="img" aria-label="Doubling time per strain">
<g stroke="#000" stroke-width="1" fill="none"><path d="M40 10 V120 H470"/></g>
<g font-size="7" fill="#000"><text x="255" y="140" text-anchor="middle">Strain</text>
<text transform="translate(14 65) rotate(-90)" text-anchor="middle">Doubling time (min)</text>
<text x="115" y="46" text-anchor="middle">42</text><text x="250" y="31" text-anchor="middle">51</text><text x="385" y="16" text-anchor="middle">60</text></g>
<g>
<rect x="80" y="50" width="70" height="70" fill="#0072b2" data-tip="Strain A: 42 min"/>
<rect x="215" y="35" width="70" height="85" fill="#e69f00" data-tip="Strain B: 51 min"/>
<rect x="350" y="20" width="70" height="100" fill="#009e73" data-tip="Strain C: 60 min"/></g></svg>`;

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

const BOOTSTRAP_RESULT_FIGURE = `<svg viewBox="0 0 240 130" role="img" aria-label="Bootstrap 95% confidence intervals for lag phase">
<g stroke="#000" stroke-width="1" fill="none"><path d="M36 12 V102 H226"/></g>
<g font-size="7" fill="#000"><text x="131" y="122" text-anchor="middle">Lag phase (h)</text>
<text x="30" y="84" text-anchor="end">Strain A</text><text x="30" y="58" text-anchor="end">Strain B</text><text x="30" y="32" text-anchor="end">Strain C</text></g>
<g stroke-width="2">
<g data-tip="Strain A: 1.5 h (95% CI 1.3–1.7 h)"><line x1="68" y1="81" x2="100" y2="81" stroke="#0072b2"/><circle cx="84" cy="81" r="3.5" fill="#0072b2"/></g>
<g data-tip="Strain B: 2.0 h (95% CI 1.8–2.3 h)"><line x1="98" y1="55" x2="136" y2="55" stroke="#e69f00"/><circle cx="116" cy="55" r="3.5" fill="#e69f00"/></g>
<g data-tip="Strain C: 3.5 h (95% CI 3.1–3.9 h)"><line x1="158" y1="29" x2="212" y2="29" stroke="#009e73"/><circle cx="185" cy="29" r="3.5" fill="#009e73"/></g></g></svg>`;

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
