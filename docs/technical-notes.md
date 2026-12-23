# Technical notes

These notes hold the details that the [README](../README.md) leaves out: what the app installs by itself, how Python environments and sandboxes work, where settings live, and how to develop and package the app.

## What the app installs by itself

The PDF tools that Deep Dive uses to read and verify papers (poppler's `pdftoppm`, `pdfinfo` and `pdftotext`) come inside the app on macOS, and `apt` installs them with the package on Linux. On macOS the app copies them on first start into `~/Library/Application Support/deep-dive/pdf-tools/`, where they take about 70 MB, and runs them from there.

Deep Dive manages its own Python 3.12 runtime under `~/Library/Application Support/deep-dive/python/` on macOS and `~/.config/deep-dive/python/` on Linux. It downloads a pinned `uv` binary if none is available and builds one shared, SHA-256 hash-pinned base environment containing `numpy`, `pandas`, `scipy`, `matplotlib`, `scikit-learn`, `statsmodels` and `biopython` (defined in `assets/v2/requirements.lock.txt`).

When a follow-up check declares extra Python (`pipPackages`) or bioinformatics/system (`condaPackages`) dependencies, Deep Dive builds a cached custom environment automatically:

- PyPI packages are installed via `uv` (`--only-binary :all:`) and conda packages via a SHA-256-verified `micromamba 2.10.0` binary restricted to `conda-forge` and `bioconda` (`--always-copy`).
- Custom package installation runs inside an OS sandbox with separate `trusted-uv` and `custom` installer caches, host-owned `.env-meta/` metadata and read denial on project sources and concurrent check workspaces.
- Every data check runs offline inside an OS sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux). Apple Silicon `mps` and Linux NVIDIA `/dev/nvidia*` GPU devices are available to accelerated checks while network access remains blocked.
- Resolved `resolved-requirements.lock.txt` and `conda-environment.yml` snapshots and their SHA-256 hashes are saved alongside each custom check and verified during reruns and standalone exports (`python3 run_all.py`).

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
npm run typecheck
npm run build
npm run verify:bundle
npm test
npm start
```

`npm start -- --boards-folder=/path/to/folder` uses another projects folder. `npm start -- --fake-agent-program` runs a fake agent program for working on the app without a live agent subscription.

## Packaging

```
npm run dist:mac
npm run dist:linux
```

These build the `.dmg` and the `.deb` into `release/`. The Apple Silicon `.dmg` carries poppler's PDF tools, which `scripts/carry-pdf-tools.ts` downloads from conda-forge, and `npm run dist:mac` then checks the built app with `scripts/verify-packaged-app.ts`: it fails when a carried PDF tool is missing or does not run, when a copy of the app marked as a browser download and opened from a read-only disk image does not install its PDF tools into its data folder and run them from there, or when the app does not quit. The Intel build finds the PDF tools on the PATH, as the development build does. Local macOS builds are signed ad hoc. To sign and notarize, set the standard `electron-builder` variables (`CSC_LINK`, `APPLE_ID` and related) in the environment, never in the repository.

After changing `assets/branding/abyss.png`, run `node scripts/generate-packaging-assets.ts` on macOS to regenerate the macOS and Linux icons. The app builds the top bar directly from `assets/branding/daylight.svg` (light theme) and `assets/branding/midnight.svg` (dark theme).

## Licences of carried tools

Deep Dive is under the MIT licence ([LICENSE](../LICENSE)). The macOS app carries the PDF tools of poppler 26.12.0, which are under the GNU General Public License, with the licence texts of poppler and of the libraries it loads in `Deep Dive.app/Contents/Resources/pdf-tools/licenses/` and the version and source of each in `SOURCES.txt` beside them; the source of poppler is https://poppler.freedesktop.org/poppler-26.12.0.tar.xz.
