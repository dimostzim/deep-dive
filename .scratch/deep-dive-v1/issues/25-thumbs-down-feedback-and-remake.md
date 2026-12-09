# 25: Thumbs-down feedback popover (remake card vs remove and update memory)

**What to build:** Clicking thumbs down on a card asks the user *why* instead of immediately deleting it: the user can either ask the system to remake/improve the card based on their feedback (e.g. split a crammed panel or fix a crop) OR drop the card and update the board's interest profile / memory with the reason.

**Blocked by:** 23

**Status:** ready

**Implement with:** `implement`

- [ ] Clicking **Thumbs down** on a board card or enlarged card opens a clean, snappy popover/dialog (anchored cleanly without clipping) instead of immediately removing the card.
- [ ] The popover offers two clear actions plus a quick-select reason / free-text input:
  1. **Remake card** (with quick chips such as `"Too crammed — split into clearer panels"` and `"Fix crop or readability"`, plus a multi-line feedback box): keeps the card visible with a subtle `"Remaking…"` state, records `{ action: "remake-card", cardId, feedback }` in `interaction-log.jsonl`, and triggers an agent run focused on remaking/splitting that card according to the user's feedback (updating or replacing it cleanly without deleting it up front).
  2. **Remove & update memory** (with quick chip `"Not interested in this topic"` plus optional reason): removes the card from the board (adding it to `removed-cards.json` and stopping any active background analysis for it), logs `{ action: "thumbs-down", cardId, reason }` in `interaction-log.jsonl`, and ensures the next board run updates `interest-profile.md` with what to leave out based on the user's stated reason.
  3. **Cancel / Escape**: closes the popover without modifying the card.
- [ ] Server API supports both `POST /api/boards/:boardId/cards/:cardId/remake` (`{ feedback: string }`) and `POST /api/boards/:boardId/cards/:cardId/thumbs-down` (`{ reason?: string }`, keeping empty-body backwards compatibility).
- [ ] `run-instruction.ts` and `fake-agent-program.ts` handle `remake-card` requests cleanly (remaking or splitting the target card based on the user's exact feedback) and honor `thumbs-down` reasons when updating `interest-profile.md`.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), including unit/server tests for remake, remove-with-reason, cancel, and headless Chromium dark/light verification.
