# Deep Dive

Deep Dive is a desktop app for working through a research question with your own papers and data. You give it the papers as PDFs, the data files and the question. It reads them, collects the figures and tables that bear on the question, runs new analyses on the data, and shows each result as a card on a board, with the source it came from. You decide which results to keep, ask for more, and export the results you kept as a report with the analysis code.

Deep Dive runs on macOS and Linux. It does its work through an agent program installed on your machine (Claude Code, Codex or Antigravity), with the subscription you already have.

## Install

Download the latest `.dmg` (macOS 13 or later, Apple Silicon) or `.deb` (Ubuntu/Debian, amd64) from [Releases](https://github.com/dimostzim/deep-dive/releases).

On macOS, open the `.dmg` and drag **Deep Dive** into **Applications**. The app is not notarized by Apple, so macOS refuses to open it the first time:

- On macOS 15 or later, open the app and close the message that says Apple could not verify it. Then open **System Settings**, go to **Privacy & Security**, click **Open Anyway** next to the line about Deep Dive, and confirm with your password or Touch ID.
- On macOS 13 and 14, Control-click the app in Finder, choose **Open**, and choose **Open** again in the message.

After this first launch, the app opens normally.

On Linux, install the package with `apt`:

```
sudo apt install ./deep-dive_0.1.22_amd64.deb
```

Deep Dive sets up the rest by itself. The PDF tools it uses to read papers (poppler's `pdftoppm`, `pdfinfo` and `pdftotext`) come inside the app on macOS, and `apt` installs them with the package on Linux. On macOS the app copies them at its first start into `~/Library/Application Support/deep-dive/pdf-tools/`, where they take about 70 MB, and runs them from there. Deep Dive reads and writes board folders through Python 3: `/usr/bin/python3` when it works (on macOS it comes with the Command Line Tools), otherwise its own copy, which it installs with uv on first start. Until that copy is installed, which takes about a minute, boards do not open. Deep Dive also downloads uv if it does not find one, and uses it to keep a Python environment inside each board folder. What you must do is install one agent program and sign in to it: the model picker in the app shows each agent program as ready, not installed or not signed in, and has an **Install** or **Sign in** button for the ones that are not ready. Antigravity is signed in from inside Deep Dive, with **Sign in** in the model picker, even if you already use Antigravity in a terminal.

### Ubuntu 24.04

Ubuntu 24.04 restricts unprivileged user namespaces, which the sandbox (`bwrap`) needs. Create `/etc/apparmor.d/bwrap` with:

```
abi <abi/4.0>,

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

and load it with `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. Antigravity (`agy`) needs a matching profile for its own path. Without these profiles, Deep Dive refuses sandboxed operations instead of running them unsandboxed.

## How it works

You create a board and drop sources on it: papers as PDFs and data files such as tables. An agent program installed on your machine (Claude Code, Codex or Antigravity) reads the sources and fills the board with cards:

- **Extracted cards** are crops of figures, tables or text from the PDF sources.
- **Computed cards** show new results calculated from the data files, using a Python environment kept inside the board folder.
- **Insight cards** state what follows from connecting other cards.
- **Suggestion cards** propose a paper or online resource to add as a source.

Each run shows at most three new results on the board, those that answer an open question, contradict a finding or another source, or change how certain a finding is; the others wait under **More results**, closed below the board, from where **Show on board** moves one up. A card you set aside from its feedback waits under **Set aside**, closed below More results, from where **Bring back** returns it.

When you open a board again and runs changed it since you left, one closed line above the cards says what changed: new cards, changed findings, choices that wait for you and runs that failed. Opened, it lists them, each a link to its place.

A long analysis is not run during a run: it waits in the Jobs list as an analysis plan, written in plain language, which you can view, edit, run or dismiss.

Thumbs up, thumbs down, pins and prompts shape the next runs. After you change the answer to a question, **Asked questions** lists the computed and insight cards that were made with the earlier answer: **Redo these** remakes, in one run, those whose result depends on the answer, and **Keep them** leaves them as they are. Pinned cards can be exported as a git repository with the analysis code and a report, `REPORT.md`, built like a short paper from the findings note: Summary, Introduction, Results, Negative results, Discussion, Conclusion and next steps, Methods and reproducibility, and Sources, each left out when it has nothing to say. The Limitations paragraph of the Discussion and the conclusions and next steps are the pinned direction cards' own words. Terms are defined in [GLOSSARY.md](GLOSSARY.md).

## Where things are kept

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

## Licence

Deep Dive is under the MIT licence ([LICENSE](LICENSE)). The macOS app carries the PDF tools of poppler 26.12.0, which are under the GNU General Public License, with the licence texts of poppler and of the libraries it loads in `Deep Dive.app/Contents/Resources/pdf-tools/licenses/` and the version and source of each in `SOURCES.txt` beside them; the source of poppler is https://poppler.freedesktop.org/poppler-26.12.0.tar.xz.
