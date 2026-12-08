# 11: Later runs follow the interest profile

**What to build:** After the first run, the board follows the user. In each run the agent program reads what the user did, rewrites the interest profile, reorders the cards and adds cards that fit the user's interests.

**Blocked by:** 03 (Thumbs up, thumbs down and pin), 05 (Prompt box and interest profile), 08 (A real run with Claude Code: extracted cards and insight cards)

**Status:** ready

**Implement with:** `implement`

- [ ] In each run the agent program reads the interest profile, the list of cards, the list of removed cards and the log of the user's prompts, thumbs and pins from the board folder.
- [ ] The agent program rewrites the interest profile from them and keeps the user's own edits of the interest profile.
- [ ] The agent program writes a new card order from most important to least important. Pinned cards stay on top.
- [ ] Cards that become less important move down and stay on the board.
- [ ] The agent program adds cards that fit the interest profile and may change the size of existing cards.
- [ ] The agent program does not make a removed card again.
- [ ] When the user asks in a prompt for a removed card, the card comes back.
- [ ] A prompt sent from an enlarged card leads to cards about that card.
- [ ] Checked by hand on a real board: after two prompts in a row, the order has visibly changed and cards have been added.
