# Deep Dive

Deep Dive is a desktop app for macOS and Linux. You create a board and drop sources on it: papers as PDFs and data files such as tables. An agent program installed on your machine (Claude Code, Codex or Antigravity) reads the sources and fills the board with cards:

- **Extracted cards** are crops of figures, tables or text from the PDF sources.
- **Computed cards** show new results calculated from the data files, using a Python environment kept inside the board folder.
- **Insight cards** state what follows from connecting other cards.
- **Suggestion cards** propose a paper or online resource to add as a source.

Each run shows at most three new results on the board, those that answer an open question, contradict a finding or another source, or change how certain a finding is; the others wait under **More results**, closed below the board, from where **Show on board** moves one up. A card you set aside from its feedback waits under **Set aside**, closed below More results, from where **Bring back** returns it.

A long analysis is not run during a run: it waits as a spec, a short plain-language plan, in the Jobs list, where you can view, edit or dismiss it.

Thumbs up, thumbs down, pins and prompts shape the next runs. Pinned cards can be exported as a git repository with the analysis code and a report. Terms are defined in [GLOSSARY.md](GLOSSARY.md).

## Install

Download the latest `.dmg` (macOS, Apple Silicon) or `.deb` (Ubuntu/Debian, amd64) from [Releases](https://github.com/dimostzim/deep-dive/releases).

On macOS, drag **Deep Dive** into **Applications** and install poppler, which Deep Dive uses to read PDFs:

```
brew install poppler
```

If macOS blocks the first launch, right-click the app and choose **Open**.

On Linux, install the package with `apt`, which also installs poppler and Python 3:

```
sudo apt install ./deep-dive_0.1.22_amd64.deb
```

A run needs at least one agent program installed and signed in. The model picker in the app shows which are available and can install them and start their sign-in. Deep Dive downloads uv for the board's Python environment if it does not find one. Deep Dive reads and writes board folders through Python 3: `/usr/bin/python3` when it works (on macOS it comes with the Command Line Tools), otherwise its own copy, which it installs with uv on first start; until that copy is installed, boards do not open.

### Ubuntu 24.04

Ubuntu 24.04 restricts unprivileged user namespaces, which the sandbox (`bwrap`) needs. Create `/etc/apparmor.d/bwrap` with:

```
abi <abi/4.0>,

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

and load it with `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. Antigravity (`agy`) needs a matching profile for its own path. Without these profiles, Deep Dive refuses sandboxed operations instead of running them unsandboxed.

## Where things are kept

Boards are kept in `~/Deep Dive`. App settings are in `settings.json` in `~/Library/Application Support/deep-dive/` on macOS and `~/.config/deep-dive/` on Linux. An agent program installed in an unusual place can be named there by absolute path, for example `{"agentProgramCommands": {"Antigravity": "/Users/me/bin/agy"}}`.

Deep Dive uses your existing Claude Code and Codex sign-ins. For Antigravity, select **Sign in** in Deep Dive even if you already use Antigravity in a terminal. Antigravity keeps its sign-in and conversation files in the `antigravity` folder beside Deep Dive’s `settings.json`. Boards share this sign-in across restarts. If a step needs your approval, Antigravity stops the run and keeps the work already done.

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

## Packaging

```
npm run dist:mac
npm run dist:linux
```

These build the `.dmg` and the `.deb` into `release/`. Local macOS builds are signed ad hoc. To sign and notarize, set the standard `electron-builder` variables (`CSC_LINK`, `APPLE_ID` and related) in the environment, never in the repository.

After changing `assets/branding/abyss.png`, run `node scripts/generate-packaging-assets.ts` on macOS to regenerate the macOS and Linux icons. The app builds the top bar directly from `assets/branding/glow.png`.
