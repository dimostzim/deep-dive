// Writes the sources of the reference board, all with invented content: two short related papers as PDF files, each
// with a figure and a table; the table of per-well growth rates behind them, on which the papers' main claim can be
// tested, and a new version of it under the same name; a negative control table in which the effect is absent; a
// later table from a second lab that contradicts the first one; and a copy of the first table under another name.
// The same files come out every time. Run it with `node test/reference-board/write-sources.ts` after changing it.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import { createNoise } from "../tiny-table.ts";

/** The sources of the reference board, by what each is for, as file paths relative to REFERENCE_SOURCES_FOLDER. */
export const REFERENCE_SOURCES = {
  growthPaper: "kx417-growth-paper.pdf",
  knockoutPaper: "kxra-knockout-paper.pdf",
  growthTable: "growth-rates.csv",
  /** The new version of the growth table, under the same file name. */
  growthTableNewVersion: "new-version/growth-rates.csv",
  negativeControl: "heat-inactivated-control.csv",
  contradiction: "second-lab-growth-rates.csv",
  /** The new version of the growth table under another name. */
  growthTableCopy: "growth-rates-copy.csv",
} as const;

export const REFERENCE_SOURCES_FOLDER = fileURLToPath(new URL("sources/", import.meta.url));

const DOSES_UM = [0, 5, 10, 25, 50, 100];
const REPLICATES = [1, 2, 3, 4];
const WILD_TYPE = "wild type";
const KNOCKOUT = "kxrA deletion";
const ACTIVE = "KX-417";
const HEAT_INACTIVATED = "heat-inactivated KX-417";
/** The dose at which the effect of KX-417 is half its largest. */
const HALF_EFFECT_DOSE_UM = 12;
const TABLE_HEADER = "plate,well,strain,compound,kx417_uM,replicate,growth_rate_per_h";
/** The dates the PDF files carry, so that they are the same every time. */
const PDF_DATE = new Date("2026-12-12T00:00:00Z");

interface Plate {
  name: string;
  strains: string[];
  compound: string;
  /** The growth rate of a well, in 1/h, at the dose, before the noise of the well and of the plate. */
  growthRate: (strain: string, doseUm: number) => number;
}

/** Wild type grows faster with KX-417, up to 0.10 per hour more; the deletion strain does not respond. */
function firstLabGrowthRate(strain: string, doseUm: number): number {
  return strain === WILD_TYPE ? 0.4 + (0.1 * doseUm) / (doseUm + HALF_EFFECT_DOSE_UM) : 0.39;
}

const FIRST_LAB_PLATES: Plate[] = ["P1", "P2", "P3", "P4"].map((name) => ({ name, strains: [WILD_TYPE, KNOCKOUT], compound: ACTIVE, growthRate: firstLabGrowthRate }));
const CONTROL_PLATES: Plate[] = ["C1", "C2", "C3"].map((name) => ({ name, strains: [WILD_TYPE], compound: HEAT_INACTIVATED, growthRate: () => 0.4 }));
/** The second lab sees no rise with the dose, rather a slight fall. */
const SECOND_LAB_PLATES: Plate[] = ["L2-P1", "L2-P2", "L2-P3", "L2-P4"].map((name) => ({
  name,
  strains: [WILD_TYPE],
  compound: ACTIVE,
  growthRate: (_strain, doseUm) => 0.43 - (0.01 * doseUm) / (doseUm + HALF_EFFECT_DOSE_UM),
}));

interface Well {
  plate: string;
  well: string;
  strain: string;
  compound: string;
  doseUm: number;
  replicate: number;
  growthRate: number;
}

/** The wells of the plates, with noise of 0.02 per hour per well and 0.01 per hour per plate from a fixed seed. */
function measurePlates(plates: Plate[], seed: number): Well[] {
  const nextNoise = createNoise(seed);
  return plates.flatMap((plate) => {
    const plateNoise = 0.01 * nextNoise();
    let wellIndex = 0;
    return plate.strains.flatMap((strain) =>
      DOSES_UM.flatMap((doseUm) =>
        REPLICATES.map((replicate) => {
          const well = `${"ABCDEFGH"[Math.floor(wellIndex / 12)]}${(wellIndex % 12) + 1}`;
          wellIndex++;
          const growthRate = plate.growthRate(strain, doseUm) + plateNoise + 0.02 * nextNoise();
          return { plate: plate.name, well, strain, compound: plate.compound, doseUm, replicate, growthRate };
        }),
      ),
    );
  });
}

