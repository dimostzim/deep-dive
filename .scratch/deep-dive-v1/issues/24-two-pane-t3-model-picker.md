# 24: Two-pane T3 Code-style model picker (providers left, models right)

**What to build:** Redesign the agent program & model picker popover to match T3 Code's crisp two-pane selector: providers listed on the left pane, and the selected provider's models, effort selector, and inline Install / Sign in flows on the right pane.

**Blocked by:** 17, 21, 22

**Status:** ready

**Implement with:** `implement`

- [ ] Inspect `pingdotgg/t3code`'s model picker UI (`apps/web/src/components/` model/provider picker) and implement a clean two-pane popover in `src/renderer/AgentProgramPicker.tsx` and `src/renderer/styles.css`:
  - **Left pane (providers):** Lists `Claude Code`, `Codex`, and `Antigravity` with clear availability status dots/badges and active/hovered highlight. Hovering or clicking a provider selects it in the left pane and immediately shows its details on the right pane.
  - **Right pane (models & setup):** For an available provider, lists its models cleanly with inline effort level selection (`low` / `medium` / `high` / etc., matching each model's supported levels) and active checkmark; for an unavailable provider (`not-installed` or `not-signed-in`), shows the clear reason and inline `Install` or `Sign in` button, progress/spinner, masked code paste input, and error + selectable manual command box.
- [ ] Keep all Ticket 17 setup guarantees (abandoned start cancellation, SSE progress/error recovery, custom command refusal, zero secret leakage), Ticket 21 optimistic instant selection & rollback, and Ticket 22 revision-ordered cached status + SSE live refresh 100% intact.
- [ ] Works cleanly on both wide (`1440 px`) and narrow (`800 px`) viewports in dark and light mode without clipping off-screen, with full keyboard navigation (Escape closes, Tab/Arrow navigation works cleanly) and clear ARIA labels.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`) plus headless Playwright Chromium visual & interactive verification in dark and light mode.
