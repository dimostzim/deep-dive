# Deep Dive v1

Terms in this spec are defined in `GLOSSARY.md`. The two decision records in `docs/adr/` apply.

## Problem Statement

A scientist who is working on a question collects papers and data files, and the connections between them stay in the scientist's head. Tools that read a set of papers answer in text, so the figures, tables and numbers that carry the evidence are lost behind paragraphs. The scientist also has to ask every question explicitly, so a connection that the scientist did not think of is never shown.

## Solution

Deep Dive is a desktop app for the Mac. The user creates a board and drops sources on it. An agent program installed on the user's machine reads the sources and fills the board with cards, each of which leads with a picture. The user scrolls the board from the most important card to the least important one, gives thumbs up or thumbs down, pins cards and types prompts. The tool keeps an interest profile for the board, and in every run the agent program uses the interest profile to reorder the cards and to add cards.

## User Stories

Boards and sources

1. As a scientist, I want the app to open on a list of my boards, so that I can return to a project.
2. As a scientist, I want to create a board by giving it a name and either dropping files or choosing them with an upload button, so that starting a project takes one step.
3. As a scientist, I want to write one optional line about what I am looking for when I create a board, so that the first run is directed at my question.
4. As a scientist, I want the agent program to work out the topic from the sources when I leave that line empty, so that I can start without a question.
5. As a scientist, I want to drop any type of file on the board, so that I do not have to convert my data first.
6. As a scientist, I want a "+" button at the top right that opens a file chooser, so that I can add sources without dragging.
7. As a scientist, I want adding a source to an existing board to start a run, so that the board takes the new source into account.
8. As a scientist, I want every source to be kept, so that nothing I added disappears.
9. As a scientist, I want to be told on the status line at the end of a run when a source could not be read, so that I know it was not used.
10. As a scientist, I want everything that belongs to a board to be in one folder on my disk, so that I can open, copy and back up a board without the app.

Cards

11. As a scientist, I want extracted cards that show a figure, a table or a piece of code from a source, so that I see the evidence itself.
12. As a scientist, I want an extracted card to be a crop of the original page, so that I never look at a redrawn version with guessed values.
13. As a scientist, I want computed cards that show new results calculated from my data files, so that I see what my data adds to the papers.
14. As a scientist, I want a figure to be recreated as an interactive computed card when its numbers are in a data file on the board, so that I can inspect values that a static figure hides.
15. As a scientist, I want the original figure to stay reachable from such a recreated card, so that I can compare the two.
16. As a scientist, I want insight cards that state what the model concludes from connecting sources or cards, so that I see connections I did not ask about.
17. As a scientist, I want an insight card to be able to state that no connection exists, so that an absence is reported as a result.
18. As a scientist, I want an insight card to show small versions of the cards it rests on with at most two sentences, so that the claim is tied to pictures.
19. As a scientist, I want suggestion cards that propose a paper I do not have, with the reason, so that I find literature I would have missed.
20. As a scientist, I want an "Add as source" button on a suggested paper that downloads an open-access PDF or asks me for the file, so that following a suggestion takes one click.
21. As a scientist, I want a suggested paper to show its key figure when one can be fetched, so that the card is visual.
22. As a scientist, I want suggestion cards that propose an analysis, with a "Run" button, so that I decide about analyses that take long.
23. As a scientist, I want an analysis that is expected to take under 10 minutes and uses only files in the board folder to be run without asking, so that quick results simply appear.
24. As a scientist, I want every card to lead with a picture, so that the board stays visual.
25. As a scientist, I want all cards to share one style, so that the board reads as one thing.
26. As a scientist, I want the size of each card to fit its content, so that a wide table and a short statement each look right, and I want the cards to fill the width of the board like a pinboard, so that no part of the board stays empty.
27. As a scientist, I want the agent program to decide how many cards to make from the amount of sources, so that a small board is not padded and a large board is not flooded.
28. As a scientist, I want interactive cards with tooltips and zoom, so that I can read values off a plot.

Looking at one card

29. As a scientist, I want a click on a card to enlarge it, so that I can study it.
30. As a scientist, I want the enlarged card to show one line of origin, such as the paper and figure number or the data file it was computed from, so that I know where it came from at a glance.
31. As a scientist, I want the full card record to appear only when I click the line of origin or ask for it, so that the view shows only what is interesting.
32. As a scientist, I want the enlarged card to have a prompt box that already holds one follow-up question, so that I can go deeper with one click.
33. As a scientist, I want to edit that question before sending it, so that I can ask my own question about the card.
34. As a scientist, I want the card record to say which agent program and model made the card and when, so that I can judge it later.
35. As a scientist, I want the card record of a computed card to hold the code, the input files and the package versions, so that the result can be checked.
36. As a scientist, I want the card record of an extracted card to hold the source, the page and the figure or table number, with a button that opens the PDF at that page, so that I can read the context.

