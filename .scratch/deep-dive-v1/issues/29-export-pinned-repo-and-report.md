# 29: Export pinned cards into a reproducible repository and scientific report

**What to build:** Let the user export all pinned cards on a board into a clean, self-contained reproducible repository (optionally initialized with `git`) containing all referenced source files, extracted figures, standalone runnable Python scripts, pinned package requirements, reproduction instructions, and a structured scientific report (`REPORT.md`).

**Blocked by:** 27

**Status:** ready

**Implement with:** `implement`

- [ ] Add an **"Export pinned"** button in the board top bar (shows the pinned count when `>= 1` card is pinned, disabled with a tooltip when no cards are pinned) opening a compact export modal with:
  - **Report title** (defaults to the board title),
  - **Optional research summary / notes** (pre-filled or optional),
  - **Destination folder** selector (uses a native folder chooser via Electron IPC `chooseExportFolder` with a text-input fallback in standalone browser mode),
  - **Initialize git repository** toggle (checked by default),
  - **Synthesize narrative report with active agent** toggle (unchecked by default so basic export is instant and deterministic; when checked, runs the board's active agent program *inside the board folder* to synthesize `work/export-report.md` from the pinned cards, then embeds that narrative into the exported `REPORT.md` while keeping the provenance appendix intact).
- [ ] Add `POST /api/boards/:boardId/export-pinned` accepting `{ destinationFolder, title?, notes?, initGit?, synthesizeReport? }`:
  - Returns `400` when the board has no pinned cards or `destinationFolder` is invalid/relative/inside the board folder or app data folder.
  - Creates a dedicated new folder inside `destinationFolder` (using a sanitized slug of the title, appending `-2`, `-3`, ... if needed so it never overwrites existing files).
  - Performs strictly confined reads from the board folder (never following symlinks outside the board folder).
  - Exports:
    - `README.md` with directory guide and exact `uv` reproduction steps,
    - `REPORT.md` with board title, notes/interest profile, every pinned card in board order (title, text, relative figure link `figures/<cardId>.<ext>`, provenance, caption/reasoning), and a methods/reproducibility table,
    - `manifest.json` recording board metadata, exported cards, sources, scripts, figures, and package versions,
    - `sources/` containing copies of only the source files referenced by the pinned cards (`inputFiles` on computed cards, `source` on extracted cards),
    - `scripts/` containing one standalone `<cardId>.py` per pinned computed card, `figure_style.py` (when any computed card is exported so `import figure_style` works offline), and `run_all.py` to execute all scripts in order from the repository root,
    - `figures/` containing extracted visuals for pinned cards (`<cardId>.svg` for inline SVG figures with proper XML header; decoded `<cardId>.png`/`.jpg`/`.webp` for embedded image cards with size/MIME validation),
    - `requirements.txt` and `pyproject.toml` merging `packageVersions` across pinned computed cards (recording any cross-card version conflicts clearly in `README.md` and `manifest.json`),
    - `.gitignore` ignoring `.venv/`, `__pycache__/`, and `.DS_Store`.
  - When `initGit` is true and `git` is available, initializes a git repository in the new export folder and creates an initial commit (`initial export of pinned deep dive cards`, without AI co-author trailers; falls back gracefully with a status note if `git` is unavailable).
- [ ] Add Electron preload/IPC helpers `chooseExportFolder` (`dialog.showOpenDialog` with `openDirectory` + `createDirectory`) and `openExportFolder` (`shell.openPath` strictly on the exported directory returned by the server) so the success state in the modal lets the user open the exported folder directly.
- [ ] Update `src/agent-programs/fake-agent-program.ts` and `src/server/run-instruction.ts` to support the optional `synthesizeReport` path cleanly.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), including tests verifying:
  - complete export structure, deterministic `REPORT.md`, figure extraction (SVG + PNG), and `requirements.txt` / `pyproject.toml`,
  - actually running the exported `scripts/run_all.py` inside the exported folder in a test,
  - symlink/path-traversal refusal and non-overwriting destination handling,
  - `initGit: true` creating a clean git repository,
  - `synthesizeReport: true` with the fake agent program staying strictly inside the board sandbox,
  - headless Chromium dark/light verification of the `"Export pinned"` button and modal.
