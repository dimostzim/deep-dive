# 30: Softer charcoal-gray dark mode, warm off-white beige light mode, and top-left Deep Dive brand mark

**What to build:** Refine Deep Dive's dark and light themes so figures sit comfortably without harsh contrast (charcoal-gray dark mode instead of near-black; warm off-white/beige light mode instead of stark white), and show the Deep Dive app icon + "Deep Dive" name in the top-left of the top bar.

**Blocked by:** 19, 23, 24

**Status:** ready

**Implement with:** `implement`

- [ ] **Softer dark mode (charcoal-gray instead of near-black):**
  - Shift dark-mode canvas, card, surface, top-bar, popover, and composer colors in `src/renderer/styles.css` (and matching `src/server/card-page.ts` / `CARD_STYLE` card wrapper if needed, without changing the `#ffffff` Nature figure canvas rule inside computed `<svg>` figures) from near-black to a balanced charcoal-gray palette (e.g. canvas around `#1f2126`, card/panel surfaces around `#272a30`, elevated popovers around `#2d3138`, soft neutral borders) so bright `#ffffff` scientific figures do not clash harshly against the background while maintaining crisp AA+ text legibility.
  - Update Electron's dark `BrowserWindow` initial `backgroundColor` in `src/main/main.ts` (and `index.html` theme bootstrap if present) to match the new charcoal-gray dark canvas so there is no dark-flash mismatch on startup.
- [ ] **Warm off-white / beige light mode:**
  - Shift light-mode canvas, surfaces, borders, top-bar, popovers, and composer in `src/renderer/styles.css` (and card wrapper in `src/server/card-page.ts` / `CARD_STYLE` where appropriate, keeping computed `<svg>` `#ffffff` figure backgrounds intact) to a warm off-white / subtle beige paper palette (e.g. canvas around `#f5f1e8`, card surfaces around `#fbf9f4`, subtle warm borders around `#e2dbd0`, elevated popovers `#fcfaf5`).
  - Update Electron's light `BrowserWindow` initial `backgroundColor` in `src/main/main.ts` to match the warm off-white canvas.
- [ ] **Top-left Deep Dive icon and name:**
  - Bundle or serve `assets/icon/deep-dive-icon.svg` (or a crisp small icon asset from `assets/icon/`) cleanly offline through the existing renderer asset pipeline (CSP-compliant, zero external requests).
  - Display the Deep Dive icon (e.g. `20–22 px`, rounded) and **"Deep Dive"** wordmark in the top-left of `.top-bar`:
    - On the board list view: `[icon] Deep Dive` at the left of the top bar.
    - On the board view: clickable `[icon] Deep Dive` button (returns to the board list, keeping clear keyboard/screen-reader accessibility and `no-drag` on macOS) followed by `/ <Board Title>` (truncating the board title gracefully on narrow viewports so top-right controls never wrap or overflow).
  - Keep macOS traffic-light clearance (`:root[data-platform="darwin"] .top-bar` `padding-left: 84px`, `-webkit-app-region: drag`, interactive buttons `no-drag`) and Linux/browser `padding-left: 14px` intact.
- [ ] Keep all Ticket 14/20 computed card checker invariants intact (`LEGACY_CARD_STYLES` if `CARD_STYLE` changes), 0 iframe reloads, and dark/light theme toggle + persistence working cleanly.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), plus headless Playwright Chromium screenshots visually inspected in both dark and light mode at `1440px` and `800px` (both board list and board view, including computed figures on the board and enlarged).
