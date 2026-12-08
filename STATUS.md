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
| 01 First test of driving the three agent programs | none | built (head `119dbbd`), in review round 1 of 2; Codex run checks wait for its usage limit to lift at 22:21 on 2026-12-08; worktree `/Users/nucleotaid/.t3/worktrees/deep-dive/t3-434ed8ce-456694c7b1bd02d7` |
| 02 A board filled by a fake agent program | none | done, merged into `main` on 2026-12-08 after two review rounds |
| 03 Thumbs up, thumbs down and pin | 02 | being built since 2026-12-08, branch `ticket/03-thumbs-up-thumbs-down-and-pin` |
| 04 What the user sees during a run | 02 | being built since 2026-12-08, branch `ticket/04-what-the-user-sees-during-a-run` |
| 05 Prompt box and interest profile | 04 | blocked |
| 06 Enlarged card | 05 | blocked |
| 07 Adding sources to an existing board | 04 | blocked |
| 08 A real run with Claude Code | 01, 02 | blocked by 01 |
| 09 Computed cards and the board's conda environment | 08 | blocked |
| 10 Suggestion cards | 09 | blocked |
| 11 Later runs follow the interest profile | 03, 05, 08 | blocked |
| 12 Picker, with Codex as the second agent program | 01, 08 | blocked |
| 13 Antigravity as the third agent program | 12 | blocked |
| 14 Figure style in computed cards | 09 | blocked |
| 15 The done test | 03 to 14 | blocked |

## Threads

- Orchestrator (the user's thread): `0d2ccb03-3520-41f1-bc5f-719704c6b5bc`
- Ticket 01, implementing subagent: task `node:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-01-impl`
- Ticket 02, implementing subagent: task `node:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-02-impl`
- Ticket 02, reviewers: Neon `thread:mcp:f5e35edb-2f46-4f8c-b736-0c6b587a11dc:deepdive-ticket-02-duo-r1:0`, Fable `thread:mcp:f5e35edb-2f46-4f8c-b736-0c6b587a11dc:deepdive-ticket-02-duo-r1:1`
- Ticket 02, implementing subagent thread: `thread:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-02-impl`
- Ticket 01, reviewers: Neon `thread:mcp:fc76427a-769d-4b59-991d-9c47666232e3:deepdive-ticket-01-duo-r1:0`, Fable `thread:mcp:fc76427a-769d-4b59-991d-9c47666232e3:deepdive-ticket-01-duo-r1:1`
- Ticket 01, implementing subagent thread: `thread:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-01-impl`
- Models: implementing subagents `claudeAgent` / `claude-opus-5-5` / effort high; reviewers `antigravity` / `gemini-4-neon` / thought_level high and `claudeAgent` / `claude-fable-5-2` / effort high.

## Decisions

- The GitHub repository is `dimostzim/deep-dive`, private. The user chose this on 2026-12-08.
- The spec and tickets are committed, so every worktree holds them. The user chose this on 2026-12-08.
- Each ticket is built on its own branch in its own worktree and reaches `main` as one commit. Reason: several tickets are built at the same time, and separate worktrees keep their unfinished work apart.
- The done test uses the 5 papers and the 2 tables listed below, with the 2 tables in place of the one table first agreed. The user chose this on 2026-12-08.
- Claude Code runs keep `--safe-mode`, so a run follows only the run instruction and not the user's own CLAUDE.md, skills and hooks. Reason: a board must behave the same whatever the user's Claude Code setup is. The ticket 01 subagent recommended this; the orchestrator accepted it on 2026-12-08.
- Antigravity is installed as `agy` in ticket 13 and its path is a setting; T3 Code's own copy is not used. Reason: the path of T3 Code's copy changes when T3 Code updates it. The ticket 01 subagent recommended this; the orchestrator accepted it on 2026-12-08.
- A card is one self-contained file: the app's frame blocks every load from outside the card, so a card carries its plotting code, images and fonts inside its own file, and links in a card lead nowhere until ticket 10 decides what a link does. This came out of the review of ticket 02 on 2026-12-08.
- The two optional findings of ticket 02's review round 2 (stop clicks on `area` links too; commit the lock file that `npm install` writes) were applied by the orchestrator at the merge. Reason: they are two-line changes.
- No pull requests are opened. Reason: the user asked for commits and pushes, not for pull requests.
- The implementing subagents skip the `code-review` step of the `implement` skill. Reason: the user set the review to be the duo of two reviewers.
- The duo for round 2 of a ticket uses the same two reviewer threads as round 1. Reason: the reviewers already hold the context of round 1.

## Sources for the done test (ticket 15)

The user chose these on 2026-12-08. They stay in `/Users/nucleotaid/Desktop` and are not copied into the repository.

- `btaf233.pdf` (miRBench, Bioinformatics 2025)
- `btag410.pdf` (miRBind2, Bioinformatics 2026)
- `ncrna-12-00040.pdf` (From Binding Sites to Target Genes, Perspective)
- `nihms-1065638.pdf` (McGeary et al., Science 2019)
- `2026.09.08.750126v2.full.pdf` (PHACTn, bioRxiv preprint)
- `AGO2_CLASH_Hejret2023_train.tsv` (8,140 rows)
- `AGO2_CLASH_Hejret2023_test.tsv` (1,018 rows)

## Waiting on the user

- Nothing. The Antigravity account check that stopped the Neon reviewers from 21:02 on 2026-12-08 was cleared by the user at about 21:25; both Neon reviewers were restarted.
