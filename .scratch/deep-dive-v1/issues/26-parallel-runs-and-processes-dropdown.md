# 26: Parallel analyses and subagent runs with running-processes dropdown

**What to build:** Remove the 3-slot queue bottleneck so requested analyses (fast or slow) and targeted board tasks run in parallel right away without waiting in a queue, and replace the top-right jump-only counter with a crisp dropdown listing every running process with status, live timer, jump-to-card, and per-item Stop.

**Blocked by:** 23, 25

**Status:** ready

**Implement with:** `implement`

- [ ] **No artificial 3-slot queue for background analyses:** In `src/server/analysis-controller.ts`, pressing `Run` on any number of analysis suggestion cards starts each analysis immediately in parallel (keeping `BoardPythonManager`'s per-board environment mutex & active-analysis guard so package installs never race and `python/env` stays protected; keeping a sensible safety ceiling only against accidental runaway loops if needed, e.g. `>= 16` concurrent analyses instead of `3`).
- [ ] **Parallel targeted subagent runs:** In `src/server/run-controller.ts`, allow independent targeted runs (e.g., turning a finished background analysis into a computed card, remaking a card, or running a web search) to run concurrently alongside each other without waiting behind an unrelated long run, while keeping board metadata writes (`card-order.json`, `interaction-log.jsonl`, `interest-profile.md`) serialized/atomic and preventing duplicate concurrent runs for the same target card. General board runs (e.g. full board update / new sources) still coordinate cleanly without corrupting board files.
- [ ] **Running processes dropdown:** Clicking the top-right running counter/pill opens a T3 Code-style dropdown popover listing **every active process** on the board (all running background analyses and active runs):
  - Each row shows the process/card title, kind badge (`Analysis` / `Run`), live status + tabular elapsed timer, a click action to scroll to & highlight that card on the board, and an inline **Stop** button to stop just that process (plus a `"Stop all"` action when 2+ processes are active).
  - Updates live via SSE without closing the dropdown, closes on Escape / outside click, and disappears cleanly when 0 processes are running.
- [ ] All existing sandbox write-limits, process-group Stop cleanup, `server.close()` teardown, and durable `"Waiting for result card"` / `"Failed"` states remain 100% intact on both macOS and Linux.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), including tests verifying 4+ analyses start immediately in parallel, parallel targeted runs complete cleanly without clobbering `card-order.json`, and headless Chromium dark/light verification of the Running processes dropdown.
