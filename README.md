# Deep Dive

Deep Dive helps you investigate research questions using papers and data. Start with a question, papers or data files of any type.

It reads papers, runs Python analyses in parallel, and can search the web for relevant papers and public datasets.

The **Answer** summarises what the evidence shows. Each entry in **Findings** comes from a data analysis (with runnable Python code and figures) or from a paper (with verified quotes and page numbers). In **Hypotheses**, you can propose explanations, edit follow-up tests and run them.

You can stress-test findings, change parameters and rerun analyses without using AI, or undo the last run in one click. Export produces a standalone paper-style report (`DRAFT.html` and `DRAFT.md`) alongside the code, figures, data and a `python3 run_all.py` script that reproduces and verifies every result.

## How it runs

Deep Dive is a desktop app for macOS and Linux. It uses Claude Code, Codex or Antigravity installed on your computer with your existing subscription.

Python analyses run offline inside an OS sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux), with a locked set of scientific packages for Python 3.12. Deep Dive automatically installs additional packages as needed from PyPI using `uv` or from `conda-forge` and `bioconda` using `micromamba`.

## Install

- **macOS 13 or later (Apple Silicon)** · Download [Deep-Dive-1.4.0-arm64.dmg](https://github.com/dimostzim/deep-dive/releases/download/v1.4.0/Deep-Dive-1.4.0-arm64.dmg) and drag Deep Dive into Applications. Apple has not notarized the app. After the first launch attempt, open **System Settings → Privacy & Security → Open Anyway**.
- **Linux (x64, Ubuntu or Debian)** · Download [deep-dive_1.4.0_amd64.deb](https://github.com/dimostzim/deep-dive/releases/download/v1.4.0/deep-dive_1.4.0_amd64.deb) and run `sudo apt install ./deep-dive_1.4.0_amd64.deb` in the download directory.

Open Deep Dive and use the model picker to install an agent program and sign in.

Ubuntu 24.04 needs no extra setup with the installed package. If the sandbox fails to start, see the [Ubuntu sandbox notes](docs/technical-notes.md#ubuntu-2404-and-the-sandbox).

## More

[Glossary](GLOSSARY.md) · [Technical notes](docs/technical-notes.md) · [Releases](https://github.com/dimostzim/deep-dive/releases)

Deep Dive is licensed under the [MIT licence](LICENSE). The macOS app includes Poppler's PDF tools, licensed under the GNU General Public License.