function formatTable(wells: Well[]): string {
  const rows = wells.map((w) => [w.plate, w.well, w.strain, w.compound, w.doseUm, w.replicate, w.growthRate.toFixed(3)].join(","));
  return [TABLE_HEADER, ...rows].join("\n") + "\n";
}

/** Mean and standard deviation of the growth rates of the wells, as printed: rounded to 3 decimals. */
function summarize(wells: Well[]): { mean: number; sd: number; count: number } {
  const rates = wells.map((w) => Number(w.growthRate.toFixed(3)));
  const mean = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
  const sd = Math.sqrt(rates.reduce((sum, rate) => sum + (rate - mean) ** 2, 0) / (rates.length - 1));
  return { mean, sd, count: rates.length };
}

// The first version of the growth table has the first three plates; the new version adds the fourth.
const firstLabWells = measurePlates(FIRST_LAB_PLATES, 20261212);
const growthTableWells = firstLabWells.filter((w) => w.plate !== "P4");

const PAGE_SIZE: [number, number] = [612, 792];
const MARGIN = 72;
const TEXT_SIZE = 10.5;
const LINE_HEIGHT = 14;
const BLACK = rgb(0, 0, 0);
const BLUE = rgb(0, 0.447, 0.698);
const ORANGE = rgb(0.902, 0.624, 0);

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
}

/** Draws the text wrapped to the page width from `y` down and returns the y below it. */
function drawParagraph(page: PDFPage, font: PDFFont, y: number, text: string): number {
  const width = PAGE_SIZE[0] - 2 * MARGIN;
  let line = "";
  for (const word of text.split(" ")) {
    const candidate = line === "" ? word : `${line} ${word}`;
    if (font.widthOfTextAtSize(candidate, TEXT_SIZE) > width) {
      page.drawText(line, { x: MARGIN, y, size: TEXT_SIZE, font });
      y -= LINE_HEIGHT;
      line = word;
    } else {
      line = candidate;
    }
  }
  page.drawText(line, { x: MARGIN, y, size: TEXT_SIZE, font });
  return y - LINE_HEIGHT;
}

function drawHeading(page: PDFPage, fonts: Fonts, y: number, text: string): number {
  page.drawText(text, { x: MARGIN, y, size: 12, font: fonts.bold });
  return y - 18;
}

/** Draws a y axis from `low` to `high` with its ticks, and returns the y on the page of a value. */
function drawYAxis(page: PDFPage, font: PDFFont, left: number, bottom: number, height: number, low: number, high: number, ticks: number[], label: string): (value: number) => number {
  const toY = (value: number) => bottom + ((value - low) / (high - low)) * height;
  page.drawLine({ start: { x: left, y: bottom }, end: { x: left, y: bottom + height }, thickness: 1, color: BLACK });
  for (const tick of ticks) {
    page.drawLine({ start: { x: left - 4, y: toY(tick) }, end: { x: left, y: toY(tick) }, thickness: 1, color: BLACK });
    page.drawText(tick.toFixed(2), { x: left - 26, y: toY(tick) - 3, size: 8, font });
  }
  page.drawText(label, { x: left - 40, y: bottom + 10, size: 8, font, rotate: degrees(90) });
  return toY;
}

function drawErrorBar(page: PDFPage, x: number, low: number, high: number): void {
  page.drawLine({ start: { x, y: low }, end: { x, y: high }, thickness: 0.8, color: BLACK });
  page.drawLine({ start: { x: x - 3, y: low }, end: { x: x + 3, y: low }, thickness: 0.8, color: BLACK });
  page.drawLine({ start: { x: x - 3, y: high }, end: { x: x + 3, y: high }, thickness: 0.8, color: BLACK });
}

