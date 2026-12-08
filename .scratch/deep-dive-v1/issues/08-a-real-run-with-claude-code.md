# 08: A real run with Claude Code: extracted cards and insight cards

**What to build:** The first run with a real agent program. On a board of real PDFs, Claude Code reads the sources and writes extracted cards, which are crops of the original pages, and insight cards that rest on them. This ticket writes the first run instruction and the connection to Claude Code, following the note from ticket 01.

**Blocked by:** 01 (First test of driving the three agent programs), 02 (A board filled by a fake agent program)

**Status:** ready

**Implement with:** `implement`

- [ ] The connection to Claude Code offers the four shared operations: list models and effort levels, start a run in a board folder with an instruction, a model and an effort, report progress, and stop.
- [ ] Every run starts a fresh session that reads the board's memory from the board folder (decision record 0002).
- [ ] Claude Code runs with write access limited to the board folder, with web access, and without asking for approval of each step.
- [ ] The run instruction states the card kinds, the rules for cards, the card record each kind needs, the files to read and the files to write.
- [ ] An extracted card shows a figure, a table or a piece of code as a crop of the original page and is never redrawn. Its card record holds the source, the page and the figure or table number.
- [ ] An insight card shows small versions of the cards it rests on with at most two sentences, and may state that no connection exists. Its card record holds those cards and the reasoning in a few sentences.
- [ ] Every card leads with a picture, has one follow-up question, and has a size chosen by the agent program for its content.
- [ ] The agent program decides how many cards to make from the amount of sources. There is no fixed limit.
- [ ] The run writes the card order from most important to least important and the first interest profile.
- [ ] The full card checker is in place: a card is shown only if it has a card record, leads with a picture, and, for an extracted card, points at a page that exists in a source.
- [ ] A real-run test, started by hand, runs Claude Code on a tiny board with one short PDF and checks that the run finishes and that every card passes the card checker.
