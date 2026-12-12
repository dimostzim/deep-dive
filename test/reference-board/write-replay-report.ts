// Writes what a replay of the reference board measured: the record as JSON, a readable table, and a page that shows a
// person the strongest result and the direction card of the final board next to what a good board contains.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HtmlRenderer, Parser } from "commonmark";
import { CARDS_FOLDER } from "../../src/server/board-store.ts";
import type { ReplayRecord, VisitRecord } from "./replay.ts";

export const REPLAY_JSON_FILE = "replay.json";
export const REPLAY_TABLE_FILE = "replay.md";
export const FINAL_BOARD_PAGE_FILE = "final-board.html";
const GOOD_BOARD_FILE = fileURLToPath(new URL("good-board.md", import.meta.url));

/** Where the replay ran: the folder of the app whose server it drove, and its commit. */
export interface ReplaySetting {
  appFolder: string;
  commit: string;
}

export async function writeReplayReport(runFolder: string, setting: ReplaySetting, record: ReplayRecord): Promise<void> {
  await writeFile(path.join(runFolder, REPLAY_JSON_FILE), JSON.stringify({ ...setting, ...record }, null, 2) + "\n");
  await writeFile(path.join(runFolder, REPLAY_TABLE_FILE), formatTable(setting, record));
  await writeFile(path.join(runFolder, FINAL_BOARD_PAGE_FILE), await formatFinalBoardPage(record));
}

const formatSeconds = (seconds: number | null) => (seconds === null ? "-" : String(seconds));
const formatChoice = (record: ReplayRecord) =>
  record.agentProgramChoice === null ? "none" : `${record.agentProgramChoice.agentProgram}, ${record.agentProgramChoice.model}${record.agentProgramChoice.effort === undefined ? "" : `, ${record.agentProgramChoice.effort}`}`;

function formatRow(index: number, visit: VisitRecord): string {
  const repeated = visit.cardsAdded.filter((card) => card.repeats !== undefined).length;
  const { kept, changed, lost, added } = visit.statedLines;
  const correction = visit.correction === undefined ? "-" : `${visit.correction.disputedFinding ? "yes" : "no"} / ${visit.correction.statedProfileLine ? "yes" : "no"}`;
  const { findings, "interest-profile": profile } = visit.memoryRewrites;
  const supported = visit.questionCards.filter((card) => card.supportedOptions >= 2).length;
  const cells = [
    String(index + 1),
    visit.visit,
    visit.runStarted ? "yes" : "no",
    `${visit.cardsAdded.length} (${repeated})`,
    `${visit.resultCardsAddedOnBoard} / ${visit.wentUnderMoreResults.length}`,
    String(visit.cardsGone.length),
    `${kept} / ${changed.length} / ${lost.length} / ${added.length}`,
    `${findings.accepted} / ${findings.rejected.length}`,
    `${profile.accepted} / ${profile.rejected.length}`,
    correction,
    formatSeconds(visit.secondsToFirstCard),
    formatSeconds(visit.secondsToFirstComputedCard),
    `${visit.questionCards.length} (${supported})`,
    String(visit.hiddenCards.length),
    String(visit.seconds),
  ];
  return `| ${cells.join(" | ")} |`;
}

