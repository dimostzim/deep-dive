// The agent programs the app runs: Claude Code, Codex and Antigravity, or, for development, the fake agent program.

import path from "node:path";
import { setTimeout } from "node:timers/promises";
import type { AgentProgram } from "./agent-program.ts";
import { ANTIGRAVITY_NAME, AntigravityConnection } from "./antigravity.ts";
import { CLAUDE_CODE_NAME, ClaudeCodeConnection } from "./claude-code.ts";
import { CODEX_NAME, CodexConnection } from "./codex.ts";
import { FIXED_CARDS, FIXED_SPECS, FIXED_START_UP_QUESTIONS } from "./fake-cards.ts";
import { FakeAgentProgram } from "./fake-agent-program.ts";

// The fake agent program pauses this long after each file, so that its cards appear one by one.
const FAKE_PAUSE_MS = 800;

/**
 * In the order the picker lists them; the first is the default of a new board. Each is found by its command on
 * the PATH, unless `commands` names its command by the agent program's name. Antigravity keeps its sign-in in the
 * profile folder `antigravityProfile`, by default the folder `antigravity` of the data folder.
 */
export function createAppAgentPrograms(
  isFake: boolean,
  commands: Record<string, string>,
  dataFolder: string,
  antigravityProfile = path.join(dataFolder, "antigravity"),
): AgentProgram[] {
  if (isFake) {
    const fake = new FakeAgentProgram(FIXED_CARDS, () => setTimeout(FAKE_PAUSE_MS));
    fake.specs = FIXED_SPECS;
    fake.startUpQuestions = FIXED_START_UP_QUESTIONS;
    return [fake];
  }
  return [
    new ClaudeCodeConnection(commands[CLAUDE_CODE_NAME] ?? "claude"),
    new CodexConnection(commands[CODEX_NAME] ?? "codex"),
    new AntigravityConnection(commands[ANTIGRAVITY_NAME] ?? "agy", { profileHome: antigravityProfile }),
  ];
}
