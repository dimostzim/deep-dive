# 14: Figure style in computed cards

**What to build:** Every figure that the agent program draws follows the Nature figure specifications (https://research-figure-guide.nature.com/figures/preparing-figures-our-specifications/ and its page on building figure panels), so that the board reads as one thing and the figures are close to publishable.

**Blocked by:** 09 (Computed cards and the board's Python environment)

**Status:** ready

**Implement with:** `implement`

- [ ] The run instruction carries the figure rules, and a shared figure style is available in the board's Python environment so that the agent program does not restate the rules in every analysis.
- [ ] Text is sans-serif, in Arial or Helvetica, 5 to 7 pt. Panel labels are 8 pt, bold, upright and lowercase (a, b, c).
- [ ] Colours come from the palette of Wong (2011): black #000000, orange #e69f00, sky blue #56b4e9, bluish green #009e73, yellow #f0e442, blue #0072b2, vermillion #d55e00, reddish purple #cc79a7.
- [ ] No red and green combinations and no rainbow scales.
- [ ] No background gridlines, drop shadows, patterns or decorative elements. Groups are separated by solid colours.
- [ ] Axis lines and tick marks are present, and axis labels carry the unit in parentheses.
- [ ] No coloured text. Keys are used instead, and text contrast is above 4.5:1.
- [ ] Images carry scale bars, never magnification factors.
- [ ] A figure is laid out at 89 mm or 183 mm wide and at most 170 mm high, and is scaled as a whole to the card.
- [ ] The figure rules set the style of a figure, not the size of a card: a card can have any width in columns and any height that fits its content.
- [ ] The cards fill the width of the board like a pinboard: on a board with three columns, no column of a row stays empty while a card further down fits into it, and a run does not make every card the same width. A card may stand a little higher than its place in the card order when it fills a gap. Pinned cards still stay on top.
- [ ] A figure is drawn on a light background in both light and dark mode, as the crops in extracted cards are.
- [ ] An extracted card is never restyled.
- [ ] The card checker rejects a computed card whose figure does not use the shared figure style.
