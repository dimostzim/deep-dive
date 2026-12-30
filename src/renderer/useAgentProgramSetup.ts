// Shared live provider detection (cached snapshot + SSE with monotonic revision) and inline Install / Sign-in setup lifecycle.

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentProgramReport,
  AgentProgramSetupAction,
  AgentProgramSetupReport,
} from "../shared/api.ts";
import {
  AGENT_PROGRAMS_EVENTS_PATH,
  agentProgramSetupEventsPath,
  cancelAgentProgramSetup,
  listAgentProgramsSnapshot,
  readAgentProgramSetup,
  startAgentProgramSetup,
  submitAgentProgramSetupCode,
} from "./api.ts";
import { isActiveSetupPhase } from "./picker-state.ts";

export interface UseAgentProgramSetupOptions {
  /** When true, subscribes to `/api/agent-programs/events` SSE and refreshes the snapshot. */
  subscribeEvents: boolean;
}

/**
 * Drops finished/failed/cancelled setup reports while keeping any active install or sign-in untouched.
 * Used when closing the picker popover so outside clicks or Escape never abort an active setup.
 */
export function pruneInactiveSetups(
  current: Record<string, AgentProgramSetupReport>,
): Record<string, AgentProgramSetupReport> {
  let changed = false;
  const next: Record<string, AgentProgramSetupReport> = {};
  for (const [agentProgram, report] of Object.entries(current)) {
    if (isActiveSetupPhase(report.phase)) {
      next[agentProgram] = report;
    } else {
      changed = true;
    }
  }
  return changed ? next : current;
}

export interface AgentProgramSetupController {
  reports: AgentProgramReport[] | undefined;
  listingError: string | undefined;
  setups: Record<string, AgentProgramSetupReport>;
  codeInputs: Record<string, string>;
  codeErrors: Record<string, string>;
  submittingCode: Record<string, boolean>;
  isSetupActive: boolean;
  readReports: () => void;
  beginSetup: (agentProgram: string, action: AgentProgramSetupAction) => Promise<void>;
  cancelSetup: (agentProgram: string) => Promise<void>;
  setCodeInput: (agentProgram: string, value: string) => void;
  submitCode: (agentProgram: string) => Promise<void>;
  clearInactiveSetups: () => void;
  cancelAllAndReset: () => void;
}

