# 20: Four-column board grid and card-matched figure sizing

**What to build:** Move the desktop board from 3 columns to a 4-column grid (25%, 50%, 75%, 100% card widths) so short 2-sentence cards are compact and medium figures sit 50% / 50% side by side with no leftover sliver gaps; drop the fixed Nature print widths (89 mm / 183 mm) on computed figures while keeping all other Nature visual rules, sizing each computed SVG cleanly to its card width so text always renders at a consistent readable size on screen.

**Blocked by:** 16 (Long analyses in the background)

**Status:** ready

**Implement with:** `implement`

- [ ] On wide desktop windows, the board uses 4 columns (stepping down to 3, 2, and 1 columns as the window narrows). Cards accept `<meta name="card-width" content="N">` for `N` in `1..4` (1 = 25% compact cards such as 2-sentence insight/suggestion cards or small plots, 2 = 50% medium/two-panel figures, 3 = 75% wide figures/tables, 4 = 100% full width).
- [ ] `placeBoardCards` packs across 4/3/2/1 columns cleanly with pinned cards staying on top and narrower cards filling gaps beside wider ones.
- [ ] Computed figures keep all Nature visual style rules (Arial/Helvetica sans-serif, bold upright lowercase panel labels `a`/`b`/`c`, Wong 2011 palette, no red+green or rainbow scales, no gridlines/shadows/patterns/filters, black text only with keys and contrast > 4.5:1, axis lines/ticks/units, scale bars, `#ffffff` light background in both light and dark mode), and extracted cards are never restyled.
- [ ] Computed figures are no longer locked to `89 mm` or `183 mm` print widths: `figure_style.Figure` accepts a width matching the card width (e.g. chosen from standard on-screen widths per `card_width` 1–4, or any reasonable positive width/aspect ratio with proportional font sizes) so axis/label text renders at a consistent, readable on-screen size across all four card widths.
- [ ] The card checker (`src/server/card-checker.ts`) and `figure_style.check_svg` validate the updated sizing and font-size proportions cleanly without rejecting valid figures across widths 1–4.
- [ ] `src/server/run-instruction.ts` and `README.md` are updated to describe the 4-column grid and card-matched figure sizing.
- [ ] Unit tests (`test/board-layout.test.ts`, `test/server.test.ts`) and headless Playwright Chromium visual checks cover 4/3/2/1-column packing and readable computed figures across widths 1–4 in light and dark mode.
