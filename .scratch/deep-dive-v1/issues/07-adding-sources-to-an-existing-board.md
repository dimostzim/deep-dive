# 07: Adding sources to an existing board

**What to build:** The user adds sources to a board that already has cards, by dropping files anywhere on the board or with a "+" button at the top right, and the board takes the new sources into account. The form for a new board on the list of boards gets a button that opens the same file chooser, so that files can be chosen there as well as dropped.

**Blocked by:** 04 (What the user sees during a run)

**Status:** ready

**Implement with:** `implement`

- [ ] A file of any type dropped anywhere on the board is copied into the board folder as a source.
- [ ] A "+" button at the top right opens a file chooser and adds the chosen files as sources.
- [ ] The form for a new board has an upload button that opens the same file chooser. The chosen files join the list of dropped files, follow the same rules (no folders, no two files with one name) and can be removed from the list in the same way.
- [ ] Adding sources starts a run, or waits if a run is going.
- [ ] Sources are never removed, and the window shows no list of sources.
- [ ] A source with the same name as an existing source does not overwrite it.
- [ ] When the agent program reports that it could not read a source, the status line says so at the end of the run, with the reason.
- [ ] The main tests cover: an added source starts a run, a same-named source does not overwrite, an unread source is reported.
