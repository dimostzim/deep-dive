// The connection to Codex, driven through `codex exec --json`. How it is started, limited and stopped
// follows the first test of the agent programs (spikes/agent-programs/NOTE.md).

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { AgentProcess, oneLine, parseJson, runShortCommand, type LineParser } from "./agent-process.ts";
import {
  AgentProgramUnavailable,
  type AgentModel,
  type AgentProgram,
  type AgentProgramSetup,
  type AgentRun,
  type ModelChoice,
  type RunRequest,
} from "./agent-program.ts";
import { CODEX_INSTALL_COMMAND, formatManualCommand, startCodexSignIn, startVendorInstall, type SetupOptions } from "./agent-setup.ts";

export const CODEX_NAME = "Codex";
/** Codex's own first model, "Fast, go-to model for coding and everyday work", at the effort level that balances speed and depth. */
export const CODEX_DEFAULT_CHOICE: ModelChoice = { model: "gpt-6.2-sol", effort: "medium" };
/** `codex login status` and `codex debug models` answer within 0.1 s. */
const LIST_MODELS_TIMEOUT_MS = 10_000;
/** How long a stop waits after SIGTERM before it kills every process of the run. */
const STOP_GRACE_MS = 3000;
/**
 * Codex loads skills from these folders at the top of its working folder, and no setting leaves them out
 * (tested with Codex 0.172.0), so a run is refused while the board folder holds one. Its sandbox keeps a
 * Codex run from creating them, but another agent program's run can.
 */
const SKILLS_FOLDER_NAMES = [".agents", ".codex"];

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
  changes?: { path: string }[];
}

export class CodexConnection implements AgentProgram {
  readonly name = CODEX_NAME;
  readonly defaultChoice: ModelChoice;
  readonly setup: AgentProgramSetup;
  private readonly command: string;
  private readonly stopGraceMs: number;

  /** `command`: the `codex` command, found on the PATH when it is not a path. */
  constructor(
    command: string,
    { defaultChoice = CODEX_DEFAULT_CHOICE, stopGraceMs = STOP_GRACE_MS, setup }: { defaultChoice?: ModelChoice; stopGraceMs?: number; setup?: SetupOptions } = {},
  ) {
    this.command = command;
    this.defaultChoice = defaultChoice;
    this.stopGraceMs = stopGraceMs;
    const setupOptions: SetupOptions = { stopGraceMs, ...setup };
    const canInstall = this.command === "codex" || setupOptions.installCommand !== undefined;
    this.setup = {
      ...(canInstall
        ? {
            manualInstallCommand: setupOptions.installCommand?.displayCommand ?? CODEX_INSTALL_COMMAND,
            startInstall: (callbacks) => startVendorInstall(this.name, CODEX_INSTALL_COMMAND, callbacks, setupOptions),
          }
        : {}),
      manualSignInCommand: formatManualCommand(this.command, ["login"]),
      startSignIn: (callbacks) => startCodexSignIn(this.name, this.command, callbacks, setupOptions),
    };
  }

  /**
   * Asks `codex login status` whether Codex is signed in, then reads its model catalog; models hidden
   * from Codex's own picker are left out. The catalog is listed also when Codex is signed out.
   */
  async listModels(): Promise<AgentModel[]> {
    const status = await runShortCommand(this.name, this.command, ["login", "status"], LIST_MODELS_TIMEOUT_MS);
    // Signed out, it prints "Not logged in" on stderr and exits with 1 (seen with an empty CODEX_HOME).
    const statusText = oneLine(status.stdout + status.stderr);
    if (statusText === "Not logged in") throw new AgentProgramUnavailable(this.name, 'not signed in: run "codex login" in a terminal', "not-signed-in");
    if (status.exitCode !== 0) throw new AgentProgramUnavailable(this.name, `codex login status failed (exit code ${status.exitCode}): ${statusText}`);
    const catalog = await runShortCommand(this.name, this.command, ["debug", "models"], LIST_MODELS_TIMEOUT_MS);
    if (catalog.exitCode !== 0) {
      throw new AgentProgramUnavailable(this.name, `codex debug models failed (exit code ${catalog.exitCode}): ${oneLine(catalog.stderr)}`);
    }
    // A debugging command, whose output may change between versions.
    const models = parseJson(catalog.stdout)?.models;
    if (!Array.isArray(models) || !models.every(isCodexModel)) {
      throw new AgentProgramUnavailable(this.name, "the model catalog of codex debug models could not be read");
    }
    return models
      .filter((model) => model.visibility === "list")
      .map((model) => ({ name: model.slug, displayName: model.display_name, efforts: model.supported_reasoning_levels.map((level) => level.effort) }));
  }

