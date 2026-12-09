# 22: Warm persistent provider sessions modeled on T3 Code

**What to build:** Wire all three agent programs (Claude Code, Codex, and Antigravity) using `pingdotgg/t3code`'s persistent/warm session protocols so board runs start snappily without paying cold CLI startup on every turn, while strictly preserving every Deep Dive sandbox write limit, safety refusal, Stop/shutdown guarantee, and cross-platform macOS + Linux support.

**Blocked by:** 18 (Run on Linux)

**Status:** ready

**Implement with:** `implement`

- [ ] Inspect `pingdotgg/t3code`'s provider wiring (`apps/server/src/provider/Drivers/AntigravityDriver.ts`, `acp/AntigravityAcpSupport.ts`, `ClaudeProvider.ts` / `ClaudeAdapterV2.ts`, `CodexProvider.ts` / `CodexAdapterV2.ts`) and document the exact protocol choices and differences for Deep Dive in `spikes/agent-programs/NOTE.md`.
- [ ] Wire each of the three agent programs for warm, snappy board runs while keeping every Deep Dive write-limit and safety invariant intact:
  - **Claude Code:** Persistent/warm streaming session (e.g. Claude stream-json bidirectional/warm session or `--resume` / persistent session per board with `--safe-mode` and strict sandbox write limits) so follow-up runs on the same board start immediately without cold restart, while cleanly restarting/resetting when model, effort, or board folder changes or after an error/stop.
  - **Codex:** Persistent `codex app-server` JSON-RPC session per board (reusing the warm process across turns with strict `workspace-write` + `writable_roots` for the board and shared package cache, and clean turn interrupt on Stop).
  - **Antigravity (`agy`):** Persistent `agy acp` (ACP JSON-RPC) session per board where supported — or warm session management matching T3 Code's `AntigravityDriver` — while strictly enforcing Deep Dive's sandbox write-deny rules, `.agents`/`AGENTS.md`/`GEMINI.md` safety refusal, `Verification Required` handling, and URL query/fragment redaction.
- [ ] Adopt T3 Code's cached provider status pattern (`providerStatusCache.ts`) so the agent program picker shows available programs and models immediately from cache while refreshing live in the background.
- [ ] Switching agent program, model, effort level, or closing a board/quitting the app cleanly tears down any warm session with zero orphaned processes and bounded shutdown time (never hanging `server.close()` or `will-quit`).
- [ ] Pressing Stop interrupts the active turn promptly and kills any running child process tree on both macOS and Linux; the next run recovers cleanly (starting fresh if the stopped session is no longer healthy).
- [ ] Every existing write-limit rule (refusing `.agents`/hooks folders, refusing overlapping Antigravity package cache roots, keeping outside writes blocked, redacting verification/sign-in links, keeping board runs independent of background analyses) holds identically on both macOS and Linux.
- [ ] All main tests pass on both macOS and Linux (`biogemt-4`), including stand-in tests for warm multi-turn reuse, model/effort switch tearing down old session, Stop + recovery, crash recovery, and clean shutdown, plus verified real-run checks where signed in and within quota.
