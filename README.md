# Deep Dive

A desktop app for the Mac. The user creates a board and drops sources on it; an agent program installed on the machine reads the sources and fills the board with cards. Terms are defined in [GLOSSARY.md](GLOSSARY.md), and the plan for v1 is in [.scratch/deep-dive-v1/spec.md](.scratch/deep-dive-v1/spec.md).

The app runs Claude Code or Codex as its agent program. The picker at the bottom right, on the left of the prompt box, shows the agent program, the model and the effort level of the board, and opens the list of the agent programs with their models, as each agent program names them, and the effort levels of the chosen model; an agent program that is not installed or not signed in is listed as unavailable, with the reason, and a choice with which a run cannot start is marked with "!" on the button and explained at the top of the list. When the list opens, the focus is on the chosen model; the arrow keys move between the models, Escape closes the list, and so does moving the focus out of the picker. The choice is kept per board and counts from the next run that starts, also when it is changed during a run; the list then names what the run going now uses. A new board starts with the choice made last in the picker, on any board, which is kept in the app's settings file; when the user has never chosen, or the agent program of that choice is unavailable, it starts with the first available agent program, Claude Code before Codex, with its default model and effort level: `sonnet` at `medium` for Claude Code and `gpt-6.2-sol` at `medium` for Codex. When none is available, its first run fails with the reason. A board made before the picker existed runs Claude Code with `sonnet` at `medium` until a choice is made on it. A model chosen in the picker keeps the effort level the board had when the model offers it, and gets its agent program's default effort level otherwise. In a run, the agent program makes extracted cards, which are crops of the pages of the PDF sources, and insight cards, which rest on other cards. For development, the app can run a fake agent program instead, which writes a fixed set of cards one by one, with a short pause after each file, and rewrites the interest profile by adding each prompt from the log of interactions that is not yet a line of it; a prompt sent from an enlarged card becomes the line `<prompt> (about card <card id>)`. Its extracted card is shown only on a board with a source named `paper.pdf`.

## Install, test and start

Needs Node.js 24 or later, which runs the TypeScript tests directly (tested with Node.js 26.7), and poppler, whose `pdftoppm` the agent program uses to render and crop the pages of a PDF and whose `pdfinfo` the app uses to count them. A run needs its agent program installed and signed in: Claude Code as `claude` (tested with Claude Code 2.1.331) or Codex as `codex` (tested with codex-cli 0.172.0).

```
brew install poppler
npm install
npm test
npm start
```

`npm start` builds the app into `dist/` and opens the window. Boards are kept in `~/Deep Dive`; `npm start -- --boards-folder=/path/to/folder` uses another folder, and `npm start -- --fake-agent-program` runs the fake agent program instead of Claude Code and Codex. The app finds `claude`, `codex`, `pdftoppm` and `pdfinfo` on the PATH and in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. The picker finds out whether an agent program is installed and signed in without starting a run and without reading its sign-in files: an agent program whose command is not found is not installed; Claude Code is not signed in when `claude auth status` reports `"loggedIn": false`, and Codex when `codex login status` prints `Not logged in`. A run fails at its start, with the reason, when its agent program is not installed or not signed in, does not offer the chosen model or effort level, or when poppler is not installed. `npm run typecheck` checks the types.

`node scripts/start-server.ts --boards-folder=/path/to/folder` starts the built-in server alone, without the window, and prints its address for a browser (after `npm run build`; add `--fake-agent-program` for the fake agent program).

`npm run real-run-test -- --runs-folder=/path/to/folder` is the real-run test, which is started by hand and is not part of `npm test`: it makes a board from a short PDF with invented content ([test/tiny-paper.ts](test/tiny-paper.ts)) in a new folder inside the given folder, lets Claude Code fill it, and checks that the run finishes, that every card it wrote passes the card checker and that every card record names the agent program. `--agent-program=codex` lets Codex fill it instead. It uses the subscription of the agent program and takes a few minutes; `--model` and `--effort` choose another model and effort level than the agent program's default, and `--no-effort` a model that has no effort levels. Ctrl-C or SIGTERM stops the run.

## Claude Code in a run

Every run starts a fresh session of Claude Code in the board folder (`claude --print`, with the session not saved), which reads the board's memory from the files of the board folder. The run follows only the run instruction ([src/server/run-instruction.ts](src/server/run-instruction.ts)): the user's own Claude Code setup (CLAUDE.md, skills, hooks, MCP servers and settings files) is left out, and so are files of these kinds in the board folder: with Claude Code 2.1.331, a run started in a folder holding `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude/` (CLAUDE.md, settings with a hook, a skill, a command, an agent) and `.mcp.json` loaded none of them, and an `AGENTS.md` in `sources/` was not loaded when the run read a file there. The run instruction names the agent program and the date that the card records hold. Claude Code may write only inside the board folder, may use the web, and does not ask for approval of each step; a run is refused when Claude Code does not report its sandbox as on before it works. When Claude Code ends, the processes it left in its process group are killed. A run that fails or is refused leaves its reason in the end-of-run message. Known limits: Claude Code may read files outside the board folder, and its shell may write in `/private/tmp/claude-<uid>`, Claude Code's own temporary folder. How this was tested is in [spikes/agent-programs/NOTE.md](spikes/agent-programs/NOTE.md).