Interaction and order

37. As a scientist, I want to give a card a thumbs up and to take it back with a second click, so that the tool learns what interests me and a mistaken click can be undone.
38. As a scientist, I want a thumbs down to remove a card from the board, so that I do not see it again.
39. As a scientist, I want a removed card to stay removed in later runs, so that the agent program does not make it again.
40. As a scientist, I want to bring a removed card back by asking in a prompt, so that a mistake can be undone.
41. As a scientist, I want to pin a card, so that it stays at the top of the board.
42. As a scientist, I want my thumbs and pins to be recorded at once, so that the board responds to me immediately.
43. As a scientist, I want the cards ordered from most important to least important, so that scrolling down means decreasing importance.
44. As a scientist, I want the order to change only during a run, so that the board does not reshuffle under my hands.
45. As a scientist, I want cards made in the last run to carry a "New" label, so that I can find what changed.
46. As a scientist, I want cards that become less important to move down and stay on the board, so that only my thumbs down removes a card.

Interest profile and prompts

47. As a scientist, I want a small prompt box at the bottom right for the whole board, so that I can direct the board without choosing a card.
48. As a scientist, I want a prompt to start a run, so that the board changes in response to what I wrote.
49. As a scientist, I want the agent program to rewrite the interest profile in every run from my prompts, thumbs and pins, so that the board follows my interests.
50. As a scientist, I want a button beside the prompt box that opens the interest profile, so that I can read what the tool believes I care about.
51. As a scientist, I want to edit the interest profile, so that I can correct a wrong guess.
52. As a scientist, I want an "Update board" button, so that I can start a run after giving thumbs and pins without typing a prompt.

Runs

53. As a scientist, I want cards to appear one by one as they are finished, so that I can start reading during a long run.
54. As a scientist, I want a status line that says what the agent program is doing, with the elapsed time, so that I know the run is alive.
55. As a scientist, I want a "Stop" button, so that I can end a run that is going in the wrong direction.
56. As a scientist, I want a prompt that I send during a run to wait until the run ends, so that I can keep typing.
57. As a scientist, I want a failed analysis to make no card and to be written to the run's log, so that the board holds only results.

Agent program and model

58. As a scientist, I want a picker at the bottom right for the agent program, the model and the effort, so that I choose what works on my board.
59. As a scientist, I want to choose between Claude Code, Codex and Antigravity, so that I can use the subscriptions I already have.
60. As a scientist, I want to change the agent program before any run, so that I can move a board from one agent program to another without losing what the board has learned.
61. As a scientist, I want the window to have no side bars, menus or lists besides the board, so that the cards have the whole screen.
62. As a scientist, I want a toggle at the top right for light and dark mode, so that I can read the board in either.
63. As a scientist, I want the figures the agent program draws to follow the Nature figure specifications, so that they are readable and close to publishable.

Safety

64. As a scientist, I want the agent program to write only inside the board folder, so that a source with hidden instructions cannot damage my other files.
65. As a scientist, I want each board to have its own Python environment inside its folder, made with uv, so that the packages of one board cannot break another board or my own environments, and so that the first analysis starts within seconds.
66. As a scientist, I want a run to proceed without asking my permission for each step, so that I can leave it working.
67. As a scientist, I want a long analysis that I start from a suggestion card to work in the background, with its state shown on the card, so that the board keeps answering my prompts while it works.
68. As a scientist, I want several long analyses of one board to work at the same time, so that I do not wait for one before I start the next.
69. As a scientist, I want a counter at the top right that shows how many analyses are working and leads me to their cards, so that I see their state without a list beside the board.
70. As a scientist, I want to install an agent program and sign in to it from the picker, so that I need no terminal to get started.
71. As a scientist, I want to run Deep Dive on Linux as on the Mac, so that I can use it on a workstation.
72. As a scientist, I want to install Deep Dive from a Mac `.dmg` or a Linux `.deb`, so that I do not need Node.js or a terminal to install and launch the app.

## Implementation Decisions

Shape of the app

