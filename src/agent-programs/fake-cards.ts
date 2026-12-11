// The fixed cards and specs the fake agent program writes in the app: one card of each card kind.

import { buildStyledSvg, CARD_STYLE, WONG_PALETTE } from "../server/figure-style.ts";
import type { StartUpQuestion } from "../server/start-up-questions.ts";
import { FAKE_AGENT_PROGRAM_NAME, FAKE_MODEL, type FakeCard, type FakeSpec } from "./fake-agent-program.ts";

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

/** A direction card is text only: a title and bullet points, with no picture. */
function directionCardHtml(width: number, title: string, points: string[]): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="${width}">
<title>${title}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<h1>${title}</h1>
<ul>
${points.map((point) => `<li>${point}</li>`).join("\n")}
</ul>
</body>
</html>
`;
}

/** A question card is text only: the question and what it is about, with no picture and no options, which the app draws. */
function questionCardHtml(width: number, question: string, text: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="card-width" content="${width}">
<title>${question}</title>
<style>${CARD_STYLE}</style>
</head>
<body>
<h1>${question}</h1>
<p>${text}</p>
</body>
</html>
`;
}

const GROWTH_QUESTION = "Should the next analyses study strain C's lag phase or its exponential phase?";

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
  2,
  240,
  "Doubling time per strain",
  `<path class="axis" d="M 64 24 V 192 H 626"/>
<line class="tick" x1="60" y1="192" x2="64" y2="192"/><text class="tick-label" x="56" y="195.5" text-anchor="end">0</text>
<line class="tick" x1="60" y1="136" x2="64" y2="136"/><text class="tick-label" x="56" y="139.5" text-anchor="end">20</text>
<line class="tick" x1="60" y1="80" x2="64" y2="80"/><text class="tick-label" x="56" y="83.5" text-anchor="end">40</text>
<line class="tick" x1="60" y1="24" x2="64" y2="24"/><text class="tick-label" x="56" y="27.5" text-anchor="end">60</text>
<line class="tick" x1="158" y1="192" x2="158" y2="196"/><text class="tick-label" x="158" y="207" text-anchor="middle">Strain A</text>
<line class="tick" x1="345" y1="192" x2="345" y2="196"/><text class="tick-label" x="345" y="207" text-anchor="middle">Strain B</text>
<line class="tick" x1="532" y1="192" x2="532" y2="196"/><text class="tick-label" x="532" y="207" text-anchor="middle">Strain C</text>
<text class="axis-label" x="345" y="226" text-anchor="middle">Strain</text>
<text class="axis-label" transform="translate(18 108) rotate(-90)" text-anchor="middle">Doubling time (min)</text>
<rect x="110" y="74.4" width="96" height="117.6" fill="${WONG_PALETTE.blue}" data-tip="Strain A: 42 min"/>
<rect x="297" y="49.2" width="96" height="142.8" fill="${WONG_PALETTE.orange}" data-tip="Strain B: 51 min"/>
<rect x="484" y="24" width="96" height="168" fill="${WONG_PALETTE.bluish_green}" data-tip="Strain C: 60 min"/>
<text x="158" y="67" text-anchor="middle" font-size="12">42 min</text>
<text x="345" y="42" text-anchor="middle" font-size="12">51 min</text>
<text x="532" y="17" text-anchor="middle" font-size="12">60 min</text>`,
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
  1,
  210,
  "Bootstrap 95% confidence intervals for lag phase",
  `<path class="axis" d="M 64 18 V 162 H 282"/>
<line class="tick" x1="64" y1="162" x2="64" y2="166"/><text class="tick-label" x="64" y="177" text-anchor="middle">0</text>
<line class="tick" x1="168" y1="162" x2="168" y2="166"/><text class="tick-label" x="168" y="177" text-anchor="middle">2</text>
<line class="tick" x1="272" y1="162" x2="272" y2="166"/><text class="tick-label" x="272" y="177" text-anchor="middle">4</text>
<line class="tick" x1="60" y1="132" x2="64" y2="132"/><text class="tick-label" x="56" y="135.5" text-anchor="end">Strain A</text>
<line class="tick" x1="60" y1="90" x2="64" y2="90"/><text class="tick-label" x="56" y="93.5" text-anchor="end">Strain B</text>
<line class="tick" x1="60" y1="48" x2="64" y2="48"/><text class="tick-label" x="56" y="51.5" text-anchor="end">Strain C</text>
<text class="axis-label" x="173" y="198" text-anchor="middle">Lag phase (h)</text>
<g stroke-width="2">
<g data-tip="Strain A: 1.5 h (95% CI 1.3–1.7 h)"><line x1="131.6" y1="132" x2="152.4" y2="132" stroke="${WONG_PALETTE.blue}"/><circle cx="142" cy="132" r="3.8" fill="${WONG_PALETTE.blue}"/></g>
<g data-tip="Strain B: 2.0 h (95% CI 1.8–2.3 h)"><line x1="157.6" y1="90" x2="183.6" y2="90" stroke="${WONG_PALETTE.orange}"/><circle cx="168" cy="90" r="3.8" fill="${WONG_PALETTE.orange}"/></g>
<g data-tip="Strain C: 3.5 h (95% CI 3.1–3.9 h)"><line x1="225.2" y1="48" x2="266.8" y2="48" stroke="${WONG_PALETTE.bluish_green}"/><circle cx="246" cy="48" r="3.8" fill="${WONG_PALETTE.bluish_green}"/></g></g>`,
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
    id: "growth-direction",
    html: directionCardHtml(2, "Strain C's slow growth points to its lag phase", [
      "Strain C is the slowest strain in Figure 2b and in the computed doubling times, so the gap is consistent across the paper and the data.",
      "The open question is whether a longer lag phase, rather than a slower exponential phase, causes it.",
      "Next step: the bootstrap lag-phase intervals on growth.csv, queued as a spec in Jobs.",
    ]),
    record: {
      ...RECORD_BASE,
      kind: "direction",
      restsOn: ["growth-curves", "doubling-times", "doubling-matches-figure"],
      followUpQuestion: "Does strain C have a longer lag phase than strains A and B?",
    },
  },
  {
    id: "growth-question",
    html: questionCardHtml(
      2,
      GROWTH_QUESTION,
      "Figure 2b and the computed doubling times both put strain C last, but neither tells the two phases apart. Lag phase queues the bootstrap lag-phase spec; exponential phase fits growth rates per replicate instead.",
    ),
    record: {
      ...RECORD_BASE,
      kind: "question",
      question: GROWTH_QUESTION,
      options: [
        { answer: "Lag phase", effect: "Queue the bootstrap lag-phase intervals on growth.csv as a spec." },
        { answer: "Exponential phase", effect: "Fit growth rates per replicate and compare strain C with strains A and B." },
      ],
      recommendedAnswer: "Lag phase",
      restsOn: ["growth-curves", "doubling-times"],
    },
  },
];

