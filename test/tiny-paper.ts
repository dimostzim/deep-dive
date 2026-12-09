// Writes a short PDF paper with invented content: two pages, one bar chart (Figure 1, page 1) and one
// small table (Table 1, page 2). The tests and the real-run test use it as a source.

import { writeFile } from "node:fs/promises";
import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";

export const TINY_PAPER_PAGE_COUNT = 2;

const PAGE_SIZE: [number, number] = [612, 792];
const MARGIN = 72;
const TEXT_SIZE = 10.5;
const LINE_HEIGHT = 14;
const BLACK = rgb(0, 0, 0);
const BAR_COLOURS = [rgb(0, 0.447, 0.698), rgb(0.902, 0.624, 0), rgb(0, 0.62, 0.451)];
const STRAINS = [
  { name: "A", doublingMinutes: 42, lagHours: 1.5 },
  { name: "B", doublingMinutes: 51, lagHours: 2.0 },
  { name: "C", doublingMinutes: 60, lagHours: 3.5 },
];

export async function writeTinyPaper(filePath: string): Promise<void> {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Growth of three invented yeast strains");
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const first = pdf.addPage(PAGE_SIZE);
  let y = PAGE_SIZE[1] - MARGIN;
  first.drawText("Growth of three invented yeast strains at 30 °C", { x: MARGIN, y, size: 16, font: bold });
  y -= 22;
  first.drawText("A. Example and B. Example (invented test paper)", { x: MARGIN, y, size: TEXT_SIZE, font: regular });
  y -= 30;
  y = drawParagraph(first, regular, y, "Abstract. We grew three invented yeast strains, A, B and C, in rich medium at 30 °C and measured their doubling times and lag phases. Strain C grows most slowly and also waits longest before it starts to grow. All numbers in this paper are invented for testing.");
  y -= 12;
  first.drawText("1 Results", { x: MARGIN, y, size: 12, font: bold });
  y -= 18;
  y = drawParagraph(first, regular, y, "Figure 1 shows the doubling time of each strain, measured from the slope of the growth curve in the exponential phase. Strain A doubles fastest and strain C slowest.");
  y -= 20;
  y = drawBarChart(first, regular, y);
  y -= 16;
  drawParagraph(first, regular, y, "Figure 1. Doubling time of the three strains at 30 °C. Bars show the mean of three cultures.");

  const second = pdf.addPage(PAGE_SIZE);
  y = PAGE_SIZE[1] - MARGIN;
  y = drawParagraph(second, regular, y, "Table 1 lists the doubling time and the lag phase of each strain. The lag phase is the time from inoculation until the optical density first rises.");
  y -= 20;
  y = drawParagraph(second, regular, y, "Table 1. Growth parameters of the three strains at 30 °C.");
  y -= 10;
  y = drawTable(second, regular, bold, y);
  y -= 24;
  second.drawText("2 Discussion", { x: MARGIN, y, size: 12, font: bold });
  y -= 18;
  drawParagraph(second, regular, y, "The strain with the longest lag phase also has the longest doubling time. Whether the two are linked cannot be told from three strains.");

  await writeFile(filePath, await pdf.save());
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

/** Draws Figure 1, a bar chart of the doubling times, with its top at `y`, and returns the y below it. */
function drawBarChart(page: PDFPage, font: PDFFont, top: number): number {
  const left = MARGIN + 60;
  const height = 180;
  const bottom = top - height;
  const maxMinutes = 70;
  page.drawLine({ start: { x: left, y: bottom }, end: { x: left, y: top }, thickness: 1, color: BLACK });
  page.drawLine({ start: { x: left, y: bottom }, end: { x: left + 300, y: bottom }, thickness: 1, color: BLACK });
  for (const minutes of [0, 20, 40, 60]) {
    const tickY = bottom + (minutes / maxMinutes) * height;
    page.drawLine({ start: { x: left - 4, y: tickY }, end: { x: left, y: tickY }, thickness: 1, color: BLACK });
    page.drawText(String(minutes), { x: left - 22, y: tickY - 3, size: 8, font });
  }
  page.drawText("Doubling time (min)", { x: left - 36, y: bottom + 40, size: 8, font, rotate: degrees(90) });
  STRAINS.forEach((strain, index) => {
    const barX = left + 30 + index * 90;
    page.drawRectangle({ x: barX, y: bottom, width: 50, height: (strain.doublingMinutes / maxMinutes) * height, color: BAR_COLOURS[index] });
    page.drawText(`Strain ${strain.name}`, { x: barX + 6, y: bottom - 14, size: 8, font });
  });
  return bottom - 24;
}

/** Draws Table 1 with its top at `y` and returns the y below it. */
function drawTable(page: PDFPage, regular: PDFFont, bold: PDFFont, top: number): number {
  const columns = [MARGIN, MARGIN + 100, MARGIN + 260];
  const right = MARGIN + 380;
  const rowHeight = 18;
  const rows = [["Strain", "Doubling time (min)", "Lag phase (h)"], ...STRAINS.map((s) => [s.name, String(s.doublingMinutes), s.lagHours.toFixed(1)])];
  page.drawLine({ start: { x: MARGIN, y: top }, end: { x: right, y: top }, thickness: 1, color: BLACK });
  rows.forEach((row, index) => {
    const textY = top - (index + 1) * rowHeight + 5;
    row.forEach((cell, column) => page.drawText(cell, { x: columns[column]! + 4, y: textY, size: 9.5, font: index === 0 ? bold : regular }));
    if (index === 0) page.drawLine({ start: { x: MARGIN, y: top - rowHeight }, end: { x: right, y: top - rowHeight }, thickness: 0.5, color: BLACK });
  });
  const bottom = top - rows.length * rowHeight;
  page.drawLine({ start: { x: MARGIN, y: bottom }, end: { x: right, y: bottom }, thickness: 1, color: BLACK });
  return bottom;
}
