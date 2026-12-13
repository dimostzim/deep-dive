# Deep Dive

Give Deep Dive your papers, your data and your question. It reads the papers, runs new analyses on the data, and lays the results out on one board, each with its source or its code.

It runs on macOS and Linux, through an agent program on your machine (Claude Code, Codex or Antigravity) and the subscription you already have.

![A Deep Dive board with a new analysis, a direction card and a table cropped from a paper](docs/images/board.png)

## What you get

- **The figures and tables that matter**, cropped from your PDFs, each with its source and page.
- **New analyses of your data**, each with the Python code that made it.
- **Where the work stands:** what the results show, what could change this, and what to test next.
- **More papers and data from the web**, each proposed with a reason, which you add with **Add as source**.
- **A board that remembers:** an interest profile and a findings note, which you can read and edit.
- **A report** of the results you pinned, with the analysis code.

You steer with thumbs, pins and prompts, and Deep Dive asks you when a choice depends on your preference.

## Install

1. Download the `.dmg` (macOS 13 or later, Apple Silicon) or the `.deb` (Ubuntu or Debian, amd64) from [Releases](https://github.com/dimostzim/deep-dive/releases).
2. Install it:
   - **macOS:** drag **Deep Dive** into **Applications**. The first launch is refused, because the app is not notarized by Apple: open **System Settings**, **Privacy & Security**, and click **Open Anyway** (on macOS 13 and 14, Control-click the app and choose **Open**).
   - **Linux:** `sudo apt install ./deep-dive_0.1.26_amd64.deb`
3. Install one agent program and sign in. The model picker in the app has an **Install** or **Sign in** button for each one that is not ready.

### Ubuntu 24.04

The installed app needs no extra step on Ubuntu 24.04 or 26.04. If the app says that its sandbox could not start, see the section "Ubuntu 24.04 and the sandbox" of [docs/technical-notes.md](docs/technical-notes.md).

## More

The terms used on the board are defined in [GLOSSARY.md](GLOSSARY.md). Settings, development and packaging are described in [docs/technical-notes.md](docs/technical-notes.md).

Deep Dive is under the MIT licence ([LICENSE](LICENSE)). The macOS app carries the PDF tools of poppler, which are under the GNU General Public License.
