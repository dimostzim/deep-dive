# Deep Dive

Deep Dive is a desktop app for working through a research question with your own papers and data. You give it the papers as PDFs, the data files and the question. It reads them, collects the figures and tables that bear on the question, runs new analyses on the data, and shows each result as a card on a board, with the source it came from. You decide which results to keep, ask for more, and export the results you kept as a report with the analysis code.

Deep Dive runs on macOS and Linux. It does its work through an agent program installed on your machine (Claude Code, Codex or Antigravity), with the subscription you already have.

![A board in Deep Dive](docs/images/board.png)

*A board that Claude Code filled from a small invented paper on three yeast strains and the table of their growth curves.*

## What Deep Dive does

- **Reads your sources.** You create a board and drop your sources on it: papers as PDFs and data files such as tables. Deep Dive crops the figures, tables and passages that bear on your question and shows each as a card that names the source and the page it came from.
- **Runs new analyses on your data.** Deep Dive calculates new results from your data files and shows each as a card with a figure. The card keeps the code that made it. A long analysis first waits in the **Jobs** list as an analysis plan written in plain language, which you can read, edit, run or dismiss.
- **Connects results and proposes directions.** An insight card states what follows from putting results side by side. A direction card states where the work stands: what the results show, what could change this, and what to do next, with **Run analysis** to carry out the next test.
- **Searches the web for more papers and data.** **Find online** in the **Actions** menu looks for papers, preprints, datasets and other online resources that address a gap on your board or a query you type. Each one arrives as a suggestion card with its link and the reason for it, and **Add as source** adds it to the board. The search uses short queries about the topic, and the agent program is instructed never to put the content of your files into them.
- **Asks you when the choice is yours.** A new board starts with a few short questions, and it chooses the first analyses with your answers. Later runs put a question card on the board when two options differ only by your preference. After you change an answer, **Asked questions** lists the cards made with the earlier answer, and you choose **Redo these** or **Keep them**.
- **Remembers what you want and what it found.** Each board keeps two short texts that the runs read. The **Interest profile** says where the research should go and what you are looking for. The **Findings** note says what the board has established so far, negative results and dead ends included, and names the cards behind each finding. You can read and edit both. The lines you stated and the findings you pinned stay word for word, and both texts have a history of their earlier versions.
- **Follows your feedback.** Thumbs up, thumbs down, pins and the prompts you type shape the next runs. From a thumbs down you can remove a card, set it aside, or have it remade with your remark, such as "split this panel in two".
- **Keeps the board short.** Each run shows at most three new results on the board, and the others wait under **More results**. When you open a board again, one line says what changed since your last visit.
- **Exports what you kept.** **Export pinned** writes the cards you pinned into a folder with the analysis code and a report, `REPORT.md`, built like a short paper from the findings.

The terms used on the board are defined in [GLOSSARY.md](GLOSSARY.md).

## Install

1. Download the latest `.dmg` (macOS 13 or later, Apple Silicon) or `.deb` (Ubuntu or Debian, amd64) from [Releases](https://github.com/dimostzim/deep-dive/releases).
2. Install the app, as described below for macOS and for Linux.
3. Install one agent program (Claude Code, Codex or Antigravity) and sign in to it. The model picker in the app shows each agent program as ready, not installed or not signed in, and has an **Install** or **Sign in** button for the ones that are not ready. Antigravity is signed in from inside Deep Dive, with **Sign in** in the model picker, even if you already use Antigravity in a terminal.

Deep Dive installs the other tools it needs by itself. At the first start this can take about a minute.

### macOS

Open the `.dmg` and drag **Deep Dive** into **Applications**. The app is not notarized by Apple, so macOS refuses to open it the first time:

- On macOS 15 or later, open the app and close the message that says Apple could not verify it. Then open **System Settings**, go to **Privacy & Security**, click **Open Anyway** next to the line about Deep Dive, and confirm with your password or Touch ID.
- On macOS 13 and 14, Control-click the app in Finder, choose **Open**, and choose **Open** again in the message.

After this first launch, the app opens normally.

### Linux

Install the package with `apt`:

```
sudo apt install ./deep-dive_0.1.25_amd64.deb
```

On Ubuntu 24.04, also do the step of the next section, once.

### Ubuntu 24.04

This step is needed once on Ubuntu 24.04, at any time before your first board. It needs an administrator password. macOS does not need it.

Deep Dive lets the agent program work only inside a sandbox, a closed space that limits which of your files the agent program can change. Ubuntu 24.04 blocks the tool that builds the sandbox (`bwrap`) until you allow it. Without this step the app still installs and opens, but it cannot read your sources, and it shows a message that sends you to this section. Deep Dive never does the work without the sandbox.

Run these two commands in a terminal:

```
printf 'abi <abi/4.0>,\n\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

The first command writes a small settings file, `/etc/apparmor.d/bwrap`, that allows `bwrap` to build a sandbox, and the second loads it. If a board already showed the message, click **Update board** afterwards. Antigravity (`agy`) needs a file of the same form with its own path in place of `/usr/bin/bwrap`.

## Where things are kept

Boards are folders in `~/Deep Dive`. The settings file, the details of the Antigravity sign-in, and the instructions for developing and packaging the app are in [docs/technical-notes.md](docs/technical-notes.md).

## Licence

Deep Dive is under the MIT licence ([LICENSE](LICENSE)). The macOS app carries the PDF tools of poppler 26.12.0, which are under the GNU General Public License, with the licence texts of poppler and of the libraries it loads in `Deep Dive.app/Contents/Resources/pdf-tools/licenses/` and the version and source of each in `SOURCES.txt` beside them; the source of poppler is https://poppler.freedesktop.org/poppler-26.12.0.tar.xz.
