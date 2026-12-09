# 27: Add your own custom panel (figure or text card)

**What to build:** Allow the user to add their own custom panel directly to any board — containing text/notes, an uploaded/dropped image or figure (PNG, JPEG, WebP, SVG), or both — rendered cleanly as a first-class board card that agent runs respect and never overwrite.

**Blocked by:** 21

**Status:** ready

**Implement with:** `implement`

- [ ] Add an **"Add panel"** button in the board top bar (beside `+` add source) that opens a clean T3 Code-style modal (`src/renderer/AddCardModal.tsx`) allowing the user to create a custom card:
  - Title (required)
  - Optional text/notes body (multi-line auto-growing textarea)
  - Optional image/figure upload or drag-and-drop (PNG, JPEG, WebP, SVG — embedded cleanly as a self-contained data URI or sanitized inline SVG inside the card HTML, with sensible size cap e.g. 20 MiB and strict sanitization so uploaded SVGs cannot execute scripts)
  - Card width selector (`1`, `2`, `3`, `4` columns; defaults cleanly to `1` for text-only or `2` when a figure is attached)
  - Requires at least a figure or non-empty text body.
- [ ] Extend `src/shared/card-record.ts` and `src/server/card-checker.ts` with a first-class `"user"` card kind (`kind: "user"`, `agentProgram: "User"`, `model: ""`, `date`, `followUpQuestion`, plus `note?: string`, `imageName?: string`) that passes the card checker cleanly (never requiring Nature `deep-dive-nature-v2` SVG rules on user-uploaded figures, and allowing text-only user panels without a lead image).
- [ ] Add `POST /api/boards/:boardId/cards` (confined atomic writes to `cards/<id>.html` and `cards/<id>.json`, prepending the new card to `card-order.json`, emitting `BOARD_CHANGED` SSE, and rejecting traversal/invalid inputs with `400`).
- [ ] Update `src/server/run-instruction.ts` so agent runs explicitly treat `kind: "user"` panels as user-authored content: runs may reference them as context and NEVER overwrite, restyle, or delete them unless the user explicitly asks.
- [ ] User-added cards support enlarge, pin, thumbs up/down, card-specific prompt, and clean dark/light rendering with zero external requests.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`) plus headless Playwright Chromium verification of creating both a text-only panel and a figure+text panel in dark and light mode.
