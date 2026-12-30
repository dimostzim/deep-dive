# Technical notes

These notes hold the details that the [README](../README.md) leaves out: what the app installs by itself, how Python environments and sandboxes work, where settings live, and how to develop and package the app.

## What the app installs by itself

The PDF tools that Deep Dive uses to read and verify papers (poppler's `pdftoppm`, `pdfinfo` and `pdftotext`) come inside the app on macOS, and `apt` installs them with the package on Linux. On macOS the app copies them on first start into `~/Library/Application Support/deep-dive/pdf-tools/`, where they take about 70 MB, and runs them from there.

Deep Dive manages its own Python 3.12 runtime under `~/Library/Application Support/deep-dive/python/` on macOS and `~/.config/deep-dive/python/` on Linux. It downloads a pinned `uv` binary if none is available and builds one shared, SHA-256 hash-pinned base environment containing `numpy`, `pandas`, `scipy`, `matplotlib`, `scikit-learn`, `statsmodels` and `biopython` (defined in `assets/v2/requirements.lock.txt`).

When a follow-up check declares extra Python (`pipPackages`) or bioinformatics/system (`condaPackages`) dependencies, Deep Dive builds a cached custom environment automatically:

- PyPI packages are installed via `uv` (`--only-binary :all:`) and conda packages via a SHA-256-verified `micromamba 2.10.0` binary restricted to `conda-forge` and `bioconda` (`--always-copy`).
- Custom package installation runs inside an OS sandbox with separate `trusted-uv` and `custom` installer caches, host-owned `.env-meta/` metadata and read denial on project sources and concurrent check workspaces.
- Every data check runs offline inside an OS sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux). On macOS, Seatbelt rules for user-home Python runtimes (`V2_PYTHON_READ_*` and `V2_INST_READ_*`) are inserted after `(deny file-read* (subpath (param "HOME_DIR")))` and before SSH agent socket denies (`SSH_SOCK_*`) and `(deny network*)`. Apple Silicon `mps` and Linux NVIDIA `/dev/nvidia*` GPU devices are available to accelerated checks while network access remains blocked.
- Resolved `resolved-requirements.lock.txt` and `conda-environment.yml` snapshots and their SHA-256 hashes are saved alongside each custom check and verified during reruns and standalone exports (`python3 run_all.py`).

## Passage quotation and verification guarantees

When verifying a passage against a source PDF, Deep Dive quotes complete sentences by default for prose passages—especially whenever a sentence contains a contrast, caveat, or qualification. Partial excerpts are allowed for tables, figure captions, and long sentences only when no negation, uncertainty, or contrast cue remains outside the quote in the same sentence; otherwise the passage is marked **Inconclusive** with its `surroundingContext` and `inconclusiveReason` shown.

A verified quotation guarantees that the quoted words appear on the cited page and that none of Deep Dive's listed negation cues (e.g., `did not`, `does not`, `was not`, `cannot`, `failed to`, `no significant`, `not significantly`, `nonsignificant`, `not observed`, `did not reach significance`, `without significant`, `lack of`, `neither`/`nor`, refutation verbs like `was refuted` / `did not support`, or standalone `not` in limiting phrases such as `not in humans`), uncertainty/hedging cues (e.g., `unclear whether`, `remains unclear`, `uncertain whether`, `unknown whether`, `whether`, `remains to be determined`, `may not`, `might not`, `not yet established`), or contrast/scope cues (e.g., `whereas`, `however`, `although`, `though`, `yet`, `but`, `except`, `only in`, `restricted to`, `limited to`) remains anywhere in the same sentence outside the quotation—without requiring punctuation before the cue and even if the quotation itself contains a negation. Narrow benign phrase allowances apply for methodological or non-negating phrases such as `"without adjustment"` (and `"without covariate adjustment"`, `"without stratification"`, `"without prior ..."`), `"non-invasive"`, `"non-parametric"`, `"non-inferior"`/`"non-inferiority"`, `"the null hypothesis was rejected"`, `"no missing data"`, `"no (serious) adverse events"`, `"not applicable"`, `"No. <n>"`, and positive-evidence nitric oxide `"NO"` context. Quoting the complete sentence resolves partial-quote ambiguity so no cue remains outside the quotation. Verification checks textual grounding and these guards, not full semantic entailment. Note that a passage check can store up to 600 characters of `surroundingContext` in project metadata and export bundles even when the cited publisher PDF is unbundled (`not_bundled`).