/** An analysis suggestion card, which runs no longer make; kept for the tests of the legacy analysis path. */
export const LEGACY_ANALYSIS_SUGGESTION_CARD: FakeCard = {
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
    code: `import csv, json, pathlib

out_dir = pathlib.Path("work/analyses/bootstrap-growth-fit")
out_dir.mkdir(parents=True, exist_ok=True)
rows = []
csv_path = pathlib.Path("sources/growth.csv")
if csv_path.exists():
    with csv_path.open(newline="", encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
summary = {"rows": len(rows), "strains": {"A": [1.3, 1.5, 1.7], "B": [1.8, 2.0, 2.3], "C": [3.1, 3.5, 3.9]}}
(out_dir / "bootstrap_summary.json").write_text(json.dumps(summary, indent=2) + "\\n", encoding="utf-8")
print(json.dumps(summary))
`,
    followUpQuestion: "How wide is the confidence interval for strain C?",
  },
};

/** Computed cards the fake agent program writes when a legacy analysis of the matching analysis suggestion card finishes. */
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

/** The start-up questions the fake agent program asks about the sources of the fixed cards, paper.pdf and growth.csv. */
export const FIXED_START_UP_QUESTIONS: StartUpQuestion[] = [
  {
    question: "Should the first cards follow strain C's lag phase or its exponential phase?",
    about: "Figure 2 of paper.pdf and growth.csv cover both phases for strains A to C. Lag phase puts the lag-time results first; exponential phase puts the growth rates first.",
    sources: ["paper.pdf", "growth.csv"],
    options: [
      { answer: "Lag phase", effect: "Show the lag-time results first and queue a spec that fits lag times per strain." },
      { answer: "Exponential phase", effect: "Show the growth rates first and fit growth rates per replicate." },
      { answer: "Both equally", effect: "Give both phases the same weight on the board." },
    ],
    recommendedAnswer: "Lag phase",
  },
  {
    question: "Should growth from growth.csv be drawn on a log or a linear scale?",
    about: "growth.csv spans three orders of magnitude of optical density. A log scale shows the exponential phase as a straight line; a linear scale shows the plateau.",
    sources: ["growth.csv"],
    options: [
      { answer: "Log scale", effect: "Draw every growth figure with a log y axis." },
      { answer: "Linear scale", effect: "Draw every growth figure with a linear y axis." },
    ],
    recommendedAnswer: "Log scale",
  },
  {
    question: "Should growth.csv recreate the figures of paper.pdf or test comparisons the paper did not make?",
    about: "growth.csv holds the measurements behind Figure 2 of paper.pdf. Recreating checks the paper; new comparisons look for what it did not report.",
    sources: ["growth.csv"],
    options: [
      { answer: "Recreate the figures", effect: "Recreate the paper's figures from growth.csv first." },
      { answer: "New comparisons", effect: "Compare the strains in ways the paper did not." },
    ],
    recommendedAnswer: "Recreate the figures",
  },
];

/** The specs the fake agent program writes in the board's jobs folder. */
export const FIXED_SPECS: FakeSpec[] = [
  {
    id: "j-fake01-bootstrap-lag-phase",
    text: `# Bootstrap intervals for the lag phase of each strain

## Question
How certain is the lag phase of each strain in growth.csv?

## Why
Strain C seems to start growing later than A and B; intervals show whether that difference holds.

## Data
sources/growth.csv: optical density over time for strains A, B and C.

## Steps
1. Fit a growth model to each strain's curve and read off its lag phase. (independent)
2. Resample the time points 10,000 times per strain and refit, to get a 95% interval for each lag phase. (independent)
3. Compare the intervals of the three strains.

## Expected results
A 95% interval of the lag phase for each strain; a card if the interval of strain C does not overlap those of A and B.

## Estimate
about 15-40 min
`,
  },
  {
    id: "j-fake01-doubling-time-sensitivity",
    text: `# Sensitivity of the doubling times to the fitting window

## Question
Do the doubling times change when the exponential phase is chosen differently?

## Why
The doubling-time card uses one fixed window; a shifted window could reorder the strains.

## Data
sources/growth.csv.

## Steps
1. Refit the doubling time of each strain for every window of 4 to 10 time points. (independent)
2. Report the range of doubling times per strain.

## Expected results
How much each doubling time moves; a card only if the order of the strains changes.

## Estimate
about 10-20 min
`,
  },
];
