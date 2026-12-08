# 12: Picker, with Codex as the second agent program

**What to build:** A picker at the bottom right, out of the way, with which the user chooses the agent program, the model and the effort, modelled on the picker in T3 Code. Codex becomes the second agent program, so a board can move between Claude Code and Codex without losing what it has learned.

**Blocked by:** 01 (First test of driving the three agent programs), 08 (A real run with Claude Code: extracted cards and insight cards)

**Status:** ready

**Implement with:** `implement`

- [ ] The picker sits at the bottom right beside the prompt box and shows the agent program, the model and the effort.
- [ ] The models and effort levels come from the chosen agent program.
- [ ] The choice is kept per board and can be changed before any run.
- [ ] The connection to Codex offers the same four operations as the connection to Claude Code, with write access limited to the board folder, web access, and no approval of each step.
- [ ] A board started with Claude Code continues with Codex in the next run, and the run uses the same interest profile, cards and log.
- [ ] Every card record names the agent program and the model that made the card.
- [ ] An agent program that is not installed or not signed in is shown as unavailable in the picker, with the reason.
- [ ] The real-run test passes for Codex on the tiny board.