## Large and compressed tabular files

Tabular profiling, sample-ID extraction, and Quick Confound inspection stream `.csv`, `.tsv`, `.tab`, and `.gz`-compressed tables without loading the full file into memory. Streaming `.gz` decompression enforces a **2 GiB** decompressed ceiling and a **100×** maximum decompressed-to-compressed expansion ratio once decompressed output exceeds **16 MiB** (zip-bomb protection). For very sparse text matrices whose gzip ratio exceeds 100× above 16 MiB, supply the uncompressed `.csv` or `.tsv` table directly.

## Web discovery privacy and agent CLI limits

Whenever **Web search** is off for a project, every interactive search, per-finding search, composer search, Full Auto search, recommendation refresh, and remote recommendation download is blocked on the server (HTTP 403), and analysis runs execute with `webAccess: false`.

When **Web search** is enabled and a web discovery turn runs (`webAccess: true`), Deep Dive runs it inside a disposable web-discovery workspace under the app data folder (kept separate from both project storage and the private analysis workspace root, without copying raw `sources/`), scrubs local file names and column headers from the brief, and passes `denyReadFolders` covering the active project folder, the canonical projects directory (`boardsFolder`), the private analysis workspace root, the check-run scratch root, and common credential paths under `$HOME` (expanding symlinked ancestors even before a directory is created):

- **Claude Code:** applies an explicit folder/file exclusion list—adding every entry in `denyReadFolders` (the active project folder, `boardsFolder`, private analysis and check-run scratch folders, and listed credential files/folders) to `sandbox.filesystem.denyRead` in `--settings` (OS-level shell sandbox read denial) and denying built-in `Read`, `Grep`, and `Glob` rules on both the exact path and subtree (`/**`). Limit: unlike Codex's home-wide `"none"` rule, Claude Code's web-discovery sandbox is an exclusion list, so unrelated home directories outside `denyReadFolders` (for example `~/Documents` outside `boardsFolder`) remain outside the exclusion list; enforcement depends on the installed Claude Code CLI honoring `sandbox.filesystem.denyRead` in `--settings`; ancestor directory `stat` metadata remains readable so path resolution succeeds.
- **Codex:** switches runs with `denyReadFolders` to a strict `--config default_permissions="deep_dive_confined"` profile setting `permissions.deep_dive_confined.filesystem` with `":root"="read"` for OS/system libraries, `"none"` on the user's home directory, `/tmp` / `$TMPDIR`, and every denied folder (including `boardsFolder`, the active project folder, and the private analysis and check-run scratch roots), `"read"` only on the app's Python/uv/PDF tools, and `"write"` only on the disposable run workspace, package cache, and explicit `extraWritableFolders`. Limit: requires a Codex CLI version supporting `permissions.<name>.filesystem` (verified with `codex sandbox` on Codex 0.180.0; omitting `":root"="read"` causes macOS Seatbelt to abort with `SIGABRT`); Codex still reads `~/.codex/AGENTS.md` when present because no Codex flag disables it.
- **Antigravity:** adds `read_file(<path>)` rules (for both raw and realpath-resolved paths) to `permissions.deny` alongside Antigravity's default home-directory read restrictions. Limit: read-denial coverage across built-in file tools and terminal commands depends on upstream `agy --sandbox` enforcement (and AppArmor `userns` support on Ubuntu 24.04).
- **What automated tests verify:** `test/claude-code.test.ts`, `test/codex.test.ts`, and `test/antigravity.test.ts` verify the generated CLI flags, sandbox configuration (`--settings`, `--config permissions.deep_dive_confined.*`, `permissions.deny`), and hot-spare isolation against local stand-in binaries. Real OS-level Seatbelt (macOS) and bubblewrap (Linux) read/write/network denials are verified directly via live sandbox probes in `test/python-environment.test.ts` and `test/v2/python-env.test.ts` for Deep Dive's own Python/package sandboxes; live enforcement inside third-party agent CLIs depends on the installed vendor CLI.

