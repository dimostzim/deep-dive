# 21: T3 Code-style frontend polish and snappiness

**What to build:** Upgrade Deep Dive's desktop UI styling, typography, icons, overlays, and interaction responsiveness to match the crisp look and instant snappiness of `pingdotgg/t3code` (`apps/web`), while preserving every existing Deep Dive board, card, suggestion, analysis, and picker capability and keeping computed figures in their clean Nature style.

**Blocked by:** 16, 17, 20

**Status:** ready

**Implement with:** `implement`

- [ ] Inspect `pingdotgg/t3code` (`apps/web/src/index.css` / theme CSS, typography, button/popover/dialog/input styling, icon style, motion/snappiness patterns) first and adopt its refined design language: bundled `@fontsource-variable/inter` (plus crisp monospace font stack for code/commands), `lucide-react` icons replacing ad-hoc text glyphs where cleaner, sharp layered dark and light surface/border/accent tokens, refined focus rings, subtle elevation, and crisp spacing across the top bar, board sidebar/switcher, prompt bar, card chrome, enlarged card dialog, suggestion bar, and agent program picker.
- [ ] Keep all existing user interactions instant and snappy: optimistic UI updates where safe (pin/unpin, thumbs up/down, theme toggle, card enlarge/close, picker selection, prompt submit) with clean rollback on server error; no visible layout jitter, no full-board flicker or iframe reloads on unrelated state updates, and smooth lightweight transitions (respecting `prefers-reduced-motion`).
- [ ] Keep all existing keyboard shortcuts, accessibility roles/labels, ARIA names, focus management (enlarged card focus + Escape + returning focus, focus-stealing card protection), and DOM invariants intact so every existing feature and test continues working cleanly.
- [ ] Computed cards keep their `#ffffff` Nature figure style (`deep-dive-nature-v2`) untouched in both dark and light mode, and extracted cards are never restyled.
- [ ] Preserve both macOS (`data-platform="darwin"` traffic-light inset) and Linux standard-frame top-bar layouts cleanly.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), and headless Playwright Chromium visual checks verify both dark and light themes across board view (1440 px and 800 px), enlarged card, suggestion/analysis states, new-board view, and agent program picker.
