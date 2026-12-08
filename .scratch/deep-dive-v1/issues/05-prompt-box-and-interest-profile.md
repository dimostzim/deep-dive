# 05: Prompt box and interest profile

**What to build:** A small permanent prompt box at the bottom right, out of the way, with which the user directs the whole board, and a button beside it that opens the interest profile.

**Blocked by:** 04 (What the user sees during a run)

**Status:** ready

**Implement with:** `implement`

- [ ] The prompt box sits at the bottom right of the board and is always there.
- [ ] Sending a prompt writes it to the board's log of interactions and starts a run.
- [ ] A prompt sent during a run waits and starts its own run when the current run ends.
- [ ] A button beside the prompt box opens the interest profile as plain text.
- [ ] The user can edit the interest profile, and the edit is saved to the board folder.
- [ ] When a run rewrites the interest profile, the opened interest profile shows the new text.
- [ ] The main tests cover: a prompt starts a run, a prompt during a run waits, an edit of the interest profile is saved.
