// The fixed cards the fake agent program writes in the app: one of each card kind.

import { FAKE_AGENT_PROGRAM_NAME, FAKE_MODEL, type FakeCard } from "./fake-agent-program.ts";

const CARD_STYLE = `
:root { color-scheme: dark; --text: #e4e7ec; --muted: #98a2b3; --surface: #16181c; --accent: #6ea8ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1c1f24; --muted: #5b6472; --surface: #ffffff; --accent: #1f5fcc; }
body { margin: 0; padding: 12px 14px 14px; background: var(--surface); color: var(--text);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif; }
.figure { background: #ffffff; border-radius: 6px; padding: 8px; position: relative; }
.figure svg { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
h1 { margin: 10px 0 2px; font-size: 13px; font-weight: 600; }
p { margin: 0; color: var(--muted); }
a { color: var(--accent); }
`;

const RECORD_BASE = { agentProgram: FAKE_AGENT_PROGRAM_NAME, model: FAKE_MODEL.name, date: "2026-12-08" };

function cardHtml(width: number, title: string, figure: string, text: string, script = ""): string {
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
${script}
</body>
</html>
`;
}


const GROWTH_FIGURE = `<svg viewBox="0 0 240 150" role="img" aria-label="Growth curves of three strains">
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
<text transform="translate(14 65) rotate(-90)" text-anchor="middle">Doubling time (min)</text></g>
<g class="bars">
<rect x="80" y="50" width="70" height="70" fill="#0072b2" data-label="Strain A: 42 min"/>
<rect x="215" y="35" width="70" height="85" fill="#e69f00" data-label="Strain B: 51 min"/>
<rect x="350" y="20" width="70" height="100" fill="#009e73" data-label="Strain C: 60 min"/></g></svg>
<div id="tip" style="position:absolute;display:none;padding:2px 6px;border-radius:4px;background:#000;color:#fff;font-size:11px"></div>`;

const DOUBLING_SCRIPT = `<script>
const tip = document.getElementById("tip");
for (const bar of document.querySelectorAll(".bars rect")) {
  bar.addEventListener("mousemove", (event) => {
    tip.textContent = bar.dataset.label;
    tip.style.display = "block";
    tip.style.left = event.offsetX + 12 + "px";
    tip.style.top = event.offsetY - 4 + "px";
  });
  bar.addEventListener("mouseleave", () => { tip.style.display = "none"; });
}
</script>`;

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

export const FIXED_CARDS: FakeCard[] = [
  {
    id: "growth-curves",
    html: cardHtml(1, "Figure 2b: growth curves", GROWTH_FIGURE, "Optical density of three strains over 48 hours."),
    record: {
      ...RECORD_BASE,
      kind: "extracted",
      source: "paper.pdf",
      page: 4,
      figure: "Figure 2b",
      followUpQuestion: "Why does strain C grow more slowly?",
    },
  },
  {
    id: "doubling-times",
    html: cardHtml(
      2,
      "Doubling time per strain",
      DOUBLING_FIGURE,
      "Computed from the growth table. Hover a bar to read its value.",
      DOUBLING_SCRIPT,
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
      'Explains the long lag of strain C. <a href="https://example.org/lag-phase">example.org/lag-phase</a>',
    ),
    record: {
      ...RECORD_BASE,
      kind: "suggestion",
      reason: "Explains the long lag of strain C.",
      link: "https://example.org/lag-phase",
      followUpQuestion: "Which other papers measure lag phase?",
    },
  },
];
