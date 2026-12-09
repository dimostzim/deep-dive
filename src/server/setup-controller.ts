// Manages install and sign-in operations started from the picker: tracks state, streams updates,
// passes pasted codes to stdin without logging them, verifies with listModels, and cleans up on cancel,
// abandoned starts (no progress stream attached), or shutdown. Finished operations retain only their final report.

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { AgentProgramUnavailable, type AgentProgram, type RunningSetup } from "../agent-programs/agent-program.ts";
import { InvalidSetupCodeError, redactSetupText } from "../agent-programs/agent-setup.ts";
import type { AgentProgramSetupAction, AgentProgramSetupPhase, AgentProgramSetupReport } from "../shared/api.ts";

export const SETUP_CHANGED = "setup-changed";
/** Operations whose client disappears before attaching the SSE progress stream are cancelled after this grace period. */
export const DEFAULT_SETUP_ATTACH_GRACE_MS = 5_000;

export class SetupNotFound extends Error {}
export class SetupConflict extends Error {}
export class SetupBadRequest extends Error {}

const MAX_RETAINED_REPORTS = 32;

interface ActiveOperation {
  report: AgentProgramSetupReport;
  running: RunningSetup;
  manualCommand: string;
  isCancelRequested: boolean;
  attachedStreams: number;
  attachTimer: NodeJS.Timeout | undefined;
  finished: Promise<void>;
}

export function isTerminalSetupPhase(phase: AgentProgramSetupPhase): boolean {
  return phase === "succeeded" || phase === "failed" || phase === "cancelled";
}

export class SetupController {
  readonly events = new EventEmitter();
  private readonly agentPrograms: Map<string, AgentProgram>;
  private readonly openSignInLink: (url: string) => Promise<void>;
  private readonly attachGraceMs: number;
  /** Active (non-terminal) operations keyed by agent program name. */
  private readonly activeByProgram = new Map<string, ActiveOperation>();
  /** Active (non-terminal) operations keyed by operationId; removed on settlement so running handles are never retained. */
  private readonly activeOperations = new Map<string, ActiveOperation>();
  /** Plain redacted final reports of finished operations (no running handles, callbacks, or sign-in material). */
  private readonly finishedReports = new Map<string, AgentProgramSetupReport>();
  private isClosing = false;

  constructor(
    agentPrograms: AgentProgram[],
    openSignInLink: (url: string) => Promise<void>,
    attachGraceMs = DEFAULT_SETUP_ATTACH_GRACE_MS,
  ) {
    this.agentPrograms = new Map(agentPrograms.map((agentProgram) => [agentProgram.name, agentProgram]));
    this.openSignInLink = openSignInLink;
    this.attachGraceMs = attachGraceMs;
  }

