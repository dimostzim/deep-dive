# 16: Long analyses in the background

**What to build:** A long analysis started from a suggestion card works in the background, outside any run, so that the board keeps answering prompts while it works. Several analyses of one board can work at the same time. The state of each analysis is shown on its card, and a counter at the top right leads to those cards.

**Blocked by:** 10 (Suggestion cards), 14 (Figure style in computed cards)

**Status:** ready

**Implement with:** `implement`

- [ ] Pressing "Run" on a suggestion card for an analysis starts the analysis in the background instead of starting a run. The app runs the analysis code in the board's Python environment.
- [ ] A run can start and finish while an analysis works. The board still has one run at a time.
- [ ] Up to 3 analyses of one board work at the same time. A further analysis waits and starts when one of them ends.
- [ ] The suggestion card carries the state of its analysis as a label: "Not started", "Waiting", "Running" with the elapsed time, "Failed".
- [ ] When an analysis ends, a run turns its result into a computed card, which takes the place of the suggestion card and carries the label "New". A failed analysis makes no card, is written to the log in the board folder, and the suggestion card shows "Failed" with the reason.
- [ ] While at least one analysis works or waits, a counter at the top right shows how many ("2 analyses running"). A click on it scrolls the board to those cards. There is no list of analyses besides the board.
- [ ] A working analysis can be stopped from its card.
- [ ] An analysis may write only inside the board folder and to the app's package cache folder, as a run may.
- [ ] Closing the app stops the working analyses; their cards show "Not started" again when the board is opened.
- [ ] The main tests cover, with the fake agent program: an analysis that works while a run starts and ends; a fourth analysis that waits; a failed analysis; a stopped analysis.
