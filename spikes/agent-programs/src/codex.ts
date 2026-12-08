import { readCommandOutput, Run, summarize, type AgentProgramConnection, type LineParser, type ModelChoice, type ProgressEvent, type RunRequest } from "./connection.ts";

interface CodexModel {
  slug: string;
  display_name: string;
  visibility: string;
  supported_reasoning_levels: { effort: string }[];
}

interface CodexItem {
  type: string;
  text?: string;
  command?: string;
  exit_code?: number | null;
  aggregated_output?: string;
  changes?: { path: string; kind: string }[];
  query?: string;
  message?: string;
  status?: string;
}

/** Codex driven through `codex exec --json`. */
export class CodexConnection implements AgentProgramConnection {
  readonly name = "codex";
  private readonly command: string;

  constructor(command: string) {
    this.command = command;
  }

  /** Reads the model catalog of the signed-in account; models hidden from Codex's own picker are left out. */
  async listModels(): Promise<ModelChoice[]> {
    const catalog = JSON.parse(await readCommandOutput(this.command, ["debug", "models"]));
    return (catalog.models as CodexModel[])
      .filter((model) => model.visibility === "list")
      .map((model) => ({
        id: model.slug,
        displayName: model.display_name,
        effortLevels: model.supported_reasoning_levels.map((level) => level.effort),
      }));
  }

  startRun(request: RunRequest, onProgress: (event: ProgressEvent) => void, logPath: string): Run {
    const args = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ephemeral",
      // The user's config.toml and execpolicy rules are left out; a misspelled setting below stops the run.
      "--ignore-user-config",
      "--ignore-rules",
      "--strict-config",
      "--cd", request.folder,
      "--model", request.model,
      ...(request.effort === undefined ? [] : ["--config", `model_reasoning_effort="${request.effort}"`]),
      // Writes only to the working folder (not /tmp or $TMPDIR), network on, no approval asked.
      "--sandbox", "workspace-write",
      "--config", "approval_policy=\"never\"",
      "--config", "sandbox_workspace_write.network_access=true",
      "--config", "sandbox_workspace_write.exclude_slash_tmp=true",
      "--config", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      "--config", "web_search=\"live\"",
      "--", request.instruction,
    ];
    return new Run({ command: this.command, args }, request.folder, parseCodexLine, onProgress, logPath);
  }
}

const parseCodexLine: LineParser = (line) => {
  const event = JSON.parse(line);
  const item: CodexItem | undefined = event.item;
  switch (event.type) {
    case "thread.started":
      return [{ kind: "started", text: `thread ${event.thread_id}` }];
    case "item.started":
      return item!.type === "reasoning" || item!.type === "agent_message" ? [] : [{ kind: "tool-call", text: describeItem(item!) }];
    case "item.completed":
      return describeCompletedItem(item!);
    case "turn.completed":
      return [{ kind: "finished", text: `usage ${summarize(event.usage)}`, end: { outcome: "finished", reason: "turn completed" } }];
    case "turn.failed":
      return [{ kind: "error", text: summarize(event.error), end: { outcome: "failed", reason: event.error?.message ?? summarize(event) } }];
    case "error":
      return [{ kind: "error", text: summarize(event.message) }];
    default:
      return [];
  }
};

function describeItem(item: CodexItem): string {
  if (item.type === "command_execution") return `shell ${summarize(item.command)}`;
  if (item.type === "web_search") return `web search ${summarize(item.query)}`;
  return `${item.type} ${summarize(item)}`;
}

function describeCompletedItem(item: CodexItem): ProgressEvent[] {
  switch (item.type) {
    case "agent_message":
      return [{ kind: "message", text: summarize(item.text) }];
    case "command_execution":
      return [{ kind: "tool-result", text: `exit ${item.exit_code}: ${summarize(item.aggregated_output)}` }];
    case "file_change":
      // A rejected patch, such as one outside the folder, ends with status "failed".
      return [{ kind: item.status === "failed" ? "error" : "tool-result", text: `file change ${item.status}: ${summarize(item.changes)}` }];
    case "web_search":
      return [{ kind: "tool-result", text: `web search done ${summarize(item.query)}` }];
    case "error":
      return [{ kind: "error", text: summarize(item.message) }];
    case "reasoning":
      return [];
    default:
      return [{ kind: "tool-result", text: `${item.type} ${summarize(item)}` }];
  }
}