  start(agentProgramName: string, action: AgentProgramSetupAction): AgentProgramSetupReport {
    if (this.isClosing) throw new SetupConflict("The server is closing.");
    const agentProgram = this.agentPrograms.get(agentProgramName);
    if (agentProgram === undefined) throw new SetupNotFound(`Unknown agent program: ${agentProgramName}`);
    const setup = agentProgram.setup;
    if (setup === undefined) throw new SetupBadRequest(`${agentProgramName} cannot be set up from the picker.`);
    if (action === "install" && (setup.startInstall === undefined || setup.manualInstallCommand === undefined)) {
      throw new SetupBadRequest(
        `Install is only offered for the default command. Check agentProgramCommands["${agentProgramName}"] in settings.json.`,
      );
    }
    if (this.activeByProgram.has(agentProgramName)) {
      throw new SetupConflict(`${agentProgramName} already has an install or sign-in in progress.`);
    }

    const operationId = randomUUID();
    const manualCommand = action === "install" ? setup.manualInstallCommand! : setup.manualSignInCommand;
    let isRegistered = false;
    const operation: ActiveOperation = {
      report: {
        operationId,
        agentProgram: agentProgramName,
        action,
        phase: "running",
        message: action === "install" ? `Starting ${agentProgramName} install…` : `Starting ${agentProgramName} sign-in…`,
        manualCommand: null,
      },
      running: { done: Promise.resolve(), cancel: async () => {} },
      manualCommand,
      isCancelRequested: false,
      attachedStreams: 0,
      attachTimer: undefined,
      finished: Promise.resolve(),
    };

    const emitChange = () => {
      if (isRegistered) this.events.emit(SETUP_CHANGED, { ...operation.report });
    };

    const callbacks = {
      openSignInLink: (url: string) => this.openSignInLink(url),
      onUpdate: (update: { phase: "running" | "waiting-for-browser" | "waiting-for-code" | "verifying"; message: string }) => {
        if (operation.isCancelRequested || isTerminalSetupPhase(operation.report.phase)) return;
        const safeMessage = redactSetupText(update.message);
        operation.report = {
          ...operation.report,
          phase: update.phase,
          message: safeMessage || operation.report.message,
          manualCommand: null,
        };
        emitChange();
      },
    };

    operation.running = action === "install" ? setup.startInstall!(callbacks) : setup.startSignIn(callbacks);
    isRegistered = true;
    this.activeByProgram.set(agentProgramName, operation);
    this.activeOperations.set(operationId, operation);

    operation.attachTimer = setTimeout(() => {
      operation.attachTimer = undefined;
      if (operation.attachedStreams === 0 && !isTerminalSetupPhase(operation.report.phase)) {
        void this.cancel(agentProgramName, operationId).catch(() => {});
      }
    }, this.attachGraceMs);
    operation.attachTimer.unref();

    operation.finished = (async () => {
      try {
        await operation.running.done;
        if (operation.isCancelRequested) {
          this.settle(operation, "cancelled", action === "install" ? "Installation cancelled." : "Sign-in cancelled.", null);
          return;
        }
        operation.report = {
          ...operation.report,
          phase: "verifying",
          message: `Checking ${agentProgramName}…`,
          manualCommand: null,
        };
        emitChange();
        await this.verifyAfterSetup(agentProgram, operation);
      } catch (error) {
        if (operation.isCancelRequested) {
          this.settle(operation, "cancelled", action === "install" ? "Installation cancelled." : "Sign-in cancelled.", null);
          return;
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage =
          redactSetupText(rawMessage) || (action === "install" ? `Could not install ${agentProgramName}.` : `Could not sign in to ${agentProgramName}.`);
        this.settle(operation, "failed", safeMessage, manualCommand);
      }
    })();

    return { ...operation.report };
  }

  read(agentProgramName: string, operationId: string): AgentProgramSetupReport {
    const active = this.activeOperations.get(operationId);
    if (active !== undefined && active.report.agentProgram === agentProgramName) return { ...active.report };
    const finished = this.finishedReports.get(operationId);
    if (finished !== undefined && finished.agentProgram === agentProgramName) return { ...finished };
    throw new SetupNotFound("This install or sign-in operation was not found.");
  }

  /** Marks an SSE progress stream attached and clears the abandoned-start timeout. */
  attachStream(agentProgramName: string, operationId: string): AgentProgramSetupReport {
    const active = this.activeOperations.get(operationId);
    if (active !== undefined && active.report.agentProgram === agentProgramName) {
      active.attachedStreams += 1;
      if (active.attachTimer !== undefined) {
        clearTimeout(active.attachTimer);
        active.attachTimer = undefined;
      }
      return { ...active.report };
    }
    return this.read(agentProgramName, operationId);
  }

  /** Called when an SSE progress stream disconnects; cancels the operation if no stream remains attached. */
  detachStream(agentProgramName: string, operationId: string): void {
    const active = this.activeOperations.get(operationId);
    if (active === undefined || active.report.agentProgram !== agentProgramName) return;
    active.attachedStreams = Math.max(0, active.attachedStreams - 1);
    if (active.attachedStreams === 0 && !isTerminalSetupPhase(active.report.phase)) {
      void this.cancel(agentProgramName, operationId).catch(() => {});
    }
  }

  async submitCode(agentProgramName: string, operationId: string, code: string): Promise<AgentProgramSetupReport> {
    const active = this.activeOperations.get(operationId);
    if (active !== undefined && active.report.agentProgram === agentProgramName) {
      if (active.isCancelRequested || isTerminalSetupPhase(active.report.phase)) {
        throw new SetupConflict("This sign-in is no longer active.");
      }
      if (active.running.submitCode === undefined) {
        throw new SetupBadRequest(`${agentProgramName} sign-in does not take a pasted code.`);
      }
      try {
        await active.running.submitCode(code);
      } catch (error) {
        if (error instanceof InvalidSetupCodeError) throw new SetupBadRequest(error.message);
        throw new SetupConflict(redactSetupText(error instanceof Error ? error.message : "Could not submit the sign-in code."));
      }
      return { ...active.report };
    }
    const finished = this.finishedReports.get(operationId);
    if (finished !== undefined && finished.agentProgram === agentProgramName) {
      throw new SetupConflict("This sign-in is no longer active.");
    }
    throw new SetupNotFound("This install or sign-in operation was not found.");
  }

  async cancel(agentProgramName: string, operationId: string): Promise<AgentProgramSetupReport> {
    const active = this.activeOperations.get(operationId);
    if (active !== undefined && active.report.agentProgram === agentProgramName) {
      if (!isTerminalSetupPhase(active.report.phase)) {
        active.isCancelRequested = true;
        if (active.attachTimer !== undefined) {
          clearTimeout(active.attachTimer);
          active.attachTimer = undefined;
        }
        await active.running.cancel();
        await active.finished;
      }
      return this.read(agentProgramName, operationId);
    }
    return this.read(agentProgramName, operationId);
  }

  async cancelAll(): Promise<void> {
    this.isClosing = true;
    const active = [...this.activeByProgram.values()];
    for (const operation of active) {
      operation.isCancelRequested = true;
      if (operation.attachTimer !== undefined) {
        clearTimeout(operation.attachTimer);
        operation.attachTimer = undefined;
      }
    }
    await Promise.all(active.map((operation) => operation.running.cancel().then(() => operation.finished)));
  }

  private async verifyAfterSetup(agentProgram: AgentProgram, operation: ActiveOperation): Promise<void> {
    const { action, agentProgram: name } = operation.report;
    try {
      await agentProgram.listModels();
      if (operation.isCancelRequested) {
        this.settle(operation, "cancelled", action === "install" ? "Installation cancelled." : "Sign-in cancelled.", null);
        return;
      }
      this.settle(operation, "succeeded", action === "install" ? `${name} is installed and ready.` : `Signed in to ${name}.`, null);
    } catch (error) {
      if (operation.isCancelRequested) {
        this.settle(operation, "cancelled", action === "install" ? "Installation cancelled." : "Sign-in cancelled.", null);
        return;
      }
      if (action === "install") {
        if (error instanceof AgentProgramUnavailable && error.kind === "not-signed-in") {
          this.settle(operation, "succeeded", `${name} is installed. Sign in to use it.`, null);
          return;
        }
        if (error instanceof AgentProgramUnavailable && error.kind === "not-installed") {
          this.settle(operation, "failed", `The ${name} installer finished, but ${name} was still not found.`, operation.manualCommand);
          return;
        }
      } else if (error instanceof AgentProgramUnavailable && error.kind === "not-signed-in") {
        this.settle(operation, "failed", `${name} did not report a signed-in account.`, operation.manualCommand);
        return;
      }
      const reason = error instanceof AgentProgramUnavailable ? error.reason : error instanceof Error ? error.message : String(error);
      const safeReason = redactSetupText(reason);
      const fallback = action === "install" ? `The ${name} installer finished, but ${name} could not be checked.` : `${name} could not confirm sign-in.`;
      this.settle(operation, "failed", safeReason ? `${fallback} (${safeReason})` : fallback, operation.manualCommand);
    }
  }

  private settle(
    operation: ActiveOperation,
    phase: "succeeded" | "failed" | "cancelled",
    message: string,
    manualCommand: string | null,
  ): void {
    if (isTerminalSetupPhase(operation.report.phase)) return;
    if (operation.attachTimer !== undefined) {
      clearTimeout(operation.attachTimer);
      operation.attachTimer = undefined;
    }
    if (this.activeByProgram.get(operation.report.agentProgram) === operation) {
      this.activeByProgram.delete(operation.report.agentProgram);
    }
    this.activeOperations.delete(operation.report.operationId);
    const finalReport: AgentProgramSetupReport = { ...operation.report, phase, message, manualCommand };
    operation.report = finalReport;
    this.finishedReports.set(finalReport.operationId, finalReport);
    this.trimFinishedReports();
    this.events.emit(SETUP_CHANGED, { ...finalReport });
  }

  private trimFinishedReports(): void {
    while (this.finishedReports.size > MAX_RETAINED_REPORTS) {
      const oldest = this.finishedReports.keys().next().value;
      if (oldest === undefined) break;
      this.finishedReports.delete(oldest);
    }
  }
}
