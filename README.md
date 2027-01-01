# Deep Dive

Deep Dive helps you investigate research questions using papers and data. Start with a question, papers or data files of any type.

It reads papers, runs Python analyses in parallel, and can search the web for relevant papers and public datasets.

The **Answer** summarises what the evidence shows (and is marked **out of date** with a **Refresh Answer** action whenever linked findings are dismissed, edited, or lose a source). Each entry in **Findings** comes from a data analysis (with runnable Python code and figures) or from a paper (with verified quotes and page numbers). In **Hypotheses**, you can propose explanations, edit follow-up tests and run them.

You can stress-test findings, change parameters and rerun analyses without using AI, or undo the last run in one click. Export produces a standalone paper-style report (`DRAFT.html` with explicitly labeled **original exported figures**, and `DRAFT.md`) alongside the code, figures, data and a `python3 run_all.py` script that reproduces and verifies every data check.

## Evidence rules and limitations

- **Measured data vs literature vs simulations**: Only eligible measured data checks (`evidenceSourceKind: "measured"` with non-empty verified tabular or binary scientific data inputs linked as `primary` or `replication`) can confer **Supported** or **Replicated**. Paper-only findings display as **Reported** (or **Papers disagree** when distinct papers conflict). Checks tagged as `"simulation"` or `"published-values"`, zero-input checks, notes-only checks, and auxiliary-only checks (`control`, `break-it`, `context`) never confer measured-data **Supported** or **Replicated**.
- **Replicated requires scientist-confirmed independent sampling**: **Replicated** requires at least two independent eligible measured datasets with scientist-confirmed sampling records (matching each file's exact SHA-256 hash, distinct cohort/population, and comparable non-overlapping sample IDs) plus healthy passing stress-tests. A passing stress test targeting a specific analysis (`targetCheckId`) counts toward **Replicated** only when it shares at least one verified measured data file (matching normalized path and SHA-256 hash) with that named target check; an untargeted stress test must share one with an active supporting primary or replication check. Sharing only a PDF or notes file does not qualify. Without confirmed records or a qualifying stress test, multi-file findings stay **Supported** with an explanation.
- **Edited findings**: Substantive edits to finding wording withhold **Supported** / **Replicated** as **Needs confirmation** until you confirm that the exact wording matches the current evidence shown.
- **Exploratory predictions and script verdicts**: All current numeric predictions (`predicts`) are labeled **exploratory** (no prespecified status is assigned without a trusted pre-inspection record). Without `predicts`, analysis scripts supply their own verdict, and exploratory analyses carry no global multiple-testing correction.
- **Staging hash limitation**: Check staging hashes verify which source files entered the sandbox, not that a Python script read every declared file.
- **Replay boundaries (`run_all.py`)**: Standalone replay runs outside the desktop OS sandbox, re-executes data checks with per-check lockfile and figure verification, reports any `not_bundled` PDFs separately, and does not re-verify PDF passage quotes.
- **Existing projects (v1.4 migration)**: Older projects load cleanly, though some findings may shift to stricter labels (for example, passage-only or unconfirmed multi-file **Replicated** findings shifting to **Reported** or **Supported**, **Replicated** findings shifting to **Supported** when a stress test no longer qualifies, and auxiliary-only data findings shifting to **Untested**).

## How it runs

Deep Dive is a desktop app for macOS and Linux. It uses Claude Code, Codex or Antigravity installed on your computer with your existing subscription.

Python analyses run offline inside an OS sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux), with a locked set of scientific packages for Python 3.12. Deep Dive automatically installs additional packages as needed from PyPI using `uv` or from `conda-forge` and `bioconda` using `micromamba`.

## Install

- **macOS 13 or later (Apple Silicon)** · Download [Deep-Dive-1.4.2-arm64.dmg](https://github.com/dimostzim/deep-dive/releases/download/v1.4.2/Deep-Dive-1.4.2-arm64.dmg) and drag Deep Dive into Applications. Apple has not notarized the app. After the first launch attempt, open **System Settings → Privacy & Security → Open Anyway**.
- **Linux (x64, Ubuntu or Debian)** · Download [deep-dive_1.4.2_amd64.deb](https://github.com/dimostzim/deep-dive/releases/download/v1.4.2/deep-dive_1.4.2_amd64.deb) and run `sudo apt install ./deep-dive_1.4.2_amd64.deb` in the download directory.

Open Deep Dive and use the model picker to install an agent program and sign in.

Ubuntu 24.04 needs no extra setup with the installed package. If the sandbox fails to start, see the [Ubuntu sandbox notes](docs/technical-notes.md#ubuntu-2404-and-the-sandbox).

## More

[Glossary](GLOSSARY.md) · [Technical notes](docs/technical-notes.md) · [Releases](https://github.com/dimostzim/deep-dive/releases)

Deep Dive is licensed under the [MIT licence](LICENSE). The macOS app includes Poppler's PDF tools, licensed under the GNU General Public License.