- Deep Dive is an Electron window with a built-in local server, written in TypeScript, for the Mac only. T3 Code (MIT licence) is the model for this shape. Deep Dive is a new small app and is not a fork of T3 Code.
- Python is used only in the analyses that the agent program writes.
- Deep Dive drives an installed agent program and does not call model APIs with keys (decision record 0001).

Board folder

- A board is one folder. It holds the sources, one HTML file per card, one card record per card, the interest profile, a log of the user's prompts, thumbs and pins, the list of removed cards, the card order, a log per run, and the board's Python environment.
- The board folder is the only place where a board's state lives. The server reads the board from the folder and writes the user's actions to it.
- The files of a removed card are kept in the board folder.

Modules

- Board store. It creates boards, copies dropped files into the board folder, reads the cards, card records, order and interest profile, and writes thumbs, pins, removals and prompts.
- Run controller. It starts a run when the user sends a prompt, adds a source or presses "Update board". It holds a prompt sent during a run until the run ends, reports status and elapsed time, and stops a run on request. A run has no time limit.
- Agent program connection. One small piece of code per agent program behind one shared interface with four operations: list the models and effort levels, start a run in a folder with an instruction, a model and an effort, report progress, and stop. Each run starts the agent program in its non-interactive mode.
- Run instruction. The fixed text given to the agent program in every run. It states the card kinds, the rules for cards, the card record each kind needs, the files to read and the files to write.
- Card checker. It checks every card file that appears during a run. A card is shown only if it has a card record, leads with a picture, and, for an extracted card, points at a page that exists in a source.
- Board view. It shows the cards in order, the "New" label, pinned cards on top, the enlarged card with its line of origin and prompt box, the prompt box and picker at the bottom right, the "+" button at the top right, and the status line during a run.

Runs

- Every run starts a fresh session of the chosen agent program, which reads the interest profile, the list of cards, the list of removed cards and the log of the user's prompts, thumbs and pins from the board folder (decision record 0002).
- In a run the agent program rewrites the interest profile, writes the card order, writes new cards with their card records, and may change the size of existing cards.
- The agent program decides the number of cards from the amount of sources. There is no fixed limit.
- The agent program may search the web during a run and may download a suggested paper into the board folder when the user presses "Add as source".
- An analysis is run without asking when the agent program expects it to finish in under 10 minutes using only files in the board folder. Any other analysis becomes a suggestion card with a "Run" button.
- When the user presses "Run" on a suggestion card for an analysis that needs specific public data files not yet in the board folder, the agent program may download those specific public data files into the board's sources folder without overwriting any existing source (picking a file name that is not taken), and records their file names in the computed card's card record.
- The agent program runs with write access limited to the board folder, with free web access, and without step-by-step approval. Each connection maps this to the agent program's own permission settings.
- The agent program installs missing packages into the board's Python environment and writes the package versions into the card record of each computed card. The environment is made with uv. The packages that uv downloads are kept in one cache folder of the app, shared by all boards; this folder is the only place outside the board folder that a run may write to. Packages that no computed card on the board uses any more are removed from the environment.

Cards

