# Technical notes

These notes hold the details that the [README](../README.md) leaves out: what the app installs by itself, where it keeps its settings, and how to develop and package it.

## What the app installs by itself

The PDF tools that Deep Dive uses to read papers (poppler's `pdftoppm`, `pdfinfo` and `pdftotext`) come inside the app on macOS, and `apt` installs them with the package on Linux. On macOS the app copies them at its first start into `~/Library/Application Support/deep-dive/pdf-tools/`, where they take about 70 MB, and runs them from there. Deep Dive reads and writes board folders through Python 3: `/usr/bin/python3` when it works (on macOS it comes with the Command Line Tools), otherwise its own copy, which it installs with uv on first start. Until that copy is installed, which takes about a minute, boards do not open. Deep Dive also downloads uv if it does not find one, and uses it to keep a Python environment inside each board folder.

## Settings and sign-ins

Boards are kept in `~/Deep Dive`. App settings are in `settings.json` in `~/Library/Application Support/deep-dive/` on macOS and `~/.config/deep-dive/` on Linux. An agent program installed in an unusual place can be named there by absolute path, for example `{"agentProgramCommands": {"Antigravity": "/Users/me/bin/agy"}}`.

Deep Dive uses your existing Claude Code and Codex sign-ins. For Antigravity, select **Sign in** in Deep Dive even if you already use Antigravity in a terminal. Antigravity keeps its sign-in and conversation files in the `antigravity` folder beside Deep Dive’s `settings.json`. Boards share this sign-in across restarts. If a step needs your approval, which a run cannot give, Antigravity refuses that step, tells the run where it may write, and lets the run go on. After three such replies, the run ends at the next refused step, and Deep Dive says what starts it again: **Update board** for a board run, **Remake** on the card for a remake.

## Ubuntu 24.04 and the sandbox

Deep Dive lets an agent program work only inside a sandbox, which limits the files the agent program can change, and it never does the work without the sandbox. Ubuntu 24.04 and later let a program build a sandbox only when an AppArmor profile allows it.

The installed app needs no step. The `.deb` installs an AppArmor profile for the app, `/etc/apparmor.d/deep-dive`, and the programs that the app starts work under it: the sandbox tool `bwrap` and the agent programs. This was checked with the arm64 package on clean virtual machines with Ubuntu 24.04.5 and Ubuntu 26.04.1: `scripts/check-linux-install.sh` passed, and a board with the fake agent program made its Python environment and its cards.

When the app runs from the source code (`npm start`), no profile applies, and Ubuntu 24.04 refuses `bwrap` with "setting up uid map: Permission denied". Allow the system `bwrap` once, with an administrator password:

```
printf 'abi <abi/4.0>,\n\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

Ubuntu 26.04 ships its own profile for `bwrap`, so it does not need these commands.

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

After changing `assets/branding/abyss.png`, run `node scripts/generate-packaging-assets.ts` on macOS to regenerate the macOS and Linux icons. The app builds the top bar directly from `assets/branding/daylight.svg` (light theme) and `assets/branding/midnight.svg` (dark theme).

## Licences of carried tools

Deep Dive is under the MIT licence ([LICENSE](../LICENSE)). The macOS app carries the PDF tools of poppler 26.12.0, which are under the GNU General Public License, with the licence texts of poppler and of the libraries it loads in `Deep Dive.app/Contents/Resources/pdf-tools/licenses/` and the version and source of each in `SOURCES.txt` beside them; the source of poppler is https://poppler.freedesktop.org/poppler-26.12.0.tar.xz.
