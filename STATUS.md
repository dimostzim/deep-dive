# Status

Deep Dive v1 is being built from the spec in `.scratch/deep-dive-v1/spec.md` and the 15 tickets in `.scratch/deep-dive-v1/issues/`.

## How the build is run

The user's thread orchestrates. It was asked for on 2026-12-08.

1. Every ticket whose blockers are done gets one implementing subagent: Claude Opus 5.5, effort high, in its own worktree on branch `ticket/NN-<slug>`.
2. When the implementing subagent reports the ticket finished, two reviewers review it as a duo: Gemini 4 Neon (Antigravity, thought level high) and Claude Fable 5.2 (effort high). They agree on one feedback, which goes back to the implementing subagent.
3. The reviewers review a second time after the fixes, and the implementing subagent fixes again.
4. The orchestrator checks the tests, merges the branch into `main` as one commit, sets the ticket to `done`, and pushes to GitHub.
5. When all tickets are done, the same two reviewer models review the whole repository as a duo, for up to 3 rounds.

## Claude's 5-hour usage limit

The user asked on 2026-12-08 to stop all agents when about 3% of Claude's 5-hour session limit is left, and to continue after the limit resets.

- Read the limit, at no cost: `bash /private/tmp/claude-501/-Users-nucleotaid-Projects-deep-dive/13a0ea09-254e-43f1-87ed-6e90e52ea1ac/scratchpad/claude-session-used.sh` prints the percentage used and the reset time. If the script is gone, the command inside it is `claude --safe-mode -p "/usage" --output-format json`.
- A background watcher (`watch-claude-session.sh 94 30` in the same folder: threshold 94% used, checked every 30 seconds) wakes the orchestrator at 94% used, so that the agents are stopped with 3 to 5% left (the user asked for this margin on 2026-12-09; before that the threshold was 92). It lasts at most 2 hours and must be started again after that. Last started at 09:42 on 2026-12-09. After a stop, start it again as `watch-claude-session.sh 101 60`: it then ends with `USAGE-RESET` when the limit has reset, which wakes the orchestrator.
- At 94% used: cancel every running implementing subagent with `task_cancel`, interrupt every running reviewer thread, write here which tickets were stopped at which step, and set a wake-up for a few minutes after the reset time.
- After the reset: send each stopped thread its last instruction again, and start the watcher again.
- Fourth stop: 13:05 on 2026-12-09 at 93% used. Third stop: 09:52 on 2026-12-09 at 94% used. First stop: 22:31 on 2026-12-08 at 94% used; work continued at 00:46 on 2026-12-09 after the reset. Second pause: 01:58 on 2026-12-09 at 88% used; work continued at 08:44 (the wake-up set for 05:46 failed). The current window resets at 10:59 on 2026-12-09.

## Stopped for the usage limit (fourth stop)

At 13:05 on 2026-12-09 Claude's 5-hour limit stood at 93% used (the watcher had just reached its 2-hour end, and the orchestrator read the usage itself), and the orchestrator cancelled the two working subagents. No reviewer thread was running. The limit resets at 15:59. Two things wake the orchestrator: a background wait that ends at about 15:00 (after it, start a second wait that ends when the usage has dropped: `watch-claude-session.sh 101 60`, which ends with `USAGE-RESET`), and a scheduled task at 16:05. The Gemini watcher is stopped during the pause; Gemini stood at 10% of the week and 15% of the five hours left (the five-hour limit resets at 14:20).

Where each one stopped (all work is committed on its branch, no uncommitted files):

