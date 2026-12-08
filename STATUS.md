# Status

Deep Dive v1 is being built from the spec in `.scratch/deep-dive-v1/spec.md` and the 15 tickets in `.scratch/deep-dive-v1/issues/`.

## How the build is run

The user's thread orchestrates. It was asked for on 2026-12-08.

1. Every ticket whose blockers are done gets one implementing subagent: Claude Opus 5.5, effort high, in its own worktree on branch `ticket/NN-<slug>`.
2. When the implementing subagent reports the ticket finished, two reviewers review it as a duo: Gemini 4 Neon (Antigravity, thought level high) and Claude Fable 5.2 (effort high). They agree on one feedback, which goes back to the implementing subagent.
3. The reviewers review a second time after the fixes, and the implementing subagent fixes again.
4. The orchestrator checks the tests, merges the branch into `main` as one commit, sets the ticket to `done`, and pushes to GitHub.
5. When all tickets are done, the same two reviewer models review the whole repository as a duo, for up to 3 rounds.

## Tickets

| Ticket | Blocked by | State |
| --- | --- | --- |
| 01 First test of driving the three agent programs | none | not started |
| 02 A board filled by a fake agent program | none | not started |
| 03 Thumbs up, thumbs down and pin | 02 | blocked |
| 04 What the user sees during a run | 02 | blocked |
| 05 Prompt box and interest profile | 04 | blocked |
| 06 Enlarged card | 05 | blocked |
| 07 Adding sources to an existing board | 04 | blocked |
| 08 A real run with Claude Code | 01, 02 | blocked |
| 09 Computed cards and the board's conda environment | 08 | blocked |
| 10 Suggestion cards | 09 | blocked |
| 11 Later runs follow the interest profile | 03, 05, 08 | blocked |
| 12 Picker, with Codex as the second agent program | 01, 08 | blocked |
| 13 Antigravity as the third agent program | 12 | blocked |
| 14 Figure style in computed cards | 09 | blocked |
| 15 The done test | 03 to 14, and the user's 5 papers and one data table | blocked |

## Decisions

- The GitHub repository is `dimostzim/deep-dive`, private. The user chose this on 2026-12-08.
- The spec and tickets are committed, so every worktree holds them. The user chose this on 2026-12-08.
- Each ticket is built on its own branch in its own worktree and reaches `main` as one commit. Reason: several tickets are built at the same time, and separate worktrees keep their unfinished work apart.
- No pull requests are opened. Reason: the user asked for commits and pushes, not for pull requests.
- The implementing subagents skip the `code-review` step of the `implement` skill. Reason: the user set the review to be the duo of two reviewers.
- The duo for round 2 of a ticket uses the same two reviewer threads as round 1. Reason: the reviewers already hold the context of round 1.

## Waiting on the user

- Ticket 15 needs 5 papers and one data table chosen by the user.
