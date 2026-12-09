# 09: Computed cards and the board's Python environment

**What to build:** The agent program analyses the data files on a board and shows new results as computed cards. Each board gets its own Python environment, made with uv, inside its board folder, so that the packages of one board cannot break another board or the user's own environments.

**Blocked by:** 08 (A real run with Claude Code: extracted cards and insight cards)

**Status:** ready

**Implement with:** `implement`

- [ ] A board gets its own Python environment, made with uv, inside its board folder, created when the first analysis needs it.
- [ ] The agent program installs missing packages into that environment and into no other.
- [ ] The environment is made with uv. The packages that uv downloads are kept in one cache folder of the app, shared by all boards; a run may write to the board folder and to this cache folder, and nowhere else.
- [ ] Packages that no computed card on the board uses any more are removed from the environment.
- [ ] A computed card shows a new result calculated from data files in the board folder, as an interactive figure with tooltips and zoom where that helps.
- [ ] The card record of a computed card holds the code, the input files and the package versions.
- [ ] A figure from a paper is recreated as a computed card only when its numbers are in a data file in the board folder, never from values read off the picture. The card record of the recreated card points at the original figure.
- [ ] An analysis that fails makes no card and is written to the run's log in the board folder.
- [ ] The real-run test for Claude Code now uses a tiny board with one short PDF and one small table, and checks that at least one computed card passes the card checker.