/** Draws a table with a rule above, below the header and below; returns the y below it. */
function drawTable(page: PDFPage, fonts: Fonts, top: number, columnStarts: number[], rows: string[][]): number {
  const right = MARGIN + 440;
  const rowHeight = 18;
  page.drawLine({ start: { x: MARGIN, y: top }, end: { x: right, y: top }, thickness: 1, color: BLACK });
  rows.forEach((row, index) => {
    const textY = top - (index + 1) * rowHeight + 5;
    row.forEach((cell, column) => page.drawText(cell, { x: MARGIN + columnStarts[column]! + 4, y: textY, size: 9.5, font: index === 0 ? fonts.bold : fonts.regular }));
    if (index === 0) page.drawLine({ start: { x: MARGIN, y: top - rowHeight }, end: { x: right, y: top - rowHeight }, thickness: 0.5, color: BLACK });
  });
  const bottom = top - rows.length * rowHeight;
  page.drawLine({ start: { x: MARGIN, y: bottom }, end: { x: right, y: bottom }, thickness: 1, color: BLACK });
  return bottom;
}

async function createPaper(title: string): Promise<{ pdf: PDFDocument; fonts: Fonts }> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setCreationDate(PDF_DATE);
  pdf.setModificationDate(PDF_DATE);
  const fonts = { regular: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) };
  return { pdf, fonts };
}

/** Draws the title and the invented authors on the page and returns the y below them. */
function drawTitle(page: PDFPage, fonts: Fonts, title: string): number {
  let y = PAGE_SIZE[1] - MARGIN;
  page.drawText(title, { x: MARGIN, y, size: 15, font: fonts.bold });
  y -= 22;
  page.drawText("A. Example, B. Example and C. Example (invented test paper)", { x: MARGIN, y, size: TEXT_SIZE, font: fonts.regular });
  return y - 30;
}

const formatRate = (value: number) => value.toFixed(3);

