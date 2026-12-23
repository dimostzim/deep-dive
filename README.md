# Deep Dive

Give Deep Dive your papers, your data and your question. It reads the papers, runs reproducible Python analyses on your data in parallel, and builds a living results document where every number is tied to its code or source excerpt.

It runs on macOS and Linux, through an agent program on your machine (Claude Code, Codex or Antigravity) and the subscription you already have.

## What you get

- **A structured overview and direct answer** for one or more interconnected **Questions** in a project, with **Findings** and **Hypotheses** in separate tabs.
- **Reproducible data analyses**, each backed by a runnable Python script, parameters, publication-style figures and live values bound directly to check outputs.
- **Verified paper excerpts**, checked verbatim against the cited PDF page.
- **Editable hypothesis test plans** that you can adjust, link to one or more findings, and run individually or together.
- **Stress-tests, zero-AI parameter reruns and one-click Undo**, plus **Pin**, **Edit** and **Dismiss** controls on every finding and hypothesis.
- **Privacy-safe online recommendations** for papers and public datasets, proposed with a reason, without sending unpublished local findings or recommending papers already in your sources.
- **Standalone reproducible exports**, writing a self-contained folder with code, data, lockfiles, figures and a `python3 run_all.py` verification script.

Data checks run offline inside an OS sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux) against a hash-pinned Python 3.12 stack (`numpy`, `pandas`, `scipy`, `matplotlib`, `scikit-learn`, `statsmodels` and `biopython`). When a follow-up analysis needs extra packages, such as `torch` (with Apple Silicon `mps` or Linux NVIDIA GPU acceleration) or tools from `conda-forge` and `bioconda`, Deep Dive installs them automatically into an isolated cached environment with `uv` and `micromamba`.

## Install

1. Download the `.dmg` (macOS 13 or later, Apple Silicon) or the `.deb` (Ubuntu or Debian, amd64) from [Releases](https://github.com/dimostzim/deep-dive/releases).
2. Install it:
   - **macOS:** drag **Deep Dive** into **Applications**. The first launch is refused, because the app is not notarized by Apple: open **System Settings**, **Privacy & Security**, and click **Open Anyway** (on macOS 13 and 14, Control-click the app and choose **Open**). Alternatively, run `xattr -cr "/Applications/Deep Dive.app"` after copying the app to Applications.
   - **Linux:** `sudo apt install ./deep-dive_1.4.0_amd64.deb`
3. Install one agent program and sign in. The model picker in the app has an **Install** or **Sign in** button for each one that is not ready.

### Ubuntu 24.04

The installed app needs no extra step on Ubuntu 24.04 or 26.04. If the app says that its sandbox could not start, see the section "Ubuntu 24.04 and the sandbox" of [docs/technical-notes.md](docs/technical-notes.md).

## More

The terms used in the app are defined in [GLOSSARY.md](GLOSSARY.md). Managed Python environments, settings, development and packaging are described in [docs/technical-notes.md](docs/technical-notes.md).

Deep Dive is under the MIT licence ([LICENSE](LICENSE)). The macOS app carries the PDF tools of poppler, which are under the GNU General Public License.
