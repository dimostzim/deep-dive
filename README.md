# Deep Dive

A desktop app for the Mac. The user creates a board and drops sources on it; an agent program installed on the machine reads the sources and fills the board with cards. Terms are defined in [GLOSSARY.md](GLOSSARY.md), and the plan for v1 is in [.scratch/deep-dive-v1/spec.md](.scratch/deep-dive-v1/spec.md).

For now the app runs a fake agent program, which writes a fixed set of cards one by one, with a short pause after each file, and rewrites the interest profile by adding each prompt from the log of interactions that is not yet a line of it.

## Install, test and start

Needs Node.js 24 or later, which runs the TypeScript tests directly (tested with Node.js 26.7).

```
npm install
npm test
npm start
```

`npm start` builds the app into `dist/` and opens the window. Boards are kept in `~/Deep Dive`; `npm start -- --boards-folder=/path/to/folder` uses another folder. `npm run typecheck` checks the types.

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
  removed-cards.json    the list of removed cards: card ids the user gave a thumbs down
  cards-before-last-run.json   card ids shown when the last run started
  unread-sources.json          written by the agent program: the sources it could not read, as
                               [{"source": "paper.pdf", "reason": "the file is encrypted"}]
  end-of-run-message.txt       what the last run reported at its end, one sentence per line: why it failed, and which sources it could not read
```

A card is shown only when its card file ends with `</html>`, it has a card record that is a JSON object, and it is not in the list of removed cards; the files of a removed card are kept. During a run a card appears as soon as this is true. A shown card that `cards-before-last-run.json` does not list was made in the last run and carries the "New" label. The actions on a card in the log of interactions are `thumbs-up`, `withdraw-thumbs-up`, `thumbs-down`, `pin` and `unpin`; an action that changes nothing, such as a pin on a pinned card, is not written, and a thumbs down also takes away the card's pin and thumbs up. Pinned cards come first on the board, the most recently pinned on top, and then the other cards follow the card order. A prompt from the prompt box is written to the log of interactions as a `prompt` line and starts a run. A prompt sent during a run waits: the prompts sent during one run lead to one more run, which starts when the current run ends, also when it was stopped or failed, and reads them all from the log. A card file asks for its width in board columns (1, 2 or 3) with `<meta name="card-width" content="2">`; its height follows its content. A card is self-contained: it runs its own inline scripts and styles and loads nothing, so its images, fonts and plotting code are inside the card file, and links in a card lead nowhere.

Files dropped on an open board or chosen with its "+" button are copied into `sources/` and start a run; during a run they lead to the one waiting run, as a prompt does. Added files are copied into a hidden folder `.sources-being-copied-*` in the board folder first and put into `sources/` only when every one of them is copied; such a folder left by an add that the app did not finish is removed when the app starts. Sources are never removed. The end-of-run message is shown on the status line after the run, whole when clicked, and is removed when the next run starts; a waiting run keeps the sentences about the sources the runs before it could not read and puts them into its own end-of-run message.

## Layout

- `src/main/` the Electron window and its preload script.
- `src/server/` the built-in server: the board store, the run controller, the run instruction, how cards are served, and the app settings.
- `src/agent-programs/` the interface every agent program is driven through, and the fake agent program.
- `src/renderer/` the window's page (React).
- `src/shared/` what the server and the window send each other.
- `test/` the main tests, which drive the server with the fake agent program.