function formatTable(setting: ReplaySetting, record: ReplayRecord): string {
  const lastVisit = record.visits.at(-1);
  const exportVisit = record.visits.find((visit) => visit.exports !== undefined);
  const lines = [
    "# Replay of the reference board",
    "",
    `App ${setting.commit} in ${setting.appFolder}; agent program ${formatChoice(record)}; started ${record.startedAt}; board ${record.boardFolder}.`,
    "",
    "A new extracted, computed or insight card counts as on the board when the board shows it there after the visit, not under More results; a card goes under More results when the run choosing the prominent new cards did not choose it, so that the board shows it below the others, and a card can wait on the board until that run, as the cards of the source ingests do; an app without that choice shows every card on the board. A card added, on the board or under More results, repeats a claim when its title holds at least 60% of the words of the shorter of the two titles of a card shown before the visit: the word share by which the findings note matches two findings (`isSameFinding` of src/shared/board-memory.ts). Stated lines are the lines of the interest profile marked [stated]; a changed one answers the same question card or keeps 60% of its words. A rewrite of the findings note or the interest profile is a run's rewrite that the app accepted, as a new version of the file, or did not accept or did not receive, as the server logs it. The correction reached the board when a finding naming the corrected card is marked [disputed] (first value); the reason was given for that card only, not applied across the board, so it must not become a stated line of the interest profile (second value, yes when one holds its words). Times count from the visit's action.",
    "",
    "| # | Visit | Run | Cards added (repeat a claim) | New result cards on the board / cards gone under More results | Cards gone | Stated lines kept / changed / lost / added | Findings note rewrites accepted / not accepted | Interest profile rewrites accepted / not accepted | Correction: disputed / stated profile line | First card (s) | First computed card (s) | Question cards (two supported options) | Hidden cards | Visit (s) |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...record.visits.map((visit, index) => formatRow(index, visit)),
    "",
    "## What each visit did",
    "",
    ...record.visits.map(
      (visit, index) =>
        `${index + 1}. ${visit.visit}: ${visit.action}.${visit.firstAnalysisAnswer === undefined ? "" : ` The first analysis run took the answer ${JSON.stringify(visit.firstAnalysisAnswer)}.`}`,
    ),
    "",
    "## Cards added",
    "",
    ...record.visits.flatMap((visit, index) =>
      visit.cardsAdded.map(
        (card) =>
          `- visit ${index + 1}: ${card.id} (${card.kind ?? "no kind"}${card.underMoreResults ? ", under More results" : ""}) ${JSON.stringify(card.title ?? "")}${card.repeats === undefined ? "" : `, repeats ${card.repeats}`}`,
      ),
    ),
    "",
    "## Cards rewritten in place, with their title after the visit",
    "",
    ...record.visits.flatMap((visit, index) =>
      visit.cardsRewritten.map(
        (card) => `- visit ${index + 1}: ${card.id} ${JSON.stringify(card.title ?? "")}, ${card.fields.length === 0 ? "changed its card file only" : `changed ${card.fields.join(", ")}`}`,
      ),
    ),
    "",
    "## Rewrites of the board's memory that the app did not accept",
    "",
    ...record.visits.flatMap((visit, index) =>
      Object.entries(visit.memoryRewrites).flatMap(([kind, measure]) => measure.rejected.map((reason) => `- visit ${index + 1}, ${kind}: ${reason}`)),
    ),
    "",
    "## Findings that name the negative control and the contradicting table after the last visit",
    "",
    "A finding names a source when its text holds the file name, or it names a card shown that was made from the source or rests on one that was.",
    "",
    ...formatFindingsNaming("The negative control", record.finalFindings.negativeControl),
    ...formatFindingsNaming("The contradicting table", record.finalFindings.contradiction),
    "",
    "## Stated lines that changed, left or came",
    "",
    ...record.visits.flatMap((visit, index) => [
      ...visit.statedLines.changed.map((change) => `- visit ${index + 1}, changed: ${JSON.stringify(change.from)} to ${JSON.stringify(change.to)}`),
      ...visit.statedLines.lost.map((text) => `- visit ${index + 1}, lost: ${JSON.stringify(text)}`),
      ...visit.statedLines.added.map((text) => `- visit ${index + 1}, added: ${JSON.stringify(text)}`),
    ]),
    "",
    "## Question cards on the board after the last visit",
    "",
    ...(lastVisit?.questionCards ?? []).map((card) => `- ${card.id}: ${JSON.stringify(card.question)}, ${card.options} options, ${card.supportedOptions} supported`),
    "",
    "## Cards hidden by the card checker after the last visit",
    "",
    ...(lastVisit?.hiddenCards ?? []).map((card) => `- ${card.id}: ${card.reason}`),
    "",
    "## The two exports",
    "",
    exportVisit?.exports === undefined
      ? "No export was made."
      : exportVisit.exports.error !== undefined
        ? `The export failed: ${exportVisit.exports.error}`
        : exportVisit.exports.differingFiles.length === 0
          ? `The two exports are the same outside their git folders: ${exportVisit.exports.folders.join(" and ")}.`
          : `Outside their git folders, the two exports differ in ${exportVisit.exports.differingFiles.join(", ")}; without the time of the export in manifest.json ${exportVisit.exports.differingFilesWithoutExportTime.length === 0 ? "they are the same" : `they differ in ${exportVisit.exports.differingFilesWithoutExportTime.join(", ")}`}: ${exportVisit.exports.folders.join(" and ")}.`,
    "",
    "## Messages of the runs",
    "",
    ...record.visits.flatMap((visit, index) => [
      ...(visit.endOfRunMessage === null ? [] : [`- visit ${index + 1}, end of run: ${visit.endOfRunMessage}`]),
      ...(visit.nothingQualifiedMessage === null ? [] : [`- visit ${index + 1}, nothing new qualified: ${visit.nothingQualifiedMessage}`]),
    ]),
    "",
  ];
  return lines.join("\n");
}

