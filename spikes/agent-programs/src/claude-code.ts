import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgentProgramUnavailableError,
  readFirstMatchingLine,
  Run,
  summarize,
  type AgentProgramConnection,
  type LineParser,
  type ModelChoice,
  type ProgressEvent,
  type RunRequest,
} from "./connection.ts";

/**
 * Sandbox for shell commands: writes only to the working folder, network to every host, no command may leave
 * the sandbox, and a sandbox that fails to start stops the command instead of letting it run outside. Of the
 * places outside the folder that the sandbox leaves writable by default, ~/.claude and ~/.npm/_logs are closed.
 * Claude Code's default temp folder, /private/tmp/claude-<uid>, stays writable: the shell keeps its
 * working-folder file there, and every command ends with exit code 1 when it is closed. Edit deny rules close a
 * folder to the shell as well, so the temp folder gets none either.
 */
function createSettings() {
  const closed = [join(homedir(), ".claude"), join(homedir(), ".npm", "_logs")];
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      // A bare "*" is accepted by Claude Code 2.1.331 although its settings text names only "*.<domain>" patterns.
      network: { allowedDomains: ["*"] },
      filesystem: { denyWrite: closed },
    },
    permissions: { deny: closed.map((folder) => `Edit(/${folder}/**)`) },
  };
}

/** Claude Code's temp folder inside the working folder, which then holds the session scratchpad. */
const TEMP_FOLDER_NAME = ".claude-tmp";

/** The built-in tools a run gets; Task runs subagents such as the built-in web-fetch agent. */
const RUN_TOOLS = ["Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Task"];

/** Leaves out the user's own CLAUDE.md, skills, agents, hooks, MCP servers and settings files; the sign-in is kept. */
const WITHOUT_USER_SETUP = ["--safe-mode", "--setting-sources", ""];

interface ClaudeModel {
  value: string;
  displayName: string;
  supportedEffortLevels?: string[];
}

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
}

/** Claude Code driven through `claude -p` with stream-json output. */
export class ClaudeCodeConnection implements AgentProgramConnection {
  readonly name = "claude-code";
  private readonly command: string;

  constructor(command: string) {
    this.command = command;
  }

  /** Asks a session that never gets a prompt for its models through the stream-json `initialize` control request. */
  async listModels(): Promise<ModelChoice[]> {
    const child = spawn(this.command, ["-p", ...WITHOUT_USER_SETUP, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin!.on("error", () => {}); // An EPIPE when claude is missing is reported through the child's own error event.
    child.stdin!.write(JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }) + "\n");
    const answer = await readFirstMatchingLine(child, this.command, (message) =>
      message.type === "control_response" && message.response.request_id === "models" ? message.response : undefined);
    if (answer.subtype !== "success") throw new AgentProgramUnavailableError(`initialize failed: ${summarize(answer)}`);
    // Seen only signed in, where the account names a subscription; the signed-out answer was not tested.
    if (!answer.response.account?.subscriptionType && !answer.response.account?.apiProvider) {
      throw new AgentProgramUnavailableError("not signed in: the initialize answer names no account");
    }
    return (answer.response.models as ClaudeModel[]).map((model) => ({
      id: model.value,
      displayName: model.displayName,
      effortLevels: model.supportedEffortLevels ?? [],
    }));
  }

  startRun(request: RunRequest, onProgress: (event: ProgressEvent) => void, logPath: string): Run {
    const args = [
      "--print",
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence",
      ...WITHOUT_USER_SETUP,
      "--model", request.model,
      ...(request.effort === undefined ? [] : ["--effort", request.effort]),
      "--tools", RUN_TOOLS.join(","),
      // File edits inside the working folder are accepted; anything that would ask is denied. Every shell
      // command is allowed, because the sandbox confines it; without this, commands it cannot check ahead,
      // such as ones with `$(...)`, would ask and so be denied.
      "--permission-mode", "acceptEdits",
      "--permission-prompts", "none",
      "--allowedTools", "Bash,WebFetch,WebSearch",
      "--settings", JSON.stringify(createSettings()),
      "--", request.instruction,
    ];
    // Without this the scratchpad is under /private/tmp/claude-<uid>, outside the folder.
    const env = { ...process.env, CLAUDE_CODE_TMPDIR: join(request.folder, TEMP_FOLDER_NAME) };
    return new Run({ command: this.command, args, env }, request.folder, parseClaudeLine, onProgress, logPath);
  }
}

const parseClaudeLine: LineParser = (line) => {
  const message = JSON.parse(line);
  switch (message.type) {
    case "system":
      if (message.subtype !== "init") return [];
      // A --settings value that fails validation is dropped without an error, which also turns the sandbox off.
      if (message.sandbox_enabled !== true) {
        return [{ kind: "error", text: "the sandbox is off", end: { outcome: "refused", reason: `sandbox_enabled is ${message.sandbox_enabled}` } }];
      }
      return [{ kind: "started", text: `model ${message.model}, permission mode ${message.permissionMode}, sandbox on, tools ${message.tools.join(",")}` }];
    case "assistant":
      return (message.message.content as ContentBlock[]).flatMap((block): ProgressEvent[] => {
        if (block.type === "text") return [{ kind: "message", text: summarize(block.text) }];
        if (block.type === "tool_use") return [{ kind: "tool-call", text: `${block.name} ${summarize(block.input)}` }];
        return [];
      });
    case "user":
      return (message.message.content as ContentBlock[])
        .filter((block) => block.type === "tool_result")
        .map((block) => ({ kind: "tool-result", text: `${block.is_error ? "error: " : ""}${summarize(block.content)}` }));
    case "result": {
      const text = `${message.subtype}, ${message.num_turns} turns, ${message.duration_ms} ms, ${message.permission_denials?.length ?? 0} permission denials: ${summarize(message.result ?? message.errors)}`;
      return message.is_error
        ? [{ kind: "error", text, end: { outcome: "failed", reason: text } }]
        : [{ kind: "finished", text, end: { outcome: "finished", reason: text } }];
    }
    default:
      return [];
  }
};
