---
status: accepted
---

# Every run starts a fresh session and reads the board's memory from files

A board must keep what it has learned about the user while the user switches between agent programs. We decided that every run starts a fresh session of the chosen agent program, which reads the interest profile, the list of cards and the log of the user's prompts, thumbs and pins from the board folder. The board's memory is therefore in files and not inside one agent program's session, so a board can move from Claude Code to Codex or Antigravity in the middle of its life without losing anything.

## Considered Options

- **One long session per board.** Rejected: the memory would sit inside one agent program's session, could not be carried to another agent program, and could not be read or corrected by the user.

## Consequences

- Each run pays again for reading the board's memory, because nothing is carried over inside a session.
- Anything a later run must know has to be written to the board folder during the run.