- A card is a self-contained HTML page. The window shows it in a frame that allows scripts and denies access to the app and to other cards, following T3 Code's design for agent-written HTML.
- All cards use one shared style, which the run instruction fixes.
- A figure that the agent program draws follows the Nature figure specifications (https://research-figure-guide.nature.com/figures/preparing-figures-our-specifications/ and its page on building figure panels):
  - sans-serif text in Arial or Helvetica, 10 to 14 px, with panel labels in 15 px bold upright lowercase (a, b, c);
  - the colour-blind-safe palette of Wong (2011): black #000000, orange #e69f00, sky blue #56b4e9, bluish green #009e73, yellow #f0e442, blue #0072b2, vermillion #d55e00, reddish purple #cc79a7;
  - no red and green combinations and no rainbow scales;
  - no background gridlines, drop shadows, patterns or decorative elements, and solid colours to separate groups;
  - axis lines and tick marks present, and axis labels with the unit in parentheses;
  - no coloured text, keys instead, and text contrast above 4.5:1;
  - scale bars on images, never magnification factors.
- Instead of fixed print widths (89 mm / 183 mm), the figure is sized to match its card width on the 4-column desktop board (standard canvas widths 300, 650, 1000 and 1350 SVG units for card widths 1–4, ±20%, height 80–960 and at most 2× the width) so axis and label text renders at a consistent, readable on-screen size across all four card widths.
- On wide desktop windows the board has four columns (stepping down to 3, 2 and 1 columns as the window narrows); cards span 1, 2, 3 or 4 columns (25%, 50%, 75% or 100%) and fill the width of the board like a pinboard. In narrow windows, wide figures shrink to fit on board tiles without horizontal scrollbars and scroll horizontally at a readable minimum scale when enlarged.
- The figure is drawn on a light background in both light and dark mode, as the crops in extracted cards are.
- An extracted card is never restyled.
- An extracted card is a crop of the original page. The card record of an extracted card of a figure or a table holds the caption, copied word for word from the source; when the card is one panel of a figure with several panels, it holds the part of the caption about that panel. The enlarged card shows the caption. A figure is recreated only from a data file in the board folder, and the result is a computed card whose card record points at the original figure.
- Every card has one follow-up question, written when the card is made, which fills the prompt box of the enlarged card.
- The card record holds the agent program, the model and the date for every card, and per kind: for an extracted card the source, page and figure or table number; for a computed card the code, input files and package versions; for an insight card the cards it rests on and the reasoning in a few sentences; for a suggestion card the reason and the link.
- Insight cards get no automatic second check.

Interaction

- The interactions are thumbs up, thumbs down, pin and a typed prompt. Scrolling and hovering are not tracked.
- Thumbs and pins are written to the board folder at once. A pin moves the card to the top at once, and a thumbs down removes the card at once. The interest profile and the order of the other cards change only in a run.
- The user reads and edits the interest profile as plain text.

Look of the app

- The app looks as plain as T3 Code and uses T3 Code's default fonts: the system font, then Inter, for text, and the system monospaced font for code.
- The app is dark by default. Highlights and details are in shades of blue.
- A toggle at the top right switches between light and dark mode. The background is off-white in light mode and off-black in dark mode.

## Testing Decisions

A good test here drives the app from outside and checks what the user would see or what is in the board folder. It does not check how the server is organised inside.

- Main tests, at the server with a fake agent program. A test sends the actions the window would send (create a board, drop a file, thumbs down, pin, send a prompt, press "Stop") and checks the board the server reports and the files in the board folder. The fake agent program writes fixed card files, so these tests are fast, free and repeatable. They cover: pinned cards on top, the "New" label, a removed card stays removed, thumbs and pins recorded at once, a prompt sent during a run waits, a stopped run leaves the board readable, and a card without a card record is not shown.
- Tests with a real agent program. One test per agent program (Claude Code, Codex, Antigravity) starts a real run on a tiny board with one short PDF and one small table. It checks that the run finishes and that every card passes the card checker. These tests are slow and cost money, so they are run by hand.
- The window gets no automatic tests in v1.
- Whether the cards are interesting and the order makes sense is judged by the user.
- v1 is done when, on a board made from 5 papers of the user's choice and one data table, all four card kinds appear, every card opens its card record, and two prompts in a row visibly change the order and add cards.
- The repository is empty, so there is no prior art for tests.

## Out of Scope

- Sharing a board.
- Exporting a card as an image.
- A button to re-run a computed card.
- Analyses on the biogemt nodes. Everything lives in the board folder on the Mac.
- More than one user, accounts.
- Windows. (Linux is planned after v1, as ticket 18.)
- Running the agent programs with sessions kept open, as T3 Code does; every run starts each agent program afresh.
- Agent programs other than Claude Code, Codex and Antigravity, and model APIs with keys.
- Removing a source, and any list of sources or of removed cards in the window.
- A "Rising" label, a confidence label, and tracking of scrolling.
- An agent program that keeps working in the background between runs.
- Limiting what the agent program can read. In v1 only writes are limited to the board folder, because Codex cannot limit reading in the mode it needs. A source with hidden instructions could therefore make the agent program read other files on the Mac and, since it has web access, send them out. This is a known limit of v1.

## Further Notes

- Open by the user's choice: which papers make the first board.
- The Nature specifications give no rule for line widths, legends, error bars or figure backgrounds. Sizing computed figures to match their card width (1–4 columns) for consistent on-screen readability, and drawing them on a light background in both modes, are choices made for this app.
- None of the three agent programs has been driven from Deep Dive yet. Each needs a first test of its non-interactive mode, its model list and its permission settings before it can be promised.
- T3 Code drives Antigravity through Google's command-line agent and has no support for Gemini CLI, which is why Antigravity is the third agent program.
- The mockup image that started the design shows stars, "Rising", "Low confidence" and "Older" labels and an "Ask Deep Dive" card in the grid. The agreed design replaces these with thumbs, a single "New" label and the prompt box at the bottom right.
