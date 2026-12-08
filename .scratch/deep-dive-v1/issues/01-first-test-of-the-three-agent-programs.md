# 01: First test of driving the three agent programs

**What to build:** A small script, outside the app, that starts Claude Code, Codex and Antigravity without a window in a test folder and shows that Deep Dive can drive each of them. The result is a short note that says, per agent program, what works, what does not, and what the shared connection in the app has to offer. The rest of the design rests on this working (decision record 0001).

**Blocked by:** None (can start immediately)

**Status:** ready

**Implement with:** `implement`

- [ ] For each of Claude Code, Codex and Antigravity, the script starts a fresh session in its non-interactive mode in an empty test folder, using the sign-in already on the machine, and the agent program writes one small file there.
- [ ] The script reads the agent program's progress while the run is going, not only at the end.
- [ ] The script lists the models and effort levels each agent program offers, and starts a run with a chosen model and effort.
- [ ] The script stops a run in the middle, and the agent program's process is gone afterwards.
- [ ] Each agent program runs with write access limited to the test folder, with web access, and without asking for approval of each step. An attempt to write outside the test folder fails.
- [ ] If an agent program has no usable non-interactive mode (Antigravity is the least known), the note names the alternative that works, for example the protocol mode through which T3 Code drives it.
- [ ] The note states, per agent program, the command or library used, the version tested, and every limit found.
- [ ] The note proposes the four operations of the shared connection (list models and effort levels, start a run, report progress, stop) in a form all three agent programs can meet.