Each run is told which lines of the log of interactions and which sources are new: those that came after the last finished run took the board, up to the moment this run took it; a run that was stopped or failed does not count, so what came before it stays new. In every run the agent program rewrites the interest profile as a short statement of the user's subjects, questions and, only when the user said so, what to leave out, from its current text and the new lines of the log, keeping the user's own edits; puts the cards made for the new prompts first in the card order and the others after them from most important to least important; may add cards and change the width of earlier cards; does not make a removed card again (a card that shows the same figure, table or piece of code of the same source, or states the same conclusion, counts as the same card); and asks for a removed card back when a prompt asks for it. A prompt sent from an enlarged card asks for cards about that card.

## Codex in a run

Every run starts a fresh session of Codex in the board folder (`codex exec --json --ephemeral`, with the session not saved), with the same run instruction; only the agent program and the model it names differ. The user's `~/.codex/config.toml` and execpolicy rules are left out, and so is an `AGENTS.md` or `AGENTS.override.md` in the board folder (`project_doc_max_bytes=0`). Codex also loads skills from a folder `.agents` or `.codex` at the top of the board folder, and no setting leaves them out, so a Codex run is refused, with the reason in the end-of-run message, while the board folder holds `.agents` or `.codex`; Codex's sandbox keeps a Codex run from making them, but a run of another agent program can. Codex may write only inside the board folder (its `workspace-write` sandbox, also without `/tmp` and `$TMPDIR`), may use the web and its web search, and does not ask for approval of each step; `pdftoppm` writes its crops inside the board folder in this sandbox, and is refused outside it. Codex starts its shell commands outside its own process group, so a stop kills every process of the run's process tree. When its turn ends, Codex 0.172.0 itself ends the commands that still run and a command put in the background with `&` when its shell command ends; the app also kills the processes that are still in Codex's process tree when the line that ends the run is read, which misses when Codex has already exited by then. Known limits: Codex may read files outside the board folder; it still loads the user's own `~/.codex/AGENTS.md` and skills, because the only way around it would handle the user's sign-in file; a process that the agent program starts in a session of its own survives a stop, for Codex as for Claude Code; a here-document in Codex's shell (zsh) fails with `can't create temp file for here document`, because zsh keeps it in `/tmp`, which the sandbox closes, and Codex then takes another way. How this was tested is in [spikes/agent-programs/NOTE.md](spikes/agent-programs/NOTE.md).

## Board folder

A board is one folder, and the app reads the board from that folder alone:

```
<board name>/
  board.json            name and creation time
  interest-profile.md   the interest profile, as plain text: a run rewrites it, and the user edits it in the window while no run is going
  sources/              the sources: the dropped or chosen files, copied; a name already taken gets a number, as "paper 2.pdf"
  cards/<card-id>.html  a card: a self-contained HTML page
  cards/<card-id>.json  its card record
  card-order.json       card ids, from most important to least important
  interaction-log.jsonl the log of interactions: one JSON object per line, such as
                        {"time": "2026-12-08T20:15:00.000Z", "action": "pin", "cardId": "growth-curves"}
                        {"time": "2026-12-08T20:16:00.000Z", "action": "prompt", "text": "compare the lag phases"}
                        {"time": "2026-12-08T20:17:00.000Z", "action": "prompt", "text": "why is strain C slow?", "cardId": "growth-curves"}
  removed-cards.json    the list of removed cards, written only by the app: card ids the user gave a thumbs down
  cards-to-bring-back.json     written by the agent program: the removed cards a prompt asked to bring back, as ["growth-curves"]; the app
                               takes them out of the list of removed cards during the run and at its end, each once per run, so that
                               a card the user removes again during the run stays removed; it is removed when a run ends, and when one starts
  cards-before-last-run.json   card ids shown when the last run started
  unread-sources.json          written by the agent program: the sources it could not read, as
                               [{"source": "paper.pdf", "reason": "the file is encrypted"}]
  last-finished-run.json       how many lines the log of interactions had, and which sources the board had, when the last run that
                               finished, neither stopped nor failed, took the board: {"interactionLogLines": 12, "sources": ["paper.pdf"]}
  end-of-run-message.txt       what the last run reported at its end, one sentence per line: why it failed, and which sources it could not read
  agent-program-choice.json    the agent program, model and effort level of the board's runs, as
                               {"agentProgram": "Codex", "model": "gpt-6.2-sol", "effort": "medium"}; written when the board is
                               made and when the user chooses in the picker. A run can rewrite it, as any file of the board
                               folder, so a source with hidden instructions could move the next runs to another agent program,
                               model or effort level that is offered; the picker shows the choice
  run-logs/<start>.jsonl       per run, what the agent program printed
  work/                 the agent program's working files, such as rendered pages
  .claude/, .claude-tmp/       Claude Code's own files and its temporary folder