| Ticket | Stopped in | Branch head at the stop | Instruction to send again |
| --- | --- | --- | --- |
| 09 | the fixes of review round 2 (9 must-fix, 5 optional); by its commits most are done, the two real runs and the report are still owed | `160f2a4` | continue the fixes of `/Users/nucleotaid/deep-dive-review-fable/reports/ticket-09-round-2-report.md`; then one real run of Codex (GPT-6-Luna, low) and one of Claude Code (Haiku, low); rebase onto `main`; report |
| 13 | the fixes of review round 1 (6 must-fix, 2 optional); by its commits all are done, its 50-fold test loop was running, the report is still owed | `1e5b22d` | finish the checks of `/Users/nucleotaid/deep-dive-review-fable/reports/ticket-13-round-1-report.md`; rebase onto `main`; report |

After the reset, in this order: read the usage; send each of the two threads "continue" with the line above (`t3_thread_send`, mode auto, to the implementing subagent threads listed under "Threads"); watch the usage (a background wait that ends by itself, since a watcher at its 2-hour end is not to be started again as it was: use waits of under 2 hours that end at 94% used). Then, as each reports: ticket 09 goes to round 3 with its two reviewer threads (Neon and Fable; start `watch-gemini.sh 4 60` for the time Neon works, and if Neon has no quota, a new duo of GPT-6.2-Astra and Fable); ticket 13 goes to round 2 with its two reviewer threads (GPT-6.2-Astra and Fable). After the last round of each: the last fixes, the merge as one commit, the ticket set to done, commit and push. Tickets 10 and 14 start when 09 is merged. Whichever of 09 and 13 is merged second rebases and adds its line for the package cache folder.

## Tickets

