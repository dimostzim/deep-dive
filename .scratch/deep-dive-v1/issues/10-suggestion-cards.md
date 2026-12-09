# 10: Suggestion cards

**What to build:** The agent program proposes things that are not yet on the board: a paper to add as a source, or an analysis to run. Quick analyses are run without asking.

**Blocked by:** 09 (Computed cards and the board's Python environment)

**Status:** done

**Implement with:** `implement`

- [x] The agent program may search the web during a run.
- [x] A suggestion card for a paper shows the reason and the link, and shows the paper's key figure when one can be fetched.
- [x] Its "Add as source" button downloads an open-access PDF into the board folder as a source, or asks the user for the file when none can be downloaded. Either way the new source starts a run.
- [x] A suggestion card for an analysis shows the reason and a "Run" button. Pressing it starts a run that does the analysis and makes a computed card.
- [x] An analysis that the agent program expects to finish in under 10 minutes using only files in the board folder is run without asking and becomes a computed card.
- [x] The agent program decides how many suggestion cards to make. There is no fixed limit, and the run instruction tells it not to overwhelm the user.
- [x] The card record of a suggestion card holds the reason and the link.
- [x] The main tests cover "Add as source" and "Run" with the fake agent program.