## Settings and sign-ins

Projects are kept in `~/Deep Dive`. App settings are in `settings.json` in `~/Library/Application Support/deep-dive/` on macOS and `~/.config/deep-dive/` on Linux. An agent program installed in an unusual place can be named there by absolute path, for example `{"agentProgramCommands": {"Antigravity": "/Users/me/bin/agy"}}`.

Deep Dive uses your existing Claude Code and Codex sign-ins. For Antigravity, select **Sign in** in Deep Dive even if you already use Antigravity in a terminal. Antigravity keeps its sign-in and conversation files in the `antigravity` folder beside Deep Dive's `settings.json`. Projects share this sign-in across restarts.

## Ubuntu 24.04 and the sandbox

Deep Dive lets an agent program work only inside a sandbox, which limits the files the agent program can change, and it never runs checks or agents without the sandbox. Ubuntu 24.04 and later let a program build a sandbox only when an AppArmor profile allows it.

The installed app needs no step. The `.deb` installs an AppArmor profile for the app, `/etc/apparmor.d/deep-dive`, and the programs that the app starts work under it: the sandbox tool `bwrap` and the agent programs. This was checked on clean virtual machines with Ubuntu 24.04.5 and Ubuntu 26.04.1 using `scripts/check-linux-install.sh`.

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
npm run check
npm start
```

`npm run check` runs `npm run typecheck`, `npm run build`, `npm run verify:bundle`, and `REQUIRE_UI_TESTS=1 npm test` (requiring the built renderer bundle and Python Playwright Chromium so browser UI tests never silently skip). `npm start -- --boards-folder=/path/to/folder` uses another projects folder. `npm start -- --fake-agent-program` runs a deterministic local v2 fake agent program for working on the app without a live agent subscription.

## Packaging

```
npm run dist:mac
npm run dist:linux
```

These run `npm run check` first and then build the `.dmg` and the `.deb` into `release/`. The Apple Silicon `.dmg` carries poppler's PDF tools, which `scripts/carry-pdf-tools.ts` downloads from conda-forge, and `npm run dist:mac` then checks the built app with `scripts/verify-packaged-app.ts`: it fails when a carried PDF tool is missing or does not run, when a copy of the app marked as a browser download and opened from a read-only disk image does not install its PDF tools into its data folder and run them from there, or when the app does not quit. The Intel build finds the PDF tools on the PATH, as the development build does. Local macOS builds are signed ad hoc. To sign and notarize, set the standard `electron-builder` variables (`CSC_LINK`, `APPLE_ID` and related) in the environment, never in the repository.

After changing `assets/branding/abyss.png`, run `node scripts/generate-packaging-assets.ts` on macOS to regenerate the macOS and Linux icons. The app builds the top bar directly from `assets/branding/daylight.svg` (light theme) and `assets/branding/midnight.svg` (dark theme).

## Licences of carried tools

Deep Dive is under the MIT licence ([LICENSE](../LICENSE)), which is bundled in the packaged app's resources directory. The macOS app carries the PDF tools of poppler 26.12.0, which are under the GNU General Public License, with the licence texts of poppler and of the libraries it loads in `Deep Dive.app/Contents/Resources/pdf-tools/licenses/` and the version and source of each in `SOURCES.txt` beside them; the source of poppler is https://poppler.freedesktop.org/poppler-26.12.0.tar.xz.
