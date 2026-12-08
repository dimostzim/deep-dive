# Deep Dive

A desktop app for the Mac. The user creates a board and drops sources on it; an agent program installed on the machine reads the sources and fills the board with cards. Terms are defined in [GLOSSARY.md](GLOSSARY.md), and the plan for v1 is in [.scratch/deep-dive-v1/spec.md](.scratch/deep-dive-v1/spec.md).

For now the app runs a fake agent program, which writes a fixed set of cards.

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
  interest-profile.md   the interest profile, as plain text
  sources/              the dropped files, copied
  cards/<card-id>.html  a card: a self-contained HTML page
  cards/<card-id>.json  its card record
  card-order.json       card ids, from most important to least important
```

A card is shown only when it has a card record that is a JSON object. A card file asks for its width in board columns (1, 2 or 3) with `<meta name="card-width" content="2">`; its height follows its content. A card is self-contained: it runs its own inline scripts and styles and loads nothing, so its images, fonts and plotting code are inside the card file, and links in a card lead nowhere.

## Layout

- `src/main/` the Electron window and its preload script.
- `src/server/` the built-in server: the board store, the run controller, the run instruction, how cards are served, and the app settings.
- `src/agent-programs/` the interface every agent program is driven through, and the fake agent program.
- `src/renderer/` the window's page (React).
- `src/shared/` what the server and the window send each other.
- `test/` the main tests, which drive the server with the fake agent program.
