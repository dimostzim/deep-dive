# Technical notes

These notes hold the details that the [README](../README.md) leaves out: what the app installs by itself, where it keeps its settings, and how to develop and package it.

## What the app installs by itself

The PDF tools that Deep Dive uses to read papers (poppler's `pdftoppm`, `pdfinfo` and `pdftotext`) come inside the app on macOS, and `apt` installs them with the package on Linux. On macOS the app copies them at its first start into `~/Library/Application Support/deep-dive/pdf-tools/`, where they take about 70 MB, and runs them from there. Deep Dive reads and writes board folders through Python 3: `/usr/bin/python3` when it works (on macOS it comes with the Command Line Tools), otherwise its own copy, which it installs with uv on first start. Until that copy is installed, which takes about a minute, boards do not open. Deep Dive also downloads uv if it does not find one, and uses it to keep a Python environment inside each board folder.

## Settings and sign-ins

Boards are kept in `~/Deep Dive`. App settings are in `settings.json` in `~/Library/Application Support/deep-dive/` on macOS and `~/.config/deep-dive/` on Linux. An agent program installed in an unusual place can be named there by absolute path, for example `{"agentProgramCommands": {"Antigravity": "/Users/me/bin/agy"}}`.

Deep Dive uses your existing Claude Code and Codex sign-ins. For Antigravity, select **Sign in** in Deep Dive even if you already use Antigravity in a terminal. Antigravity keeps its sign-in and conversation files in the `antigravity` folder beside Deep Dive’s `settings.json`. Boards share this sign-in across restarts. If a step needs your approval, which a run cannot give, Antigravity refuses that step, tells the run where it may write, and lets the run go on. After three such replies, the run ends at the next refused step, and Deep Dive says what starts it again: **Update board** for a board run, **Remake** on the card for a remake.

## Development

Needs Node.js 24 or later and poppler. On Linux, also `bubblewrap`, `socat` and `curl`.

```
npm install
npm test
npm run typecheck
npm start
```

`npm start -- --boards-folder=/path/to/folder` uses another boards folder. `npm start -- --fake-agent-program` runs a fake agent program that writes a fixed set of cards, for working on the app without an agent program.

`npm run real-run-test -- --runs-folder=/path/to/folder` makes a board from a small invented paper and table and lets a real agent program fill it (`--agent-program=codex` or `--agent-program=antigravity` for the others). It uses the agent program's subscription, takes a few minutes and is not part of `npm test`.

The development scripts `scripts/start-server.ts`, `npm run real-run-test`, `npm run real-spec-run-test` and `npm run reference-board-replay` take `--antigravity-profile=/path/to/folder` to use another Antigravity profile folder, with its own sign-in. Without it, `scripts/start-server.ts` uses the folder `antigravity` of its own data folder, `npm run reference-board-replay` uses one in a throwaway data folder, which is never signed in, and the two real-run tests use the app's folder `antigravity` beside `settings.json`.

## Packaging

```
npm run dist:mac
npm run dist:linux
```

These build the `.dmg` and the `.deb` into `release/`. The Apple Silicon `.dmg` carries poppler's PDF tools, which `scripts/carry-pdf-tools.ts` downloads from conda-forge, and `npm run dist:mac` then checks the built app with `scripts/verify-packaged-app.ts`: it fails when a carried PDF tool is missing or does not run, when a copy of the app marked as a browser download and opened from a read-only disk image does not install its PDF tools into its data folder and run them from there, or when the app does not quit. The Intel build finds the PDF tools on the PATH, as the development build does. Local macOS builds are signed ad hoc. To sign and notarize, set the standard `electron-builder` variables (`CSC_LINK`, `APPLE_ID` and related) in the environment, never in the repository.

After changing `assets/branding/abyss.png`, run `node scripts/generate-packaging-assets.ts` on macOS to regenerate the macOS and Linux icons. The app builds the top bar directly from `assets/branding/glow.png`.