| Ticket | Blocked by | State |
| --- | --- | --- |
| 01 First test of driving the three agent programs | none | done, merged into `main` on 2026-12-09 after two review rounds; the note is `spikes/agent-programs/NOTE.md` |
| 02 A board filled by a fake agent program | none | done, merged into `main` on 2026-12-08 after two review rounds |
| 03 Thumbs up, thumbs down and pin | 02 | done, merged into `main` on 2026-12-08 after two review rounds |
| 04 What the user sees during a run | 02 | done, merged into `main` on 2026-12-08 after two review rounds |
| 05 Prompt box and interest profile | 04 | done, merged into `main` on 2026-12-09 after two review rounds |
| 06 Enlarged card | 05 | done, merged into `main` on 2026-12-09 after two review rounds; the PDF viewer window and `inert` in Electron were never run in the real app |
| Follow-up to 06 and 08: hide a card that keeps taking the keyboard focus; caption of an extracted card | 06, 08 | done, in `main` on 2026-12-09 as two commits (`bbeab5e`, `81f54ca`) after one review round with nothing to fix; the orchestrator applied the reviewers' 5 small optional findings in a third commit, of which one (the focus leaves a card closed with Escape) is not yet checked in a browser |
| 07 Adding sources to an existing board | 04 | done, merged into `main` on 2026-12-09 after two review rounds; the file chooser and a real drag from Finder were never run in the real app |
| 08 A real run with Claude Code | 01, 02 | done, merged into `main` on 2026-12-09 after two review rounds; 5 real runs of Claude Code were used; quitting on a signal and finding `pdftoppm` from the Finder were never run in the real app |
| 09 Computed cards and the board's Python environment (uv; was conda) | 08 | review round 2 gave 9 must-fix and 5 optional findings, most in the uv parts (report in `/Users/nucleotaid/deep-dive-review-fable/reports/ticket-09-round-2-report.md`), sent to the implementing subagent at 12:37 on 2026-12-09 (task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Athread-send%3Adeepdive-ticket-09-r2-feedback`); then round 3 with the same two reviewer threads (Neon and Fable; one Neon round cost about 5% of the Gemini week, 10% was left at 12:35); worktree `/Users/nucleotaid/.t3/worktrees/deep-dive/t3-5e93c5fa-55462340f086abd3` |
| 10 Suggestion cards | 09 | blocked |
| 11 Later runs follow the interest profile | 03, 05, 08 | done, merged into `main` on 2026-12-09 after two review rounds (163 tests); 9 real runs of Claude Code by the subagent and 3 by the reviewers; a real change of a card's width and a real added source were each seen once, by the reviewers |
| 12 Picker, with Codex as the second agent program | 01, 08 | done, merged into `main` on 2026-12-09 after two review rounds (204 tests); 2 real runs of Codex and 1 of Claude Code by the subagent, 2 real runs of Codex by the reviewers; a stop during a shell command of a real Codex was never made, and nothing was checked in the real app |
| 13 Antigravity as the third agent program | 12 | review round 1 (GPT-6.2-Astra and Fable) gave 6 must-fix and 2 optional findings (report in `/Users/nucleotaid/deep-dive-review-fable/reports/ticket-13-round-1-report.md`), sent to the implementing subagent at 12:46 on 2026-12-09 (task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Athread-send%3Adeepdive-ticket-13-r1-feedback`); then round 2 with the same two reviewer threads; the reviewers made 1 real run of Antigravity (web access, write limits and a real Stop checked on 1.5.27); worktree `/Users/nucleotaid/.t3/worktrees/deep-dive/t3-4e83e5dc-b49a1a0de475b4de` |
| 14 Figure style in computed cards, and cards that fill the board | 09 | blocked |
| 15 The done test | 03 to 14 | blocked |
| 16 Long analyses in the background | 15 | blocked; added on 2026-12-09 at the user's wish, built after the done test |

## Threads

- Orchestrator (the user's thread): `0d2ccb03-3520-41f1-bc5f-719704c6b5bc`
- Ticket 01, implementing subagent: task `node:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-01-impl`
- Ticket 02, implementing subagent: task `node:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-02-impl`
- Ticket 02, reviewers: Neon `thread:mcp:f5e35edb-2f46-4f8c-b736-0c6b587a11dc:deepdive-ticket-02-duo-r1:0`, Fable `thread:mcp:f5e35edb-2f46-4f8c-b736-0c6b587a11dc:deepdive-ticket-02-duo-r1:1`
- Ticket 02, implementing subagent thread: `thread:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-02-impl`
- Ticket 01, reviewers: Neon `thread:mcp:fc76427a-769d-4b59-991d-9c47666232e3:deepdive-ticket-01-duo-r1:0`, Fable `thread:mcp:fc76427a-769d-4b59-991d-9c47666232e3:deepdive-ticket-01-duo-r1:1`
- Ticket 01, implementing subagent thread: `thread:delegated-task:command%3Amcp%3Ad2882b6b-2794-4d34-9dac-17fd1d51842e%3Adelegate-task%3Adeepdive-ticket-01-impl`
- Ticket 03, implementing subagent thread: `thread:delegated-task:command%3Amcp%3Ae93758b6-680c-4be1-9c78-a3d65d3e74ac%3Adelegate-task%3Adeepdive-ticket-03-impl`
- Ticket 04, implementing subagent thread: `thread:delegated-task:command%3Amcp%3Ae93758b6-680c-4be1-9c78-a3d65d3e74ac%3Adelegate-task%3Adeepdive-ticket-04-impl`
- Ticket 03, reviewers: Neon `thread:mcp:8ff10ad8-c5ed-4540-9c02-fbc3414dbe04:deepdive-ticket-03-duo-r1:0`, Fable `thread:mcp:8ff10ad8-c5ed-4540-9c02-fbc3414dbe04:deepdive-ticket-03-duo-r1:1`
- Ticket 04, reviewers: Neon `thread:mcp:88a7bd28-189a-4794-abb2-db384880d5cc:deepdive-ticket-04-duo-r1:0`, Fable `thread:mcp:88a7bd28-189a-4794-abb2-db384880d5cc:deepdive-ticket-04-duo-r1:1`
- Ticket 05, implementing subagent: task `node:delegated-task:command%3Amcp%3A98ab1315-bf38-4ed4-84eb-5a39b0f8a211%3Adelegate-task%3Adeepdive-ticket-05-impl`, thread `thread:delegated-task:command%3Amcp%3A98ab1315-bf38-4ed4-84eb-5a39b0f8a211%3Adelegate-task%3Adeepdive-ticket-05-impl`
- Ticket 07, implementing subagent: task `node:delegated-task:command%3Amcp%3A98ab1315-bf38-4ed4-84eb-5a39b0f8a211%3Adelegate-task%3Adeepdive-ticket-07-impl`, thread `thread:delegated-task:command%3Amcp%3A98ab1315-bf38-4ed4-84eb-5a39b0f8a211%3Adelegate-task%3Adeepdive-ticket-07-impl`
- Ticket 05, reviewers: Neon `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-05-duo-r1:0`, Fable `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-05-duo-r1:1`
- Ticket 07, reviewers: Neon `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-07-duo-r1:0`, Fable `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-07-duo-r1:1`
- Ticket 08, implementing subagent: task `node:delegated-task:command%3Amcp%3A4dd62294-2be6-4493-87d2-251b9f13a853%3Adelegate-task%3Adeepdive-ticket-08-impl`, thread `thread:delegated-task:command%3Amcp%3A4dd62294-2be6-4493-87d2-251b9f13a853%3Adelegate-task%3Adeepdive-ticket-08-impl`
- Ticket 06, implementing subagent: task `node:delegated-task:command%3Amcp%3A4dd62294-2be6-4493-87d2-251b9f13a853%3Adelegate-task%3Adeepdive-ticket-06-impl`, thread `thread:delegated-task:command%3Amcp%3A4dd62294-2be6-4493-87d2-251b9f13a853%3Adelegate-task%3Adeepdive-ticket-06-impl`
- Ticket 08, reviewers: Neon `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-08-duo-r1:0`, Fable `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-08-duo-r1:1`
- Ticket 06, reviewers: Neon `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-06-duo-r1:0`, Fable `thread:mcp:4dd62294-2be6-4493-87d2-251b9f13a853:deepdive-ticket-06-duo-r1:1`
- Ticket 06, last fixes: task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Athread-send%3Adeepdive-ticket-06-final-fixes` (same thread as above); the round 2 report is kept in `/Users/nucleotaid/deep-dive-review-fable/reports/ticket-06-round-2-report.md`
- Ticket 09, implementing subagent: task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-09-impl`, thread `thread:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-09-impl`
- Ticket 11, implementing subagent: task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-11-impl`, thread `thread:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-11-impl`
- Ticket 12, implementing subagent: task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-12-impl`, thread `thread:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-12-impl`
- Ticket 11, reviewers: Neon `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-11-duo-r1:0`, Fable `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-11-duo-r1:1`
- Ticket 12, reviewers: Neon `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-12-duo-r1:0`, Fable `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-12-duo-r1:1`
- Ticket 09, reviewers: Neon `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-09-duo-r1:0`, Fable `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-09-duo-r1:1`
- Ticket 13, implementing subagent: task `node:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-13-impl`, thread `thread:delegated-task:command%3Amcp%3Af6be9988-da18-432b-930e-fb23419099b3%3Adelegate-task%3Adeepdive-ticket-13-impl`
- Ticket 13, reviewers: GPT-6.2-Astra `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-13-duo-r1:0`, Fable `thread:mcp:f6be9988-da18-432b-930e-fb23419099b3:deepdive-ticket-13-duo-r1:1`
- Models: implementing subagents `claudeAgent` / `claude-opus-5-5` / effort high; reviewers `antigravity` / `gemini-4-neon` / thought_level high and `claudeAgent` / `claude-fable-5-2` / effort high; from 12:30 on 2026-12-09 until the Gemini quota resets on 2026-12-13, the second reviewer of every NEW duo is `codex` / `gpt-6.2-astra` / reasoningEffort high in place of Neon.

## Decisions

- The GitHub repository is `dimostzim/deep-dive`, private. The user chose this on 2026-12-08.
- The spec and tickets are committed, so every worktree holds them. The user chose this on 2026-12-08.
- Each ticket is built on its own branch in its own worktree and reaches `main` as one commit. Reason: several tickets are built at the same time, and separate worktrees keep their unfinished work apart.
- The done test uses the 5 papers and the 2 tables listed below, with the 2 tables in place of the one table first agreed. The user chose this on 2026-12-08.
- Claude Code runs keep `--safe-mode`, so a run follows only the run instruction and not the user's own CLAUDE.md, skills and hooks. Reason: a board must behave the same whatever the user's Claude Code setup is. The ticket 01 subagent recommended this; the orchestrator accepted it on 2026-12-08.
- Antigravity is installed as `agy` in ticket 13 and its path is a setting; T3 Code's own copy is not used. Reason: the path of T3 Code's copy changes when T3 Code updates it. The ticket 01 subagent recommended this; the orchestrator accepted it on 2026-12-08.
- A card is one self-contained file: the app's frame blocks every load from outside the card, so a card carries its plotting code, images and fonts inside its own file, and links in a card lead nowhere until ticket 10 decides what a link does. This came out of the review of ticket 02 on 2026-12-08.
- The two optional findings of ticket 02's review round 2 (stop clicks on `area` links too; commit the lock file that `npm install` writes) were applied by the orchestrator at the merge. Reason: they are two-line changes.
- Antigravity stays in v1 although a file planted in the board folder (`.agents/hooks.json`) makes it run commands outside its sandbox: the app refuses an Antigravity run while such a folder is in the board folder, unless ticket 01 finds a setting that closes it. Both reviewers of ticket 01 recommended this; the orchestrator accepted it on 2026-12-08.
- Runs leave out the user's own setup for all three agent programs, as far as each allows. Both reviewers of ticket 01 recommended this; the orchestrator accepted it on 2026-12-08.
- The form for a new board gets an upload button that opens a file chooser, besides the drop area. The user asked for this on 2026-12-08; it is part of ticket 07, which builds the file chooser for the "+" button.
- In v1 only writes are limited to the board folder; reading outside it is a known limit, written into the spec. Both reviewers of ticket 01 recommended this, and the user agreed on 2026-12-08.
- A thumbs up can be taken back with a second click, which writes a line to the log of interactions. Both reviewers of ticket 03 recommended this; the orchestrator accepted it on 2026-12-08 and had it built in ticket 03 instead of a follow-up ticket.
- Agents that start the app to check their work give it its own data folder, so the user's settings file is not touched. Reason: the reviewers of ticket 03 found that file written during the evening's checks.
- No agent starts the Electron app, clicks, types, moves the pointer or takes screenshots on the desktop; the window is checked by starting the server alone and loading its page in a headless browser. (Made stricter at 22:10 on 2026-12-08: an Electron window started in the background by the ticket 04 subagent still came to the front for about 5 seconds.) Reason: on 2026-12-08 a click from the ticket 03 subagent landed on the user's screen during a full-screen video.
- Notes from the review of ticket 04 for later tickets: the connection of ticket 08 must make `stop()` end in bounded time, or the app cannot quit; a card file that changes after the card is shown is not loaded again (tickets 08 and 11); the card watcher does not watch `removed-cards.json` (ticket 11); a failed run looks like a finished run until ticket 07 reports the end of a run on the status line.
- Tickets 05 and 07 are built at the same time and both need "start a run, or wait if a run is going". Both are given one contract for it: the run controller has one request for a run per board; during a run it remembers only that one more run is wanted and starts it when the current run ends; what the run is for (the prompt, the new sources) is already in the board folder. Reason: one shared rule avoids two different waiting mechanisms that would have to be merged.
- Claude Code's shell keeps write access to `/private/tmp/claude-501` in v1, which is stated as a limit. Reason: closing it makes every shell command end with exit code 1, which would break computed cards. The ticket 01 subagent recommended this; the orchestrator accepted it on 2026-12-08.
- Codex still loads the user's `~/.codex/AGENTS.md` and skills in a run; this is a known limit of v1. Reason: the only way around it handles the user's credential file. The ticket 01 subagent recommended this; the orchestrator accepted it on 2026-12-08.
- Known limit from ticket 01: a process that the agent program starts in a session of its own survives "Stop" in all three agent programs.
- A run reports the sources it could not read by writing `unread-sources.json` in the board folder, which the run instruction names; the shared interface to an agent program stays at four operations. A run that starts as the waiting run keeps what the run before it said about unread sources. Both reviewers of ticket 07 asked for this; the orchestrator accepted it on 2026-12-09 and told ticket 08.
- The interest profile cannot be saved while a run is going; the edit stays in the box until the run has ended. Reason: a run reads the interest profile at its start and writes it at its end, so a save in between would be lost without notice. Both reviewers of ticket 05 asked for this on 2026-12-09.
- Tickets 06 and 08 are built at the same time and both define fields of the card record (06 what the window reads, 08 what a real agent program is told to write). Both are told to keep the names plain and close to the spec; whichever is merged second adapts to the first.
- Defaults chosen in ticket 08 by its subagent: Claude Code's Sonnet at effort medium as the default model until the picker exists; poppler (`brew install poppler`) for rendering PDF pages. The orchestrator let these stand on 2026-12-09.
- The cards fill the width of the board like a pinboard, and cards can have different sizes; the Nature figure rules set the style of a figure, not the size of a card. The user decided this on 2026-12-09 (the first real board had every card two columns wide, with a third of the board empty). It is built in ticket 14, which got two criteria for it.
- A card on the board that keeps taking the keyboard focus is no longer shown (a notice stands in its place). The user asked for this fix on 2026-12-09; it is built as a follow-up to ticket 06.
- An extracted card of a figure or a table carries its caption as text, copied word for word, in the card record; for one panel of a figure with several panels, the part of the caption about that panel. The enlarged card shows it; the board itself stays without the caption text (the orchestrator's choice, to keep the board visual). The crop still leaves the caption out. The user asked for the caption on 2026-12-09; it is built as a follow-up to tickets 06 and 08.
- The folder `~/Library/Application Support/deep-dive` (8.9 MB), written by agents' test starts of the app, was deleted on 2026-12-09 with the user's approval.
- At the end of the build the orchestrator gives the user the exact list of worktrees, local branches and test folders to delete (the user agreed on 2026-12-09 to delete the worktrees and branches of merged tickets, `/Users/nucleotaid/deep-dive-spike-runs` and `/Users/nucleotaid/deep-dive-review-fable`, and to keep `/Users/nucleotaid/deep-dive-real-runs`).
- The fields of the card record are defined once, in `src/shared/card-record.ts` (ticket 06): every card `kind`, `agentProgram`, `model`, `date`, `followUpQuestion`; extracted `source`, `page`, `figure`; computed `code`, `inputFiles`, `packageVersions`; insight `restsOn`, `reasoning`; suggestion `reason`, `link`. Ticket 08's card checker uses the same names and must import from that file at its rebase.
- Where tickets 06 and 08 disagreed, ticket 08's rule holds: a card whose card record lacks a field of its kind is not shown at all, so it cannot be enlarged. The orchestrator set this on 2026-12-09 at ticket 06's rebase.
- The crop of an extracted card does not include the caption of the figure or table. Both reviewers of ticket 08 recommended this; the orchestrator accepted it on 2026-12-09 for the user, who can change it (it is one sentence in the run instruction).
- Notes from the review of ticket 08 for later tickets: ticket 09 must make a computed card lead with an explicit `<svg>` or `<canvas>` (a plotting library that draws into an empty `<div>` fails the card checker) or extend the checker; ticket 10 must let a suggestion card for an analysis have no `link`; ticket 12 should keep the display name Claude Code gives for each model.
- Cards on the board do not react to the pointer until they are enlarged; tooltips and zoom work only in the enlarged card. Reason: the window gets no event for a click inside a card's frame, so any way to keep tooltips on the board lets a card enlarge itself and keep itself enlarged. Both reviewers of ticket 06 recommended this; the orchestrator accepted it on 2026-12-09 for the user.
- The window takes the keyboard focus back from any card frame that is not enlarged (a card could interrupt typing in the prompt box since ticket 02). Both reviewers of ticket 06 suggested a follow-up; the orchestrator had it built in ticket 06.
- Defaults and choices made in ticket 12 by its subagent, which the orchestrator let stand on 2026-12-09 pending the review: Codex's default is GPT-6.2-Sol at effort medium; a Codex run is refused while `.agents` is in the board folder; the choice per board is kept in `agent-program-choice.json`. Note for ticket 09 from ticket 12: Codex's `$TMPDIR` and `/tmp` are not writable in its sandbox.
- The board's environment is made with uv instead of conda, with one package cache of the app shared by all boards; a run may write to the board folder and to that cache folder. The user decided this on 2026-12-09 at 09:45, on the orchestrator's recommendation (measured on this Mac: 4.5 s for the first environment with Python against 12 to 19 s with conda, 0.15 s when the packages are already in the cache). What is given up: uv installs Python packages only, no R and no command-line tools. It loosens the rule "a run writes only inside the board folder" by one folder. Ticket 09's subagent makes the switch while review round 1 runs; the reviewers were told to leave the conda parts.
- Choices made in ticket 09 by its subagent, which the orchestrator let stand on 2026-12-09 pending the review: the agent program creates the board's conda environment through a script the app writes into the board folder (`conda/conda`); packages come from conda-forge only; a run fails at its start when conda is not found, also on a board with only PDFs; a computed card draws an inline `<svg>` without a plotting library; on a conflict between packages the environment is created again with only the packages the computed cards on the board list.
- Long analyses in the background (the user's idea of 2026-12-09, agreed the same day): a long analysis started from a suggestion card works outside any run, up to 3 analyses of one board at the same time, while the board keeps one run at a time; the state is shown on the card; a counter at the top right leads to those cards, and there is no list (the user chose the counter). It is ticket 16, built after the done test; spec stories 67 to 69.
- A new board starts with the choice made last in the picker on any board; when the user has never chosen, or that agent program is unavailable, with the first agent program that is available. The form for a new board gets no picker. The reviewers of ticket 12 put this to the user (Fable recommended this option, Neon a picker in the form or this option with the fall-back); the user was away, so the orchestrator took the option both accept on 2026-12-09. To report to the user.
- Notes from the review of ticket 12 for ticket 09: zsh here-documents fail in every Codex run (`/tmp` is closed in its sandbox), and a shell command that outlives a run must be killed at the end of the run.
- An enlarged card that takes the keyboard focus is not stopped and can catch keys typed into its own prompt box; it gets the notice within about a second after it is closed. Both reviewers recommended accepting this; the orchestrator accepted it on 2026-12-09.
- When no uv is found on the machine, the app installs uv itself: it downloads one pinned version from uv's official releases, checks it against a pinned SHA-256, and keeps it in the app's data folder. The user proposed this on 2026-12-09; it is built in ticket 09. It settles the question on which the reviewers of ticket 09 disagreed (a board with only PDFs when uv is missing): every run needs uv, and uv is missing only when it can be neither found nor downloaded.
- Codex's connection opens the shared package cache folder with `sandbox_workspace_write.writable_roots` (tested by ticket 12's subagent with `codex sandbox`); it is added to the connection by whichever of tickets 09 and 12 is merged second.
- Choices made in ticket 11 by its subagent and confirmed by the review: "the same card" as a removed card means the same figure, table or piece of code of the same source, or the same conclusion; a card brought back carries "New"; a run asks for a card back through `cards-to-bring-back.json`, and only the app writes `removed-cards.json`; `last-finished-run.json` records the lines of the log and the sources at the start of the last finished run; the interest profile states subjects and questions in about ten lines, and what to leave out only when the user said so.
- Antigravity's command-line agent was installed on the Mac as `agy` (version 1.5.27) by the orchestrator on 2026-12-09 with `brew install --cask antigravity-cli`, under the user's rule to install missing software with brew. It uses the user's own sign-in in `~/.gemini`. Real runs of Antigravity are kept to 5 in ticket 13, at least 2 minutes apart, because a burst of runs set off the account check on 2026-12-08.
- Limits found in ticket 09's switch to uv, for the reviewers and the user: a board name with a double quote breaks every Codex run (a defect of Codex 0.172.0's sandbox profile); nothing trims the shared package cache in v1; the app pins uv 0.11.16 and Python 3.12 for every board.
- The Gemini quota that the Neon reviewer runs on was nearly used up on 2026-12-09 at 12:25 (weekly limit 11% left, reset on 2026-12-13 at 02:18; one Neon review round costs several percent). The user agreed at 12:30 to the orchestrator's recommendation: until the reset, the second reviewer beside Fable is the newest GPT model on Codex at high effort, which is GPT-6.2-Astra (Codex's own description: its most capable model). The Neon quota that is left goes to ticket 09, whose round 2 Neon had already started; if Neon runs out there, GPT-6.2-Astra takes its place in a new duo for that ticket. Read the Gemini limits with `agy usage` (no model call).
- Claude Code also gets a short note in the picker, since its shell can also write to `/private/tmp/claude-<uid>`. Ticket 13's subagent recommended it; the user agreed on 2026-12-09. It is built with the review fixes of ticket 13.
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

- Asked at 12:33 on 2026-12-09, after the user asked why Deep Dive does not install and sign in as T3 Code does and said the app should run on Linux eventually (not blocking; nothing is built for these until the user answers):
  1. Install and sign-in buttons in the picker, modelled on T3 Code (the vendor's official install script; the program's own login; no credentials stored)? The orchestrator recommends yes, as a new ticket 17 after the done test.
  2. Linux? The orchestrator recommends a new ticket 18 after ticket 17, and asking the whole-project review to list every Mac-only spot.
  3. Run the agent programs as T3 Code does, with sessions kept open (Claude's SDK, `codex app-server`, `agy acp`)? The orchestrator recommends no for now.
  What T3 Code does, read from its source on 2026-12-09: it uses `claude`, `codex` and `agy` from the PATH; when one is missing its Setup runs the vendor's install script (for Antigravity also its own download, checked against a SHA-512 from a manifest); sign-in is checked with `claude auth status --json`, a short-lived `codex app-server` (`account/read`), or an ACP session, and started with `claude auth login`, `account/login/start`, or `agy acp --login`; models come from a bundled manifest plus what each program reports.
- The user also asked why GPT-6.2-Astra reviews ticket 13 while Neon still has quota; the orchestrator explained and continues with Neon on ticket 09 and Astra on new reviews unless the user says otherwise.



- Not blocking: things that can only be checked by a person in the real app, because agents may not start it. Start it with `npm start -- --boards-folder=/Users/nucleotaid/deep-dive-test-boards` in `/Users/nucleotaid/Projects/deep-dive`.
  - From ticket 07 (in `main`): choose a file with "+" on a board; choose a file with "Upload files" in the new-board form; drag a file from Finder straight onto a card (the cover should come up and the drop should add the source).
  - From ticket 06 (in `main`): a card on the board should not react to the pointer until it is enlarged; the button "Open at page N" on an extracted card should open the PDF in a viewer window at that page, and a link inside the PDF should lead nowhere.
  - From the follow-up (in `main`): a card that keeps taking the keyboard focus should be replaced by its notice in the real app too.
  - Also never run in the real app: the top bar as the part to drag the window by; closing the window during a run; whether a run started from the Finder finds `pdftoppm`.
