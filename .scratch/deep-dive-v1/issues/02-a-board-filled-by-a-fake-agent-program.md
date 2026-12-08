# 02: A board filled by a fake agent program

**What to build:** The first working path through the whole app. The window opens on the list of boards. The user creates a board with a name, dropped files and one optional line about what they are looking for. A run with a fake agent program writes fixed cards into the board folder, and the board shows them in order. This ticket sets up the Electron window, the built-in server, the board folder and the main tests together. It also gives the app its look.

**Blocked by:** None (can start immediately)

**Status:** ready

**Implement with:** `implement`

- [ ] The app starts on the Mac as an Electron window with a built-in server, written in TypeScript.
- [ ] The window opens on the list of boards, and a board can be opened from it and left again.
- [ ] A new board needs a name and dropped files. The optional line becomes the first interest profile.
- [ ] A board is one folder. The dropped files are copied into it as sources, and the board can be read back from the folder alone after the app restarts.
- [ ] A run with the fake agent program writes fixed card files, card records and a card order into the board folder, and the board shows the cards in that order with the sizes the card files ask for.
- [ ] Each card is a self-contained HTML page shown in a frame that allows scripts and denies access to the app and to other cards.
- [ ] A card without a card record is not shown.
- [ ] The app is dark by default, with highlights and details in shades of blue, and uses T3 Code's default fonts (the system font, then Inter, for text).
- [ ] A toggle at the top right switches between light mode with an off-white background and dark mode with an off-black background, and the choice is kept after a restart.
- [ ] The window has no side bars, menus or lists besides the board.
- [ ] The main tests run at the server with the fake agent program: a test sends the actions the window would send and checks the board the server reports and the files in the board folder. Creating a board, running, and the missing-card-record rule are covered.
