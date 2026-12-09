# 17: Install and sign in from the picker

**What to build:** An agent program that is not installed or not signed in can be installed and signed in from the picker, in the way T3 Code does it. Deep Dive still keeps no sign-in details of its own.

**Blocked by:** 10 (Suggestion cards), 14 (Figure style in computed cards)

**Status:** ready

**Implement with:** `implement`

- [ ] An agent program shown as "not installed" in the picker has an "Install" button. It runs the maker's official install script for that agent program (Claude Code, Codex, Antigravity), shows its progress, and lists the agent program again when it ends.
- [ ] An agent program shown as "not signed in" has a "Sign in" button. It starts the agent program's own sign-in (`claude auth login`, Codex's login, Antigravity's login), opens the sign-in page in the user's browser, and takes a pasted code where the agent program asks for one.
- [ ] Deep Dive never reads, copies or stores sign-in details; they stay with each agent program.
- [ ] A failed install or sign-in is shown in the picker with the reason and the command the user can run by hand.
- [ ] No sign-in link or code reaches a log, the board folder or the status line.
- [ ] How T3 Code does each step is read from its source first (`apps/server/src/provider` in `pingdotgg/t3code`: `VendorCliInstallation.ts`, `ClaudeAuth.ts`, `CodexCliAuth.ts`, `antigravityAuthSupport.ts`), and the note of ticket 01 is extended with what was tested.
- [ ] The main tests cover install and sign-in with stand-in programs: success, failure, and the user closing the picker in the middle.
