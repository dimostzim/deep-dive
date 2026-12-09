# 23: Full-screen enlarged cards, auto-growing prompt box, and focused multi-panel figures

**What to build:** Make enlarged cards expand to use the full available screen (with a clean non-overlapping header strip above the figure so action buttons never cover plot text), replace single-line card/composer prompt inputs with an auto-growing multi-line textarea (no horizontal scrolling), and fix multi-panel cramming in both insight cards and extracted paper figures.

**Blocked by:** 20, 21

**Status:** ready

**Implement with:** `implement`

- [ ] Clicking any card opens the enlarged card modal using nearly the full viewport (`width: min(1600px, calc(100vw - 32px))` and `max-height: calc(100vh - 32px)`), regardless of whether the card's board tile width is 1, 2, 3, or 4, so figures, multi-panel crops, and tables are large and easy to read on click.
- [ ] In the enlarged card modal, place the card actions (`Thumbs up`, `Thumbs down`, `Pin`, `Close`) in a clean header bar above the card iframe so they NEVER float over or obscure the top-right corner of the figure.
- [ ] In `PromptForm.tsx` (used in both the enlarged card prompt box and the main board composer), replace the single-line `<input>` with an auto-growing `<textarea>` that expands vertically as the prompt gets longer (capped at a clean max-height with vertical scroll; `Enter` submits, `Shift+Enter` inserts a newline; zero horizontal scrolling).
- [ ] Fix multi-panel cramming in `CARD_STYLE` (`src/server/figure-style.ts`) and `src/server/run-instruction.ts`:
  - Never cram 3–4 multi-panel thumbnails into a 1-column card; `.figure.row` renders cleanly without tiny squashed thumbnails (wrap/stack or scale nicely when enlarged), and the run instruction explicitly requires width `2`, `3`, or `4` whenever a card combines multiple figures/panels.
  - For extracted paper figures, instruct the agent to split dense multi-panel paper figures whose panels address separate concepts (e.g. model diagram A–B vs scatter comparisons C–E vs bar chart F–G) into separate focused extracted cards rather than dumping all of A–G into one huge vertical crop, keeping panels together only when they directly belong to the same single claim.
- [ ] Preserve all existing keyboard shortcuts (Escape closes modal, focus returns cleanly), ARIA roles/labels, 0 iframe reloads, and dark/light Nature `#ffffff` computed figures.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), and headless Playwright Chromium visual checks verify full-screen enlarged cards, non-overlapping modal header buttons, and multi-line auto-growing prompt boxes in dark and light mode.