  startRun(request: RunRequest, reportProgress: (message: string) => void): AgentRun {
    // Codex names files by their real path.
    const boardFolder = realpathSync(request.boardFolder);
    for (const folderName of SKILLS_FOLDER_NAMES) {
      if (!existsSync(path.join(boardFolder, folderName))) continue;
      throw new Error(
        `${this.name} was not started: the board folder holds "${folderName}", from which ${this.name} would load skills as instructions. Remove it to run ${this.name}.`,
      );
    }
    const args = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      // A fresh session that is not saved: the board's memory is in the board folder.
      "--ephemeral",
      // The user's config.toml and execpolicy rules are left out, and so is an AGENTS.md in the board
      // folder; a misspelled setting below stops the run. The user's own ~/.codex/AGENTS.md and skills are still loaded.
      "--ignore-user-config",
      "--ignore-rules",
      "--strict-config",
      "--config", "project_doc_max_bytes=0",
      "--cd", boardFolder,
      "--model", request.model,
      ...(request.effort === undefined ? [] : ["--config", `model_reasoning_effort="${request.effort}"`]),
      // Writes only to the working folder and the package cache folder (not /tmp or $TMPDIR), network on, no
      // approval asked. A JSON list of texts is also a TOML list of texts.
      "--sandbox", "workspace-write",
      "--config", `sandbox_workspace_write.writable_roots=${JSON.stringify([realpathSync(request.packageCacheFolder)])}`,
      "--config", 'approval_policy="never"',
      "--config", "sandbox_workspace_write.network_access=true",
      "--config", "sandbox_workspace_write.exclude_slash_tmp=true",
      "--config", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      "--config", 'web_search="live"',
      "--", request.instruction,
    ];
    return new AgentProcess(
      this.name,
      { command: this.command, args, env: process.env },
      boardFolder,
      request.runLogFile,
      createLineParser(boardFolder, request.model),
      reportProgress,
      this.stopGraceMs,
    );
  }
}

/** Turns Codex's JSON lines into progress for the status line and the end of the run. */
function createLineParser(boardFolder: string, model: string): LineParser {
  return (line) => {
    const event = JSON.parse(line);
    const item: CodexItem | undefined = event.item;
    switch (event.type) {
      case "thread.started":
        return [{ kind: "progress", message: `${CODEX_NAME} started with ${model}` }];
      case "item.started":
        return describeStartedItem(item!, boardFolder);
      case "item.completed":
        return item!.type === "agent_message" && item!.text!.trim() !== "" ? [{ kind: "progress", message: oneLine(item!.text) }] : [];
      // Such as "Reconnecting... waiting for network", which Codex repeats without ending the run.
      case "error":
        return [{ kind: "progress", message: `${CODEX_NAME}: ${oneLine(event.message)}` }];
      case "turn.completed":
        return [{ kind: "end", outcome: "finished", reason: "" }];
      // A usage limit ends the turn this way, with exit code 1.
      case "turn.failed":
        return [{ kind: "end", outcome: "failed", reason: `${CODEX_NAME} reported an error: ${oneLine(event.error?.message ?? event)}` }];
      default:
        return [];
    }
  };
}

function isCodexModel(value: unknown): value is CodexModel {
  const model = value as Partial<CodexModel> | null;
  return (
    typeof model?.slug === "string" &&
    typeof model.display_name === "string" &&
    typeof model.visibility === "string" &&
    Array.isArray(model.supported_reasoning_levels) &&
    model.supported_reasoning_levels.every((level) => typeof level?.effort === "string")
  );
}

function describeStartedItem(item: CodexItem, boardFolder: string): { kind: "progress"; message: string }[] {
  switch (item.type) {
    case "command_execution":
      return [{ kind: "progress", message: `Running: ${oneLine(item.command)}` }];
    case "file_change":
      return [{ kind: "progress", message: `Writing ${item.changes!.map((change) => path.relative(boardFolder, change.path)).join(", ")}` }];
    // The query is filled in only when the search has completed.
    case "web_search":
      return [{ kind: "progress", message: "Searching the web" }];
    default:
      return [];
  }
}