export function useAgentProgramSetup({ subscribeEvents }: UseAgentProgramSetupOptions): AgentProgramSetupController {
  const [reports, setReports] = useState<AgentProgramReport[]>();
  const [listingError, setListingError] = useState<string>();
  const [setups, setSetups] = useState<Record<string, AgentProgramSetupReport>>({});
  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [codeErrors, setCodeErrors] = useState<Record<string, string>>({});
  const [submittingCode, setSubmittingCode] = useState<Record<string, boolean>>({});

  const streamsRef = useRef<Map<string, EventSource>>(new Map());
  const activeOpsRef = useRef<Map<string, string>>(new Map());
  // Incremented on reset, unmount and pagehide so in-flight start/code/SSE callbacks cancel themselves instead of reviving state.
  const sessionRef = useRef(0);
  // Per-program attempt counter so a cancel or retry invalidates any late response from an earlier attempt.
  const setupAttemptRef = useRef<Map<string, number>>(new Map());
  // Only the answer of the newest listing/revision is shown, as an older HTTP or SSE snapshot may arrive after a newer one.
  const newestListingRef = useRef(0);
  const latestRevisionRef = useRef(0);

  const isSetupActive = Object.values(setups).some((setup) => isActiveSetupPhase(setup.phase));

  const applySnapshot = useCallback((nextReports: AgentProgramReport[], revision: number) => {
    if (revision > 0 && revision < latestRevisionRef.current) return;
    if (revision > latestRevisionRef.current) latestRevisionRef.current = revision;
    setReports(nextReports);
    setListingError(undefined);
  }, []);

  /** Asks for the reports again; settles once this listing is shown, has failed, or a newer one took its place. */
  const listReports = useCallback((): Promise<void> => {
    const listing = ++newestListingRef.current;
    return listAgentProgramsSnapshot().then(
      ({ revision, agentPrograms }) => {
        if (listing !== newestListingRef.current) return;
        applySnapshot(agentPrograms, revision);
      },
      (error: Error) => {
        if (listing === newestListingRef.current) setListingError(error.message);
      },
    );
  }, [applySnapshot]);

  const readReports = useCallback(() => {
    void listReports();
  }, [listReports]);

  /**
   * After a setup succeeded, its last report, such as "Checking Antigravity…", stays shown until the reports are read
   * again, so that the pane never shows the state from before the setup, such as "Not installed", in between.
   */
  const finishSucceededSetup = useCallback(
    (agentProgram: string, operationId: string) => {
      void listReports().then(() =>
        setSetups((current) => {
          if (current[agentProgram]?.operationId !== operationId) return current;
          const next = { ...current };
          delete next[agentProgram];
          return next;
        }),
      );
    },
    [listReports],
  );

  // Initial snapshot load on mount when not immediately subscribing to SSE (SSE effect fetches right after opening the stream).
  const initialSubscribeEventsRef = useRef(subscribeEvents);
  useEffect(() => {
    if (!initialSubscribeEventsRef.current) readReports();
  }, [readReports]);

  const shouldSubscribeEvents = subscribeEvents || isSetupActive;

  useEffect(() => {
    if (!shouldSubscribeEvents) return;
    // Open the SSE stream before triggering the fetch so a fast background refresh cannot complete before subscription.
    const events = new EventSource(AGENT_PROGRAMS_EVENTS_PATH);
    events.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as { revision?: number; agentPrograms?: AgentProgramReport[] } | AgentProgramReport[];
        const nextReports = Array.isArray(parsed) ? parsed : parsed.agentPrograms;
        const revision = Array.isArray(parsed) ? 0 : typeof parsed.revision === "number" ? parsed.revision : 0;
        if (!Array.isArray(nextReports)) return;
        if (revision > 0 && revision < latestRevisionRef.current) return;
        newestListingRef.current += 1;
        applySnapshot(nextReports, revision);
      } catch {
        // Ignore malformed SSE payloads.
      }
    };
    readReports();
    return () => {
      events.close();
    };
  }, [shouldSubscribeEvents, applySnapshot, readReports]);

  const isCurrentAttempt = useCallback((agentProgram: string, session: number, attempt: number, operationId?: string): boolean => {
    if (sessionRef.current !== session) return false;
    if (setupAttemptRef.current.get(agentProgram) !== attempt) return false;
    if (operationId !== undefined && activeOpsRef.current.get(agentProgram) !== operationId) return false;
    return true;
  }, []);

  const closeStream = useCallback((agentProgram: string) => {
    const stream = streamsRef.current.get(agentProgram);
    if (stream !== undefined) {
      stream.close();
      streamsRef.current.delete(agentProgram);
    }
  }, []);

  const cancelAllActiveSetups = useCallback(() => {
    sessionRef.current += 1;
    setupAttemptRef.current.clear();
    const entries = [...activeOpsRef.current.entries()];
    activeOpsRef.current.clear();
    for (const [agentProgram, operationId] of entries) {
      closeStream(agentProgram);
      void cancelAgentProgramSetup(agentProgram, operationId).catch(() => {});
    }
    for (const agentProgram of [...streamsRef.current.keys()]) closeStream(agentProgram);
  }, [closeStream]);

  useEffect(() => {
    const onPageHide = () => cancelAllActiveSetups();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      cancelAllActiveSetups();
    };
  }, [cancelAllActiveSetups]);

  const clearCodeState = useCallback((agentProgram: string) => {
    setCodeInputs((current) => ({ ...current, [agentProgram]: "" }));
    setCodeErrors((current) => {
      const next = { ...current };
      delete next[agentProgram];
      return next;
    });
    setSubmittingCode((current) => ({ ...current, [agentProgram]: false }));
  }, []);

  const clearInactiveSetups = useCallback(() => {
    setSetups((current) => pruneInactiveSetups(current));
  }, []);

  const cancelAllAndReset = useCallback(() => {
    cancelAllActiveSetups();
    setSetups({});
    setCodeInputs({});
    setCodeErrors({});
    setSubmittingCode({});
  }, [cancelAllActiveSetups]);

  const beginSetup = useCallback(
    async (agentProgram: string, action: AgentProgramSetupAction) => {
      closeStream(agentProgram);
      const session = sessionRef.current;
      const attempt = (setupAttemptRef.current.get(agentProgram) ?? 0) + 1;
      setupAttemptRef.current.set(agentProgram, attempt);
      clearCodeState(agentProgram);
      // Mark pending immediately so window blur does not close a popover and Cancel works before the POST returns.
      setSetups((current) => ({
        ...current,
        [agentProgram]: {
          operationId: "",
          agentProgram,
          action,
          phase: "running",
          message: action === "install" ? `Starting ${agentProgram} install…` : `Starting ${agentProgram} sign-in…`,
          manualCommand: null,
        },
      }));

      let initial: AgentProgramSetupReport;
      try {
        initial = await startAgentProgramSetup(agentProgram, action);
      } catch (error) {
        if (!isCurrentAttempt(agentProgram, session, attempt)) return;
        setSetups((current) => ({
          ...current,
          [agentProgram]: {
            operationId: "",
            agentProgram,
            action,
            phase: "failed",
            message: (error as Error).message,
            manualCommand: null,
          },
        }));
        return;
      }

      // If closed, unmounted, or this attempt was cancelled while POST was in flight, cancel the late operation.
      if (!isCurrentAttempt(agentProgram, session, attempt)) {
        void cancelAgentProgramSetup(agentProgram, initial.operationId).catch(() => {});
        return;
      }

      activeOpsRef.current.set(agentProgram, initial.operationId);
      setSetups((current) => ({ ...current, [agentProgram]: initial }));
      if (!isActiveSetupPhase(initial.phase)) {
        activeOpsRef.current.delete(agentProgram);
        if (initial.phase === "succeeded") finishSucceededSetup(agentProgram, initial.operationId);
        return;
      }

      const stream = new EventSource(agentProgramSetupEventsPath(agentProgram, initial.operationId));
      streamsRef.current.set(agentProgram, stream);
      stream.onmessage = (event) => {
        const update = JSON.parse(event.data) as AgentProgramSetupReport;
        if (!isCurrentAttempt(agentProgram, session, attempt, update.operationId)) return;
        // A success keeps the last active report shown until the reports are read again.
        if (update.phase !== "succeeded") setSetups((current) => ({ ...current, [agentProgram]: update }));
        if (!isActiveSetupPhase(update.phase)) {
          closeStream(agentProgram);
          activeOpsRef.current.delete(agentProgram);
          clearCodeState(agentProgram);
          if (update.phase === "succeeded") finishSucceededSetup(agentProgram, update.operationId);
        }
      };
      stream.onerror = () => {
        if (streamsRef.current.get(agentProgram) !== stream) return;
        closeStream(agentProgram);
        if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
        void (async () => {
          try {
            const latest = await readAgentProgramSetup(agentProgram, initial.operationId);
            if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
            if (latest.phase === "succeeded") {
              activeOpsRef.current.delete(agentProgram);
              clearCodeState(agentProgram);
              finishSucceededSetup(agentProgram, latest.operationId);
              return;
            }
            if (latest.phase === "failed") {
              activeOpsRef.current.delete(agentProgram);
              clearCodeState(agentProgram);
              setSetups((current) => ({ ...current, [agentProgram]: latest }));
              return;
            }
            // Still active on the server or already cancelled on disconnect: cancel explicitly and allow retry.
            const finalReport = isActiveSetupPhase(latest.phase)
              ? await cancelAgentProgramSetup(agentProgram, initial.operationId).catch(() => undefined)
              : latest;
            if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
            activeOpsRef.current.delete(agentProgram);
            clearCodeState(agentProgram);
            setSetups((current) => ({
              ...current,
              [agentProgram]:
                finalReport?.phase === "failed"
                  ? finalReport
                  : {
                      operationId: initial.operationId,
                      agentProgram,
                      action,
                      phase: "failed",
                      message: "Lost connection to the setup progress stream. Try again.",
                      manualCommand: null,
                    },
            }));
          } catch {
            void cancelAgentProgramSetup(agentProgram, initial.operationId).catch(() => {});
            if (!isCurrentAttempt(agentProgram, session, attempt, initial.operationId)) return;
            activeOpsRef.current.delete(agentProgram);
            clearCodeState(agentProgram);
            setSetups((current) => ({
              ...current,
              [agentProgram]: {
                operationId: initial.operationId,
                agentProgram,
                action,
                phase: "failed",
                message: "Lost connection to the app server. Try again.",
                manualCommand: null,
              },
            }));
          }
        })();
      };
    },
    [clearCodeState, closeStream, finishSucceededSetup, isCurrentAttempt],
  );

  const cancelSetup = useCallback(
    async (agentProgram: string) => {
      // Invalidate any in-flight start request so its late response sends DELETE immediately.
      setupAttemptRef.current.set(agentProgram, (setupAttemptRef.current.get(agentProgram) ?? 0) + 1);
      const operationId = activeOpsRef.current.get(agentProgram);
      activeOpsRef.current.delete(agentProgram);
      closeStream(agentProgram);
      setSetups((current) => {
        const next = { ...current };
        delete next[agentProgram];
        return next;
      });
      clearCodeState(agentProgram);
      if (operationId !== undefined) void cancelAgentProgramSetup(agentProgram, operationId).catch(() => {});
    },
    [clearCodeState, closeStream],
  );

  const setCodeInput = useCallback((agentProgram: string, value: string) => {
    setCodeInputs((current) => ({ ...current, [agentProgram]: value }));
  }, []);

  const setupsRef = useRef(setups);
  setupsRef.current = setups;
  const codeInputsRef = useRef(codeInputs);
  codeInputsRef.current = codeInputs;
  const submittingCodeRef = useRef(submittingCode);
  submittingCodeRef.current = submittingCode;

  const submitCode = useCallback(
    async (agentProgram: string) => {
      const setup = setupsRef.current[agentProgram];
      if (setup === undefined || setup.operationId === "" || submittingCodeRef.current[agentProgram]) return;
      const session = sessionRef.current;
      const attempt = setupAttemptRef.current.get(agentProgram);
      if (attempt === undefined) return;
      const operationId = setup.operationId;
      const code = codeInputsRef.current[agentProgram] ?? "";
      setSubmittingCode((current) => ({ ...current, [agentProgram]: true }));
      setCodeErrors((current) => {
        const next = { ...current };
        delete next[agentProgram];
        return next;
      });
      try {
        const updated = await submitAgentProgramSetupCode(agentProgram, operationId, code);
        if (!isCurrentAttempt(agentProgram, session, attempt, operationId)) return;
        setCodeInputs((current) => ({ ...current, [agentProgram]: "" }));
        setSetups((current) => {
          const existing = current[agentProgram];
          if (existing === undefined || existing.operationId !== operationId || !isActiveSetupPhase(existing.phase)) return current;
          return { ...current, [agentProgram]: updated };
        });
      } catch (error) {
        if (!isCurrentAttempt(agentProgram, session, attempt, operationId)) return;
        setCodeErrors((current) => ({ ...current, [agentProgram]: (error as Error).message }));
      } finally {
        if (isCurrentAttempt(agentProgram, session, attempt, operationId)) {
          setSubmittingCode((current) => ({ ...current, [agentProgram]: false }));
        }
      }
    },
    [isCurrentAttempt],
  );

  return {
    reports,
    listingError,
    setups,
    codeInputs,
    codeErrors,
    submittingCode,
    isSetupActive,
    readReports,
    beginSetup,
    cancelSetup,
    setCodeInput,
    submitCode,
    clearInactiveSetups,
    cancelAllAndReset,
  };
}
