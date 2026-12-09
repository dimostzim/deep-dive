# 10: Suggestion cards

**What to build:** The agent program proposes things that are not yet on the board: a paper to add as a source, or an analysis to run. Quick analyses are run without asking.

**Blocked by:** 09 (Computed cards and the board's Python environment)

**Status:** ready

**Implement with:** `implement`

- [ ] The agent program may search the web during a run.
- [ ] A suggestion card for a paper shows the reason and the link, and shows the paper's key figure when one can be fetched.
- [ ] Its "Add as source" button downloads an open-access PDF into the board folder as a source, or asks the user for the file when none can be downloaded. Either way the new source starts a run.
- [ ] A suggestion card for an analysis shows the reason and a "Run" button. Pressing it starts a run that does the analysis and makes a computed card.
- [ ] An analysis that the agent program expects to finish in under 10 minutes using only files in the board folder is run without asking and becomes a computed card.
- [ ] The agent program decides how many suggestion cards to make. There is no fixed limit, and the run instruction tells it not to overwhelm the user.
- [ ] The card record of a suggestion card holds the reason and the link.
- [ ] The main tests cover "Add as source" and "Run" with the fake agent program.
