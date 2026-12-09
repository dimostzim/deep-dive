// The agent program the app runs: Claude Code, or, for development, the fake agent program.

import { setTimeout } from "node:timers/promises";
import type { AgentProgram } from "./agent-program.ts";
import { ClaudeCodeConnection } from "./claude-code.ts";
import { FIXED_CARDS } from "./fake-cards.ts";
import { FakeAgentProgram } from "./fake-agent-program.ts";

// The fake agent program pauses this long after each file, so that its cards appear one by one.
const FAKE_PAUSE_MS = 800;

/** Claude Code is found as `claude` on the PATH. */
export function createAppAgentProgram(isFake: boolean): AgentProgram {
  return isFake ? new FakeAgentProgram(FIXED_CARDS, () => setTimeout(FAKE_PAUSE_MS)) : new ClaudeCodeConnection("claude");
}
