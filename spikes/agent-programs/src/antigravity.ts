import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readCommandOutput, Run, summarize, type AgentProgramConnection, type LineParser, type ModelChoice, type ProgressEvent, type RunRequest } from "./connection.ts";

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
/** Antigravity lists one model per effort level, as `<model>-<effort>`. */
const EFFORT_SUFFIX = new RegExp(`^(?<model>.+)-(?<effort>${EFFORT_LEVELS.join("|")})$`);
/** The default permission mode of Antigravity 1.5.15 in print mode; a run that reports another one, such as Auto, is refused. */
const PERMISSION_MODE = "request-review";
/** Folders and files in the working folder from which Antigravity loads hooks, rules, skills and MCP servers. */
const WORKSPACE_CUSTOMIZATIONS = [".agents", ".agent", "_agents", "_agent", "AGENTS.md", "GEMINI.md"];

interface StepUpdate {
  conversation_id: string;
  step_index: number;
  state: string;
  step_type: string;
  text_delta?: string;
  tool_name?: string;
  tool_info?: { parameters?: unknown; output?: unknown; error?: unknown };
}

/** Antigravity driven through its command-line agent in print mode (`-p`) with stream-json output. */
export class AntigravityConnection implements AgentProgramConnection {
  readonly name = "antigravity";
  private readonly command: string;

  constructor(command: string) {
    this.command = command;
  }

  async listModels(): Promise<ModelChoice[]> {
    const output = await readCommandOutput(this.command, ["models"]);
    const models = new Map<string, ModelChoice>();
    for (const row of output.trim().split("\n").filter((row) => row.includes("\t"))) {
      const [listedId, listedName] = row.split("\t");
      const match = EFFORT_SUFFIX.exec(listedId);
      const id = match?.groups!.model ?? listedId;
      // A listed name ends in the effort level, as "Gemini 4 Neon (High)", only when the id does.
      const model = models.get(id) ?? { id, displayName: match ? listedName.replace(/ \([^)]*\)$/, "") : listedName, effortLevels: [] };
      if (match) model.effortLevels.push(match.groups!.effort);
      models.set(id, model);
    }
    for (const model of models.values()) model.effortLevels.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
    return [...models.values()];
  }

  /** Refuses a folder that holds hooks, rules, skills or MCP servers: Antigravity runs such hooks outside its sandbox. */
  startRun(request: RunRequest, onProgress: (event: ProgressEvent) => void, logPath: string): Run {
    const customizations = WORKSPACE_CUSTOMIZATIONS.map((name) => join(request.folder, name)).filter(existsSync);
    if (customizations.length > 0) throw new Error(`refusing to start Antigravity in a folder with ${customizations.join(", ")}`);
    const args = [
      `--print=${request.instruction}`,
      "--output-format", "stream-json",
      "--model", request.effort === undefined ? request.model : `${request.model}-${request.effort}`,
      // Shell commands run in the terminal sandbox, which also lets them run without asking. Anything that
      // would ask, such as a file write outside the folder, is denied, and print mode then ends the run.
      "--sandbox",
      "--settings", JSON.stringify(createSessionSettings()),
    ];
    return new Run({ command: this.command, args }, request.folder, createAntigravityParser(), onProgress, logPath);
  }
}

/**
 * Lets every web domain through (for the agent's page reading and, through the same rule, for sandboxed shell
 * commands) and denies writes to the places outside the working folder that the sandbox profile of
 * Antigravity 1.5.15 leaves writable. The permission mode is not set here: setting `toolPermission` to
 * "request-review" made every command ask, and "proceed-in-sandbox" made the working folder read-only; the
 * parser refuses a run that does not start in the default mode instead.
 */
function createSessionSettings() {
  const home = homedir();
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR ?? join(home, ".gemini", "antigravity-cli");
  const writableByDefault = [
    "/tmp", tmpdir(), join(home, ".cache"), join(home, "Library", "Caches"),
    ...["brain", "browser_recordings", "html_artifacts", "knowledge", "memory", "plugin_data", "scratch", "worktrees"].map((name) => join(appData, name)),
    join(home, "memory"),
    join(home, ".npm", "_logs"), join(home, ".npm", "_update-notifier-last-checked"),
    join(home, "Library", "Preferences", "create-next-app-nodejs"), join(home, "Library", "Preferences", "nextjs-nodejs"),
  ];
  // The sandbox matches resolved paths, such as /private/tmp for /tmp.
  const withResolved = [...new Set(writableByDefault.flatMap((path) => (existsSync(path) ? [path, realpathSync(path)] : [path])))];
  return { permissions: { allow: ["read_url(*)"], deny: withResolved.map((path) => `write_file(${path})`) } };
}

/** Joins the text deltas of each agent response step and reports every other step when it starts and ends. */
function createAntigravityParser(): LineParser {
  const responseText = new Map<number, string>();
  const reportedSteps = new Set<number>();
  return (line) => {
    const message = JSON.parse(line);
    switch (message.event) {
      case "init":
        if (message.init.permission_mode !== PERMISSION_MODE) {
          return [{ kind: "error", text: `permission mode ${message.init.permission_mode}`, end: { outcome: "refused", reason: `permission mode is ${message.init.permission_mode}, not ${PERMISSION_MODE}` } }];
        }
        return [{ kind: "started", text: `model ${message.init.model}, permission mode ${message.init.permission_mode}, ${message.init.tools.length} tools` }];
      case "step_update":
        return describeStep(message.step_update, responseText, reportedSteps);
      case "result":
        return [describeResult(message.result)];
      default:
        return [];
    }
  };
}

function describeResult(result: { status: string; num_turns: number; duration_seconds: number; response?: string; error?: unknown; denied_actions?: unknown[] }): ProgressEvent {
  const text = `${result.status}, ${result.num_turns} turns, ${result.duration_seconds} s: ${summarize(result.response || result.error)}`;
  if (result.status !== "SUCCESS") return { kind: "error", text, end: { outcome: "failed", reason: summarize(result.error) || text } };
  // Print mode ends the run at the first action it cannot ask about, and still reports SUCCESS.
  if (result.denied_actions?.length) return { kind: "error", text, end: { outcome: "cut short", reason: `denied actions ${summarize(result.denied_actions)}` } };
  return { kind: "finished", text, end: { outcome: "finished", reason: text } };
}

function describeStep(step: StepUpdate, responseText: Map<number, string>, reportedSteps: Set<number>): ProgressEvent[] {
  if (step.step_type === "user_input") return [];
  if (step.step_type === "agent_response") {
    const text = (responseText.get(step.step_index) ?? "") + (step.text_delta ?? "");
    responseText.set(step.step_index, text);
    return step.state === "DONE" && text.trim() !== "" ? [{ kind: "message", text: summarize(text) }] : [];
  }
  const name = step.tool_name ?? step.step_type;
  if (step.state === "DONE") return [{ kind: "tool-result", text: `${name}: ${summarize(step.tool_info?.output ?? step)}` }];
  if (step.state === "ERROR" || step.state === "CANCELED") return [{ kind: "error", text: `${name} ${step.state}: ${summarize(step.tool_info?.error ?? step)}` }];
  if (reportedSteps.has(step.step_index)) return [];
  reportedSteps.add(step.step_index);
  return [{ kind: "tool-call", text: `${name} ${summarize(step.tool_info?.parameters ?? step)}` }];
}
