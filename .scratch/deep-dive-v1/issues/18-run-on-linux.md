# 18: Run on Linux

**What to build:** Deep Dive runs on Linux as it does on the Mac: the window, a run with each of the three agent programs within the same limits, and the board's Python environment.

**Blocked by:** 17 (Install and sign in from the picker)

**Status:** ready

**Implement with:** `implement`

- [ ] Every Mac-only spot that the whole-project review listed is handled: the app's own download of uv (one more row per system and processor, each with its pinned SHA-256), the sandbox around the app's own steps (now a macOS tool), the places where programs are looked for, the install hints (now `brew install …`), and how the app finds the PATH when it is started from the desktop.
- [ ] Each agent program's write limit is tested on Linux as the note of ticket 01 tested it on the Mac, and a run is refused where the limit cannot be had.
- [ ] The board's Python environment works where the file system cannot clone files; the README says what a board then costs on disk.
- [ ] Stop kills the whole process tree of a run on Linux.
- [ ] The main tests pass on Linux, and the real-run test passes there for each agent program that is installed.
- [ ] The README says how to install and start the app on Linux.
