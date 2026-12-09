# 19: Mac `.dmg` and Linux `.deb` packages

**What to build:** Packaging scripts and configuration that build a standalone Mac `.dmg` installer and a Linux `.deb` package, so a scientist can install and open Deep Dive without installing Node.js or running commands from the repository.

**Blocked by:** 18 (Run on Linux), 21 (T3 Code-style frontend polish and snappiness), 22 (Warm persistent provider sessions)

**Status:** ready

**Implement with:** `implement`

- [ ] Build commands produce a standalone Mac `.dmg` (Apple Silicon `arm64`, and Intel `x64` if configured) and a Linux `.deb` (`amd64`), bundled with Electron and all compiled app assets so no Node.js or `npm` installation is needed on the target machine.
- [ ] All runtime paths (built renderer files, preload script, bundled assets, app data folder, default `~/Deep Dive` boards folder) work when launched from the packaged `.app` on Mac (including from Finder with a minimal `PATH`) and from the installed `.deb` on Linux, without depending on the repository checkout.
- [ ] The `.deb` declares `poppler-utils` as a package dependency so `pdftoppm` and `pdfinfo` are installed with the package; on Mac, poppler is either bundled or checked clearly on launch/run with a plain install hint, and `uv` continues to download itself automatically when missing.
- [ ] The packages include app metadata (name `Deep Dive`, version, app icon from `assets/icon/deep-dive-icon-1024.png`, T3 Code-style `.dmg` drag-to-Applications layout, and Linux `.desktop` entry + AppStream `metainfo.xml`), plus single-instance lock (focusing the existing window when re-launched), remembered window size/position across restarts, and a build-time bundle verification check.
- [ ] Local builds succeed unsigned/ad-hoc without requiring Apple Developer credentials, and optional code-signing/notarization hooks (configured via environment variables, never stored in the repo) are documented.
- [ ] The `.dmg` build is verified on this Mac (bundle layout and packaged startup checked without disturbing the user's real boards or desktop), and the `.deb` build and its package metadata/dependencies are verified (and tested on Linux if available).
- [ ] The README explains both how to build the `.dmg` and `.deb` packages and how a user installs and launches Deep Dive from them on Mac and Linux.
