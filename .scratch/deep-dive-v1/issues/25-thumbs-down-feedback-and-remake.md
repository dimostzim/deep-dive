# 25: Thumbs-down feedback popover (remove, send to end, or remake with prompt)

**What to build:** Clicking thumbs down on a card asks the user what to do instead of immediately deleting it: the user can **Remove** it (and update board memory), **Send to end** (push it to the bottom of the board without deleting it), or **Remake** it with a prompt describing what they would like instead (e.g. split a crammed panel, change the plot, or fix a crop).

**Blocked by:** 23

**Status:** ready

**Implement with:** `implement`

- [ ] Clicking **Thumbs down** on a board card or enlarged card opens a clean, snappy popover/dialog (anchored cleanly without clipping, never reloading iframes) instead of immediately removing the card.
- [ ] The popover offers three clear choices plus quick-select chips and an auto-growing feedback prompt:
  1. **Remove** (drop & update memory, with optional reason and quick chip `"Not interested in this topic"`): removes the card from the board (adding it to `removed-cards.json` and stopping any active background analysis for it), logs `{ action: "thumbs-down", cardId, reason }` in `interaction-log.jsonl`, and ensures the next board run updates `interest-profile.md` with what to leave out based on the user's stated reason.
  2. **Send to end** (move to bottom without deleting): unpins the card if pinned, persists it as demoted (e.g. `demoted-cards.json` or an ordered demoted list in the board folder so it stays at the end of the board across reloads, after all pinned and regular cards), logs `{ action: "send-to-end", cardId, reason? }` in `interaction-log.jsonl`, and moves the card to the end of the board immediately (optimistically, with 0 iframe reloads). Pinning or thumbs-upping a demoted card later clears its demoted status cleanly.
  3. **Remake with prompt** (tell the agent what you'd like, with quick chips such as `"Too crammed — split into clearer panels"` and `"Fix crop or readability"`, plus a multi-line feedback textarea): keeps the card visible with a subtle `"Remaking…"` state, records `{ action: "remake-card", cardId, feedback }` in `interaction-log.jsonl`, and triggers an agent run focused on remaking/splitting that card according to the user's feedback (updating or replacing it cleanly without deleting it up front).
  4. **Cancel / Escape**: closes the popover without modifying the card.
- [ ] Server API supports:
  - `POST /api/boards/:boardId/cards/:cardId/thumbs-down` (`{ reason?: string }`, keeping empty-body backwards compatibility),
  - `POST /api/boards/:boardId/cards/:cardId/send-to-end` (`{ reason?: string }`), exposing `isDemoted` (or `demotedOrder`) on `CardView` so `placeBoardCards` always places pinned cards first, normal cards next, and sent-to-end cards last,
  - `POST /api/boards/:boardId/cards/:cardId/remake` (`{ feedback: string }`).
- [ ] `run-instruction.ts` and `fake-agent-program.ts` handle `remake-card` requests cleanly (remaking or splitting the target card based on the user's exact feedback), treat `send-to-end` as lower-priority context (not deleted), and honor `thumbs-down` reasons when updating `interest-profile.md`.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), including unit/server tests for remove-with-reason, send-to-end ordering/persistence/clearing on pin or thumbs-up, remake, cancel, and headless Chromium dark/light verification.
