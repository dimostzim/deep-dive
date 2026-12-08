# 04: What the user sees during a run

**What to build:** A run is visible while it is going. Cards appear one by one as they are finished, a status line says what the agent program is doing, and the user can stop the run or start one without typing.

**Blocked by:** 02 (A board filled by a fake agent program)

**Status:** ready

**Implement with:** `implement`

- [ ] During a run, each card appears on the board when its card file and card record are complete, not at the end of the run.
- [ ] A status line shows what the agent program reports it is doing, and the elapsed time.
- [ ] A "Stop" button ends the run. The cards finished before the stop stay, and the board is readable afterwards.
- [ ] A run has no time limit.
- [ ] An "Update board" button starts a run without a prompt.
- [ ] Cards made in the last run carry a "New" label, and the label is gone from them after the next run.
- [ ] Thumbs and pins given during a run are recorded at once.
- [ ] The fake agent program can write its cards with pauses and can report progress, so that the main tests cover: cards one by one, stopping, and the "New" label.
