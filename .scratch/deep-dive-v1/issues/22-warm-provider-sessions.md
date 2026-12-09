# 22: Warm persistent provider sessions modeled on T3 Code

**What to build:** Wire all three agent programs (Claude Code, Codex, and Antigravity) using `pingdotgg/t3code`'s persistent/warm session protocols so board runs start snappily without paying cold CLI startup on every turn, while strictly preserving every Deep Dive sandbox write limit, safety refusal, Stop/shutdown guarantee, and cross-platform macOS + Linux support.

**Blocked by:** 18 (Run on Linux)

**Status:** done

**Implement with:** `implement`

- [x] Inspect `pingdotgg/t3code`'s provider wiring (`apps/server/src/provider/Drivers/AntigravityDriver.ts`, `acp/AntigravityAcpSupport.ts`, `ClaudeProvider.ts` / `ClaudeAdapterV2.ts`, `CodexProvider.ts` / `CodexAdapterV2.ts`) and document the exact protocol choices and differences for Deep Dive in `spikes/agent-programs/NOTE.md`.
- [x] Wire each of the three agent programs for warm, snappy board runs while keeping every Deep Dive write-limit and safety invariant intact:
  - **Claude Code:** Persistent/warm streaming session (e.g. Claude stream-json bidirectional/warm session or `--resume` / persistent session per board with `--safe-mode` and strict sandbox write limits) so follow-up runs on the same board start immediately without cold restart, while cleanly restarting/resetting when model, effort, or board folder changes or after an error/stop.
  - **Codex:** Pre-warmed single-run `codex exec --ignore-user-config --ignore-rules` hot spare per board (chosen over `codex app-server` to close the `~/.codex/rules` sandbox bypass without touching `~/.codex/auth.json`).
  - **Antigravity (`agy`):** Pre-warmed single-run `agy --input-format stream-json --sandbox --settings` hot spare per board (chosen over `agy acp` because `agy acp` does not accept `--settings` or `--disable-slash-commands`), while strictly enforcing Deep Dive's sandbox write-deny rules, `.agents`/`AGENTS.md`/`GEMINI.md` safety refusal, `Verification Required` handling, and URL query/fragment redaction.
- [x] Adopt T3 Code's cached provider status pattern (`providerStatusCache.ts`) so the agent program picker shows available programs and models immediately from cache while refreshing live in the background.
- [x] Switching agent program, model, effort level, or closing a board/quitting the app cleanly tears down any warm session with zero orphaned processes and bounded shutdown time (never hanging `server.close()` or `will-quit`).
- [x] Pressing Stop interrupts the active turn promptly and kills any running child process tree on both macOS and Linux; the next run recovers cleanly (starting fresh if the stopped session is no longer healthy).
- [x] Every existing write-limit rule (refusing `.agents`/hooks folders, refusing overlapping Antigravity package cache roots, keeping outside writes blocked, redacting verification/sign-in links, keeping board runs independent of background analyses) holds identically on both macOS and Linux.
- [x] All main tests pass on both macOS and Linux (`biogemt-4`), including stand-in tests for warm reuse, model/effort switch tearing down old session, Stop + recovery, crash recovery, and clean shutdown, plus verified real-run checks where signed in and within quota.
