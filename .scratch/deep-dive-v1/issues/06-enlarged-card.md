# 06: Enlarged card

**What to build:** A click on a card enlarges it and shows only what is interesting: the card, one line of origin, and a prompt box that already holds a follow-up question. The full card record appears only on request.

**Blocked by:** 05 (Prompt box and interest profile)

**Status:** ready

**Implement with:** `implement`

- [ ] A click on a card enlarges it, and the enlarged card can be closed again.
- [ ] The enlarged card shows one line of origin taken from the card record, for example the paper and figure number, the data file it was computed from, or the number of cards it rests on.
- [ ] A click on the line of origin shows the full card record: the agent program, the model and the date for every card, and the items of its card kind.
- [ ] For an extracted card, a button opens the PDF at the page named in the card record.
- [ ] For an insight card, each card it rests on can be clicked and opens enlarged.
- [ ] The enlarged card has a prompt box that already holds the card's follow-up question.
- [ ] The user can edit the question. Sending it starts a run about that card, or waits if a run is going.
- [ ] The main tests cover: the line of origin for each card kind, and a prompt sent from a card starts a run that names the card.
