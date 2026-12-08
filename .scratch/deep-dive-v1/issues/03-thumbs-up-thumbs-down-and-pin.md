# 03: Thumbs up, thumbs down and pin

**What to build:** The user gives a card a thumbs up or a thumbs down, or pins it, and the board responds at once without a run.

**Blocked by:** 02 (A board filled by a fake agent program)

**Status:** done

**Implement with:** `implement`

- [x] Every card has a thumbs up, a thumbs down and a pin.
- [x] Each of the three is written to the board's log of interactions at once.
- [x] A pinned card moves to the top of the board at once, stays there after a run, and can be unpinned.
- [x] A thumbs up is shown on the card and does not move it.
- [x] A second click on a given thumbs up takes it back, and this is written to the log of interactions.
- [x] A thumbs down removes the card from the board at once.
- [x] A removed card stays removed after later runs and after a restart, and its card file and card record are kept in the board folder.
- [x] The window shows no list of removed cards.
- [x] The main tests cover: recorded at once, pinned cards on top, a removed card stays removed, the files of a removed card are kept.