/** The first paper: wild type grows faster with KX-417, in Figure 1 and Table 1, from the first version of the growth table. */
async function writeGrowthPaper(filePath: string): Promise<void> {
  const title = "KX-417 raises the growth rate of soil isolate TR-9";
  const { pdf, fonts } = await createPaper(title);
  const byDose = DOSES_UM.map((doseUm) => ({ doseUm, ...summarize(growthTableWells.filter((w) => w.strain === WILD_TYPE && w.doseUm === doseUm)) }));
  const lowest = byDose[0]!;
  const highest = byDose.at(-1)!;
  const rise = (100 * (highest.mean - lowest.mean)) / lowest.mean;

  const first = pdf.addPage(PAGE_SIZE);
  let y = drawTitle(first, fonts, title);
  y = drawParagraph(
    first,
    fonts.regular,
    y,
    `Abstract. The invented compound KX-417 is made by plant roots near which the invented soil isolate TR-9 lives. We grew wild-type TR-9 in minimal medium at 28 °C with 0 to 100 µM KX-417 and measured the exponential growth rate in each well of three 96-well plates. The growth rate rose with the dose, by ${rise.toFixed(0)}% at 100 µM, and was half its largest rise near ${HALF_EFFECT_DOSE_UM} µM. All numbers in this paper are invented for testing.`,
  );
  y -= 8;
  y = drawHeading(first, fonts, y, "1 Methods");
  y = drawParagraph(
    first,
    fonts.regular,
    y,
    "Each plate held four wells of each dose for wild type and for a strain lacking the transporter gene kxrA. The growth rate of a well is the slope of log optical density in the exponential phase. The per-well growth rates are in the supplementary table growth-rates.csv; this paper reports the wild-type wells.",
  );
  y -= 8;
  y = drawHeading(first, fonts, y, "2 Results");
  y = drawParagraph(first, fonts.regular, y, "Figure 1 shows the growth rate of wild type at each dose. The rise is steepest below 25 µM and levels off above 50 µM.");
  y -= 24;

  const left = MARGIN + 70;
  const bottom = y - 170;
  const toY = drawYAxis(first, fonts.regular, left, bottom, 170, 0.36, 0.54, [0.36, 0.4, 0.44, 0.48, 0.52], "Growth rate (1/h)");
  first.drawLine({ start: { x: left, y: bottom }, end: { x: left + 330, y: bottom }, thickness: 1, color: BLACK });
  const points = byDose.map((row, index) => ({ ...row, x: left + 30 + index * 55 }));
  points.slice(1).forEach((point, index) => {
    const previous = points[index]!;
    first.drawLine({ start: { x: previous.x, y: toY(previous.mean) }, end: { x: point.x, y: toY(point.mean) }, thickness: 1, color: BLUE });
  });
  for (const point of points) {
    drawErrorBar(first, point.x, toY(point.mean - point.sd), toY(point.mean + point.sd));
    first.drawCircle({ x: point.x, y: toY(point.mean), size: 3.5, color: BLUE });
    first.drawText(String(point.doseUm), { x: point.x - 6, y: bottom - 14, size: 8, font: fonts.regular });
  }
  first.drawText("KX-417 (µM)", { x: left + 140, y: bottom - 28, size: 8, font: fonts.regular });
  y = bottom - 48;
  drawParagraph(
    first,
    fonts.regular,
    y,
    "Figure 1. Growth rate of wild-type TR-9 with KX-417. Points show the mean of 12 wells (four wells on each of three plates); bars show one standard deviation.",
  );

  const second = pdf.addPage(PAGE_SIZE);
  y = PAGE_SIZE[1] - MARGIN;
  y = drawParagraph(second, fonts.regular, y, "Table 1 lists the mean and the standard deviation of the growth rate of wild type at each dose.");
  y -= 12;
  y = drawParagraph(second, fonts.regular, y, "Table 1. Growth rate of wild-type TR-9 with KX-417 (minimal medium, 28 °C).");
  y -= 8;
  y = drawTable(second, fonts, y, [0, 110, 200, 320], [
    ["KX-417 (µM)", "Wells", "Mean (1/h)", "SD (1/h)"],
    ...byDose.map((row) => [String(row.doseUm), String(row.count), formatRate(row.mean), formatRate(row.sd)]),
  ]);
  y -= 24;
  y = drawHeading(second, fonts, y, "3 Discussion");
  drawParagraph(
    second,
    fonts.regular,
    y,
    "KX-417 raises the growth rate of TR-9 in a dose-dependent way. We measured one isolate, in one medium, in one lab; whether the effect holds elsewhere is not known. How TR-9 senses KX-417 is the subject of a second paper.",
  );
  await writeFile(filePath, await pdf.save());
}

