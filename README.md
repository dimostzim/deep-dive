# Deep Dive

Deep Dive is a desktop app for working through a research question with your own papers and data. It reads them, runs new analyses on the data, and shows each result as a card on a board, with the source it came from.

It runs on macOS and Linux and works through an agent program installed on your machine (Claude Code, Codex or Antigravity), with the subscription you already have.

## What it does

- **Reads your sources.** It crops the figures, tables and passages of your PDFs that bear on your question.
- **Runs new analyses** on your data files, and keeps the code behind each result.
- **Proposes directions.** It states what the results show, what could change this, and what to test next.
- **Searches the web** for more papers and data, and adds the ones you accept to the board.
- **Asks you** when a choice depends on your preference.
- **Remembers.** Each board keeps a short interest profile and a findings note, which the runs read and you can edit.
- **Follows your feedback.** Thumbs, pins, prompts and remakes shape the next runs.
- **Exports** the results you pinned as a report with the analysis code.

## Install

1. Download the `.dmg` (macOS 13 or later, Apple Silicon) or the `.deb` (Ubuntu or Debian, amd64) from [Releases](https://github.com/dimostzim/deep-dive/releases).
2. Install it:
   - **macOS:** drag **Deep Dive** into **Applications**. The first launch is refused, because the app is not notarized by Apple. Open **System Settings**, go to **Privacy & Security** and click **Open Anyway**. On macOS 13 and 14, Control-click the app and choose **Open** instead.
   - **Linux:** `sudo apt install ./deep-dive_0.1.26_amd64.deb`.
3. Install one agent program and sign in to it. The model picker in the app has an **Install** or **Sign in** button for each agent program that is not ready.

### Ubuntu 24.04

The installed app needs no extra step on Ubuntu 24.04 or 26.04. If the app says that its sandbox could not start, see the section "Ubuntu 24.04 and the sandbox" of [docs/technical-notes.md](docs/technical-notes.md).

## More

The terms used on the board are defined in [GLOSSARY.md](GLOSSARY.md). Settings, the Antigravity sign-in, development and packaging are described in [docs/technical-notes.md](docs/technical-notes.md).

Deep Dive is under the MIT licence ([LICENSE](LICENSE)). The macOS app carries the PDF tools of poppler, which are under the GNU General Public License.