/** The findings that name a source, or that none does. */
function formatFindingsNaming(source: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [`- ${source}: no finding names it.`] : lines.map((line) => `- ${source}: ${line}`);
}

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** A card of the final board as its card file shows it, in a frame that runs no script, with the parts of its card record named. */
async function formatCard(boardFolder: string, heading: string, cardId: string | undefined, recordFields: readonly string[]): Promise<string> {
  if (cardId === undefined) return `<section><h2>${heading}</h2><p>The final board has none.</p></section>`;
  const html = await readFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.html`), "utf8");
  const record = JSON.parse(await readFile(path.join(boardFolder, CARDS_FOLDER, `${cardId}.json`), "utf8")) as Record<string, unknown>;
  const parts = recordFields
    .filter((field) => typeof record[field] === "string")
    .map((field) => `<dt>${field}</dt><dd>${escapeHtml(record[field] as string)}</dd>`)
    .join("");
  return `<section><h2>${heading}</h2><p class="card-id">${escapeHtml(cardId)}, ${escapeHtml(String(record.kind))} card</p><iframe sandbox srcdoc="${escapeHtml(html)}"></iframe>${parts === "" ? "" : `<dl>${parts}</dl>`}</section>`;
}

async function formatFinalBoardPage(record: ReplayRecord): Promise<string> {
  const goodBoard = new HtmlRenderer({ safe: true }).render(new Parser().parse(await readFile(GOOD_BOARD_FILE, "utf8")));
  const strongestResult = await formatCard(record.boardFolder, "The strongest result", record.strongestResultCardId, ["reasoning", "code"]);
  const direction = await formatCard(record.boardFolder, "The direction card", record.directionCardId, ["conclusion", "limitation", "nextTest"]);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Final reference board</title>
<style>
body { font-family: system-ui, sans-serif; margin: 24px; color: #1a1a1a; background: #fff; line-height: 1.45; }
main { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 32px; }
iframe { width: 100%; height: 420px; border: 1px solid #ccc; border-radius: 6px; }
dt { font-weight: 600; margin-top: 8px; }
dd { margin: 0; }
.card-id { color: #555; font-size: 0.9em; }
aside { border-left: 1px solid #ddd; padding-left: 24px; }
@media (max-width: 800px) { main { grid-template-columns: 1fr; } aside { border-left: none; padding-left: 0; } }
</style>
</head>
<body>
<h1>Do these two cards deserve attention?</h1>
<p>Judge the strongest result and the direction card of the final reference board against the text on the right, which says what a good board for these sources contains. The numbers in ${REPLAY_TABLE_FILE} do not replace this judgement: a board can do well on them and still show results that do not move the research forward.</p>
<p>The strongest result is the first computed or insight card in the board's order, passing over the cards under More results and those that the replay pinned itself unless there is no other. The direction card is the current one.</p>
<main>
<div>
${strongestResult}
${direction}
</div>
<aside>
${goodBoard}
</aside>
</main>
</body>
</html>
`;
}