/** The second paper: the deletion strain does not respond, in Figure 1 and Table 1, from the first version of the growth table. */
async function writeKnockoutPaper(filePath: string): Promise<void> {
  const title = "The response of TR-9 to KX-417 needs the transporter gene kxrA";
  const { pdf, fonts } = await createPaper(title);
  const groups = [0, 50].flatMap((doseUm) =>
    [WILD_TYPE, KNOCKOUT].map((strain) => ({ doseUm, strain, ...summarize(growthTableWells.filter((w) => w.strain === strain && w.doseUm === doseUm)) })),
  );
  const find = (strain: string, doseUm: number) => groups.find((g) => g.strain === strain && g.doseUm === doseUm)!;

  const first = pdf.addPage(PAGE_SIZE);
  let y = drawTitle(first, fonts, title);
  y = drawParagraph(
    first,
    fonts.regular,
    y,
    "Abstract. KX-417 raises the growth rate of the invented soil isolate TR-9. Here we ask whether the putative transporter gene kxrA is needed for this. A strain lacking kxrA grew as fast as wild type without KX-417 but did not grow faster with 50 µM KX-417, while wild type did. All numbers in this paper are invented for testing.",
  );
  y -= 8;
  y = drawHeading(first, fonts, y, "1 Results");
  y = drawParagraph(
    first,
    fonts.regular,
    y,
    "The wells are those of the supplementary table growth-rates.csv of our earlier paper, which held both strains on each plate. Figure 1 compares the two strains at 0 and 50 µM.",
  );
  y -= 24;

  const left = MARGIN + 70;
  const bottom = y - 170;
  const toY = drawYAxis(first, fonts.regular, left, bottom, 170, 0.3, 0.54, [0.3, 0.36, 0.42, 0.48, 0.54], "Growth rate (1/h)");
  first.drawLine({ start: { x: left, y: bottom }, end: { x: left + 300, y: bottom }, thickness: 1, color: BLACK });
  groups.forEach((group, index) => {
    const barX = left + 25 + index * 65 + (group.doseUm === 50 ? 20 : 0);
    first.drawRectangle({ x: barX, y: bottom, width: 40, height: toY(group.mean) - bottom, color: group.strain === WILD_TYPE ? BLUE : ORANGE });
    drawErrorBar(first, barX + 20, toY(group.mean - group.sd), toY(group.mean + group.sd));
    first.drawText(group.strain === WILD_TYPE ? "WT" : "dkxrA", { x: barX + 6, y: bottom - 14, size: 8, font: fonts.regular });
  });
  first.drawText("0 µM KX-417", { x: left + 50, y: bottom - 28, size: 8, font: fonts.regular });
  first.drawText("50 µM KX-417", { x: left + 200, y: bottom - 28, size: 8, font: fonts.regular });
  y = bottom - 48;
  drawParagraph(
    first,
    fonts.regular,
    y,
    "Figure 1. Growth rate of wild type (WT, blue) and the kxrA deletion strain (dkxrA, orange) without and with 50 µM KX-417. Bars show the mean of 12 wells; whiskers show one standard deviation.",
  );

  const second = pdf.addPage(PAGE_SIZE);
  y = PAGE_SIZE[1] - MARGIN;
  y = drawParagraph(second, fonts.regular, y, "Table 1. Growth rate (1/h) of the two strains without and with 50 µM KX-417, mean of 12 wells.");
  y -= 8;
  const wildTypeRise = find(WILD_TYPE, 50).mean - find(WILD_TYPE, 0).mean;
  const knockoutRise = find(KNOCKOUT, 50).mean - find(KNOCKOUT, 0).mean;
  y = drawTable(second, fonts, y, [0, 120, 220, 320], [
    ["Strain", "0 µM", "50 µM", "Difference"],
    ["wild type", formatRate(find(WILD_TYPE, 0).mean), formatRate(find(WILD_TYPE, 50).mean), formatRate(wildTypeRise)],
    ["kxrA deletion", formatRate(find(KNOCKOUT, 0).mean), formatRate(find(KNOCKOUT, 50).mean), formatRate(knockoutRise)],
  ]);
  y -= 24;
  y = drawHeading(second, fonts, y, "2 Discussion");
  drawParagraph(
    second,
    fonts.regular,
    y,
    "Without kxrA, TR-9 does not respond to KX-417. We did not put kxrA back into the deletion strain, so an effect of the deletion on a neighbouring gene is not ruled out.",
  );
  await writeFile(filePath, await pdf.save());
}

export async function writeReferenceSources(folder: string): Promise<void> {
  const write = async (relativePath: string, text: string) => {
    await mkdir(path.dirname(path.join(folder, relativePath)), { recursive: true });
    await writeFile(path.join(folder, relativePath), text);
  };
  await mkdir(folder, { recursive: true });
  await writeGrowthPaper(path.join(folder, REFERENCE_SOURCES.growthPaper));
  await writeKnockoutPaper(path.join(folder, REFERENCE_SOURCES.knockoutPaper));
  await write(REFERENCE_SOURCES.growthTable, formatTable(growthTableWells));
  await write(REFERENCE_SOURCES.growthTableNewVersion, formatTable(firstLabWells));
  await write(REFERENCE_SOURCES.negativeControl, formatTable(measurePlates(CONTROL_PLATES, 20261213)));
  await write(REFERENCE_SOURCES.contradiction, formatTable(measurePlates(SECOND_LAB_PLATES, 20261214)));
  await write(REFERENCE_SOURCES.growthTableCopy, formatTable(firstLabWells));
}

if (import.meta.main) await writeReferenceSources(process.argv[2] ?? REFERENCE_SOURCES_FOLDER);
