// The agent programs the app runs: Claude Code and Codex, or, for development, the fake agent program.

import { setTimeout } from "node:timers/promises";
import type { AgentProgram } from "./agent-program.ts";
import { ClaudeCodeConnection } from "./claude-code.ts";
import { CodexConnection } from "./codex.ts";
import { FIXED_CARDS } from "./fake-cards.ts";
import { FakeAgentProgram } from "./fake-agent-program.ts";

// The fake agent program pauses this long after each file, so that its cards appear one by one.
const FAKE_PAUSE_MS = 800;

/** In the order the picker lists them; the first is the default of a new board. Each is found by its command on the PATH. */
export function createAppAgentPrograms(isFake: boolean): AgentProgram[] {
  if (isFake) return [new FakeAgentProgram(FIXED_CARDS, () => setTimeout(FAKE_PAUSE_MS))];
  return [new ClaudeCodeConnection("claude"), new CodexConnection("codex")];
}