```

A card is shown only when its card file ends with `</html>`, it has a card record that is a JSON object, it passes the card checker, and it is not in the list of removed cards; the files of a removed card are kept. The card checker ([src/server/card-checker.ts](src/server/card-checker.ts)) shows a card only when its card record has the fields of its card kind, the card leads with a picture (an `<img>` whose address is an image `data:` address, an `<svg>` or a `<canvas>`, before any text), an extracted card leads with an image (its crop) and its card record names a PDF file in `sources/` (not a link) and a page that exists in it, and an insight card rests on at least one card that has a card file. A card file is read again only when its size, change times or inode changed, and the reason a card is not shown is logged when it changes. During a run a card appears as soon as this is true. A shown card that `cards-before-last-run.json` does not list was made or brought back in the last run and carries the "New" label. The actions on a card in the log of interactions are `thumbs-up`, `withdraw-thumbs-up`, `thumbs-down`, `pin` and `unpin`; an action that changes nothing, such as a pin on a pinned card, is not written, and a thumbs down also takes away the card's pin and thumbs up. Pinned cards come first on the board, the most recently pinned on top, and then the other cards follow the card order. A prompt from the prompt box is written to the log of interactions as a `prompt` line and starts a run; a prompt sent from an enlarged card also holds the `cardId` of that card. A prompt sent during a run waits: the prompts sent during one run lead to one more run, which starts when the current run ends, also when it was stopped or failed, and reads them all from the log. A card file asks for its width in board columns (1, 2 or 3) with `<meta name="card-width" content="2">`; its height follows its content. A run may change the width of an earlier card; the window loads a card again only when the content of its card file changed, and an enlarged card only once it is closed. A card is self-contained: it runs its own inline scripts and styles and loads nothing, so its images, fonts and plotting code are inside the card file, and links in a card lead nowhere.

Files dropped on an open board or chosen with its "+" button are copied into `sources/` and start a run; during a run they lead to the one waiting run, as a prompt does. Added files are copied into a hidden folder `.sources-being-copied-*` in the board folder first and put into `sources/` only when every one of them is copied; such a folder left by an add that the app did not finish is removed when the app starts. Sources are never removed. The end-of-run message is shown on the status line after the run, whole when clicked, and is removed when the next run starts; a waiting run keeps the sentences about the sources the runs before it could not read and puts them into its own end-of-run message.

## Card record

A card record `cards/<card-id>.json` is a JSON object; its fields are defined in [src/shared/card-record.ts](src/shared/card-record.ts), which the card checker and the window use. Every card record holds:

- `kind`: `extracted`, `computed`, `insight` or `suggestion`
- `agentProgram`, `model`: the agent program and the model that made the card
- `date`: when the card was made
- `followUpQuestion`: one question about the card, which fills the prompt box of the enlarged card

and, by card kind:

- extracted card: `source`, the file name of the source in `sources/`; `page`, the page in the source, counting from 1; `figure`, the figure or table number as the source names it, such as `"Figure 2b"`; `caption`, the caption copied word for word from the source, for one panel of a figure with several panels the part about that panel, after the caption's opening sentence when the part needs it, and left out for a piece of code or a figure or table without a caption; the enlarged card shows the caption below the card, and the board does not
- computed card: `code`; `inputFiles`, a list of the file names of the data files; `packageVersions`, such as `{"pandas": "2.2.3"}`
- insight card: `restsOn`, a list of the ids of the cards it rests on, at least one; `reasoning`, in a few sentences
- suggestion card: `reason`; `link`

A text is not empty, also a `caption` when it is there, and a list holds no empty text.

[src/agent-programs/fake-cards.ts](src/agent-programs/fake-cards.ts) has a card record of each kind. A click on a card enlarges it. A card on the board does not get the pointer, and the window takes the keyboard focus back from it. A card on the board that takes the focus 3 times within 10 seconds is removed from the page, so that its script stops, and a notice takes its place until the user shows the card again, which loads it again; this lasts while the board is open. A card's tooltips, zoom and buttons work once it is enlarged. The enlarged card shows one line of origin taken from its card record, such as `Figure 2b, paper.pdf, page 4`, `Computed from growth.csv` or `Rests on 2 cards`, and a click on that line shows the whole card record. An enlarged extracted card whose source is a PDF file in `sources/`, not a link to a file elsewhere, has a button that opens the source at its page, in a window of its own; an enlarged insight card lists the cards it rests on, each of which opens enlarged.

## Layout

- `src/main/` the Electron window and its preload script.
- `src/server/` the built-in server: the board store, the run controller, the run instruction, how cards are served, and the app settings.
- `src/agent-programs/` the interface every agent program is driven through, the connections to Claude Code and to Codex, and the fake agent program.
- `src/renderer/` the window's page (React).
- `src/shared/` what the server and the window send each other, and the fields of the card record.
- `test/` the main tests, which drive the server with the fake agent program, tests of the connections to Claude Code and to Codex with programs that stand in for them, and the real-run test.
