// Unit tests for two-pane agent program picker state, hover-intent geometry, status classification and viewport clamping.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  classifyProviderStatus,
  computePopoverShiftX,
  describeChoice,
  findChoiceProblem,
  hasPointerMoved,
  isPointerAimingAtPane,
  placePopoverVertically,
  resolveFocusedProvider,
  resolveInitialHomeChoice,
  selectEffortForModel,
} from "../src/renderer/picker-state.ts";
import type { AgentProgramReport, AgentProgramSetupReport } from "../src/shared/api.ts";
import { pruneInactiveSetups } from "../src/renderer/useAgentProgramSetup.ts";

function makeReport(name: string, overrides: Partial<AgentProgramReport> = {}): AgentProgramReport {
  return {
    name,
    unavailableReason: null,
    setupAction: null,
    models: [{ name: "m1", displayName: "Model 1", efforts: ["low", "medium", "high"] }],
    defaultChoice: { model: "m1", effort: "medium" },
    ...overrides,
  };
}

describe("two-pane picker state helpers", () => {
  test("classifies ready, not-signed-in, not-installed and other unavailable providers", () => {
    assert.deepEqual(classifyProviderStatus(makeReport("Claude Code")), { kind: "ready", label: "Ready" });
    assert.deepEqual(
      classifyProviderStatus(makeReport("Codex", { unavailableReason: 'not signed in: run "codex login"', setupAction: "sign-in", models: [] })),
      { kind: "not-signed-in", label: "Not signed in" },
    );
    assert.deepEqual(
      classifyProviderStatus(
        makeReport("Antigravity", { unavailableReason: "not installed: agy was not found", setupAction: "install", models: [] }),
      ),
      { kind: "not-installed", label: "Not installed" },
    );
    // Custom command missing (setupAction: null) still reports not-installed from its reason.
    assert.deepEqual(
      classifyProviderStatus(
        makeReport("Claude Code", {
          unavailableReason: "not installed: /custom/claude was not found. Check agentProgramCommands.",
          setupAction: null,
          models: [],
        }),
      ),
      { kind: "not-installed", label: "Not installed" },
    );
    assert.deepEqual(
      classifyProviderStatus(
        makeReport("Codex", { unavailableReason: "the model catalog could not be read", setupAction: null, models: [] }),
      ),
      { kind: "unavailable", label: "Unavailable" },
    );
  });

  test("resolves focused provider to explicit focus, else active provider, else first ready, else first that can be set up, else first provider", () => {
    const reports = [makeReport("Claude Code"), makeReport("Codex"), makeReport("Antigravity")];
    assert.equal(resolveFocusedProvider(undefined, undefined, "Codex"), undefined);
    assert.equal(resolveFocusedProvider([], undefined, "Codex"), undefined);
    assert.equal(resolveFocusedProvider(reports, undefined, "Codex"), "Codex");
    assert.equal(resolveFocusedProvider(reports, "Antigravity", "Codex"), "Antigravity");
    // Falls back to active provider if previously focused provider disappears from reports.
    assert.equal(resolveFocusedProvider(reports, "Removed", "Codex"), "Codex");
    // Falls back to first ready provider if active choice's provider is unknown or absent.
    assert.equal(resolveFocusedProvider(reports, undefined, "Unknown"), "Claude Code");
    assert.equal(resolveFocusedProvider(reports, undefined, undefined), "Claude Code");

    const mixedReports = [
      makeReport("Claude Code", { unavailableReason: "not installed", setupAction: "install", models: [] }),
      makeReport("Codex"),
      makeReport("Antigravity", { unavailableReason: "not signed in", setupAction: "sign-in", models: [] }),
    ];
    assert.equal(resolveFocusedProvider(mixedReports, undefined, undefined), "Codex");
    assert.equal(resolveFocusedProvider(mixedReports, "Antigravity", undefined), "Antigravity");

    const noneReady = [
      makeReport("Claude Code", { unavailableReason: "not installed", setupAction: "install", models: [] }),
      makeReport("Codex", { unavailableReason: "not signed in", setupAction: "sign-in", models: [] }),
    ];
    assert.equal(resolveFocusedProvider(noneReady, undefined, undefined), "Claude Code");

    // With no provider ready, "Set up a model" opens on the first provider that can be installed or signed in to.
    const firstCannotBeSetUp = [
      makeReport("Claude Code", { unavailableReason: "unsupported platform", setupAction: null, models: [] }),
      makeReport("Codex", { unavailableReason: "not signed in", setupAction: "sign-in", models: [] }),
    ];
    assert.equal(resolveFocusedProvider(firstCannotBeSetUp, undefined, undefined), "Codex");
    const noneCanBeSetUp = [makeReport("Claude Code", { unavailableReason: "unsupported platform", setupAction: null, models: [] })];
    assert.equal(resolveFocusedProvider(noneCanBeSetUp, undefined, undefined), "Claude Code");
  });

  test("resolves initial Home page choice without ever defaulting to Claude Code when multiple providers exist", () => {
    const claude = makeReport("Claude Code", {
      models: [{ name: "sonnet", displayName: "Sonnet", efforts: ["low", "medium", "high"] }],
      defaultChoice: { model: "sonnet", effort: "medium" },
    });
    const codex = makeReport("Codex", {
      models: [
        { name: "gpt-5.4", displayName: "GPT-5.4", efforts: ["low", "medium", "high"] },
        { name: "gpt-5.4-mini", displayName: "GPT-5.4 Mini", efforts: [] },
      ],
      defaultChoice: { model: "gpt-5.4", effort: "medium" },
    });
    const antigravityMissing = makeReport("Antigravity", {
      unavailableReason: "not installed: agy was not found",
      setupAction: "install",
      models: [],
    });
    const multiReports = [claude, codex, antigravityMissing];

    // Before reports load or empty list: undefined.
    assert.equal(resolveInitialHomeChoice(undefined, undefined), undefined);
    assert.equal(resolveInitialHomeChoice([], undefined), undefined);

    // Multiple providers with no saved choice: never default to Claude Code, even if Claude Code is ready or the only ready one.
    assert.equal(resolveInitialHomeChoice(multiReports, undefined), undefined);
    assert.equal(
      resolveInitialHomeChoice(
        [
          claude,
          makeReport("Codex", { unavailableReason: "not signed in", setupAction: "sign-in", models: [] }),
          antigravityMissing,
        ],
        undefined,
      ),
      undefined,
    );

    // Preserves a valid saved choice when its provider is ready.
    const savedCodex = { agentProgram: "Codex", model: "gpt-5.4", effort: "high" };
    assert.deepEqual(resolveInitialHomeChoice(multiReports, savedCodex), savedCodex);

    // Falls back to the saved provider's defaultChoice if a saved model or effort was retired.
    assert.deepEqual(resolveInitialHomeChoice(multiReports, { agentProgram: "Codex", model: "retired-model", effort: "high" }), {
      agentProgram: "Codex",
      model: "gpt-5.4",
      effort: "medium",
    });
    assert.deepEqual(resolveInitialHomeChoice(multiReports, { agentProgram: "Codex", model: "gpt-5.4", effort: "ultra" }), {
      agentProgram: "Codex",
      model: "gpt-5.4",
      effort: "medium",
    });

    // If the saved provider is unavailable (even while Claude Code is ready), returns undefined instead of defaulting to Claude Code.
    assert.equal(
      resolveInitialHomeChoice(
        [claude, makeReport("Codex", { unavailableReason: "not signed in", setupAction: "sign-in", models: [] })],
        savedCodex,
      ),
      undefined,
    );

    // Single configured provider (e.g. --fake-agent-program) auto-selects when ready, and returns undefined when unavailable.
    const fakeSingle = makeReport("Fake Agent", {
      models: [{ name: "fake-model", displayName: "Fake Model", efforts: ["none"] }],
      defaultChoice: { model: "fake-model", effort: "none" },
    });
    assert.deepEqual(resolveInitialHomeChoice([fakeSingle], undefined), {
      agentProgram: "Fake Agent",
      model: "fake-model",
      effort: "none",
    });
    assert.equal(
      resolveInitialHomeChoice([makeReport("Fake Agent", { unavailableReason: "not installed", models: [] })], undefined),
      undefined,
    );
  });

  test("keeps popover within viewport margins horizontally and respects short-viewport max height", () => {
    // Wide 1440px viewport with room to the right: no shift needed.
    assert.equal(computePopoverShiftX(840, 488, 1440), 0);
    // Narrow trigger close to the right edge at 1440px: shifts left to respect 16px margin.
    assert.equal(computePopoverShiftX(980, 488, 1440), -44);
    assert.equal(980 + computePopoverShiftX(980, 488, 1440) + 488, 1440 - 16);
    // 800px viewport with trigger shifted right: shifts left so right edge lands cleanly at 784px and left edge >= 16px.
    const shift800 = computePopoverShiftX(570, 488, 800);
    assert.equal(570 + shift800 + 488, 784);
    assert.equal(570 + shift800, 296);
    // Very narrow viewport where popover fills available width: clamps to left margin.
    const shift400 = computePopoverShiftX(24, 368, 400);
    assert.equal(shift400, -8);
    assert.equal(24 + shift400, 16);

    // The prompt box's button at the bottom of the window prefers above: opens there, capped by the room above
    // at 360px height vs 900px height, and stays above when the popover fits on neither side.
    assert.deepEqual(placePopoverVertically(308, 350, 360, 330, "above"), { side: "above", maxHeight: 248 });
    assert.deepEqual(placePopoverVertically(848, 890, 900, 330, "above"), { side: "above", maxHeight: 440 });
    assert.deepEqual(placePopoverVertically(140, 182, 200, 330, "above"), { side: "above", maxHeight: 120 });
    // The home page's button prefers below: opens below whenever the full height fits there.
    assert.deepEqual(placePopoverVertically(459, 495, 900, 330, "below"), { side: "below", maxHeight: 381 });
    // Not enough room below but enough above: opens above.
    assert.deepEqual(placePopoverVertically(459, 495, 800, 330, "below"), { side: "above", maxHeight: 399 });
    // Fits on neither side: the preferred side unless the other has more room.
    assert.deepEqual(placePopoverVertically(200, 236, 400, 330, "below"), { side: "below", maxHeight: 140 });
    assert.deepEqual(placePopoverVertically(300, 336, 420, 330, "below"), { side: "above", maxHeight: 240 });
    // A popover taller than the cap needs only the cap's height.
    assert.deepEqual(placePopoverVertically(100, 136, 900, 800, "below"), { side: "below", maxHeight: 440 });
  });

  test("detects stationary pointer vs real pointer movement and diagonal aim-cone toward active pane", () => {
    assert.equal(hasPointerMoved(null, { x: 100, y: 200 }), true);
    assert.equal(hasPointerMoved({ x: 100, y: 200 }, { x: 100, y: 200 }), false);
    assert.equal(hasPointerMoved({ x: 100, y: 200 }, { x: 101, y: 200 }), true);

    const verticalPane = { left: 158, right: 488, top: 600, bottom: 900 };
    // Diagonal drag from Claude Code tab toward effort bar at bottom of right pane is inside the aim cone.
    assert.equal(isPointerAimingAtPane({ x: 80, y: 630 }, { x: 110, y: 660 }, verticalPane, "vertical"), true);
    // Moving straight down along the left rail to Codex is NOT aiming at the right pane.
    assert.equal(isPointerAimingAtPane({ x: 80, y: 630 }, { x: 80, y: 676 }, verticalPane, "vertical"), false);
    // Steeply downward movement along the rail (barely rightward) is outside the aim cone.
    assert.equal(isPointerAimingAtPane({ x: 80, y: 630 }, { x: 84, y: 676 }, verticalPane, "vertical"), false);
    // Moving away from the pane (leftward) is outside the aim cone.
    assert.equal(isPointerAimingAtPane({ x: 110, y: 660 }, { x: 80, y: 660 }, verticalPane, "vertical"), false);

    const horizontalPane = { left: 16, right: 484, top: 220, bottom: 480 };
    // Diagonal drag from a horizontal tab down toward the lower panel is inside the aim cone.
    assert.equal(isPointerAimingAtPane({ x: 80, y: 180 }, { x: 115, y: 200 }, horizontalPane, "horizontal"), true);
    // Moving horizontally across tabs is NOT aiming at the lower panel.
    assert.equal(isPointerAimingAtPane({ x: 80, y: 180 }, { x: 150, y: 180 }, horizontalPane, "horizontal"), false);
  });

  test("selects effort preserving current effort if supported, else provider default, else lowest", () => {
    const report = makeReport("Antigravity", {
      defaultChoice: { model: "g4", effort: "medium" },
      models: [
        { name: "g4", displayName: "Gemini 4", efforts: ["low", "medium", "high", "xhigh"] },
        { name: "small", displayName: "Small", efforts: ["low"] },
        { name: "none", displayName: "No Effort", efforts: [] },
      ],
    });
    assert.equal(selectEffortForModel("high", report, report.models[0]!), "high");
    assert.equal(selectEffortForModel("max", report, report.models[0]!), "medium");
    assert.equal(selectEffortForModel("high", report, report.models[1]!), "low");
    assert.equal(selectEffortForModel("high", report, report.models[2]!), undefined);
  });

  test("describes choices with display names and flags unavailable or mismatched choices", () => {
    const reports = [
      makeReport("Claude Code", {
        models: [
          { name: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
          { name: "old", displayName: "Old model", efforts: [] },
        ],
      }),
      makeReport("Codex", { unavailableReason: "not signed in", setupAction: "sign-in", models: [] }),
    ];
    assert.equal(describeChoice({ agentProgram: "Claude Code", model: "sonnet", effort: "high" }, reports), "Claude Code · Sonnet 5.5 · high");
    assert.equal(findChoiceProblem({ agentProgram: "Claude Code", model: "sonnet", effort: "high" }, reports), undefined);
    assert.equal(findChoiceProblem({ agentProgram: "Claude Code", model: "old" }, reports), undefined);
    assert.match(findChoiceProblem({ agentProgram: "Codex", model: "gpt-6.2-sol" }, reports) ?? "", /Codex is unavailable/);
    assert.match(findChoiceProblem({ agentProgram: "Claude Code", model: "sonnet" }, reports) ?? "", /needs an effort level/);
  });

  test("pruneInactiveSetups preserves active install/sign-in setups on picker close while clearing terminal reports", () => {
    const runningInstall: AgentProgramSetupReport = {
      operationId: "op-1",
      agentProgram: "Claude Code",
      action: "install",
      phase: "running",
      message: "Installing Claude Code…",
      manualCommand: null,
    };
    const waitingSignIn: AgentProgramSetupReport = {
      operationId: "op-2",
      agentProgram: "Codex",
      action: "sign-in",
      phase: "waiting-for-browser",
      message: "Finish sign-in in your browser.",
      manualCommand: null,
    };
    const waitingCode: AgentProgramSetupReport = {
      operationId: "op-3",
      agentProgram: "Antigravity",
      action: "sign-in",
      phase: "waiting-for-code",
      message: "Paste code.",
      manualCommand: null,
    };
    const failedReport: AgentProgramSetupReport = {
      operationId: "op-4",
      agentProgram: "FailedAgent",
      action: "install",
      phase: "failed",
      message: "Install failed.",
      manualCommand: "manual cmd",
    };
    const cancelledReport: AgentProgramSetupReport = {
      operationId: "op-5",
      agentProgram: "CancelledAgent",
      action: "sign-in",
      phase: "cancelled",
      message: "Cancelled.",
      manualCommand: null,
    };

    const mixed: Record<string, AgentProgramSetupReport> = {
      "Claude Code": runningInstall,
      Codex: waitingSignIn,
      Antigravity: waitingCode,
      FailedAgent: failedReport,
      CancelledAgent: cancelledReport,
    };

    const pruned = pruneInactiveSetups(mixed);
    assert.deepEqual(Object.keys(pruned).sort(), ["Antigravity", "Claude Code", "Codex"]);
    assert.equal(pruned["Claude Code"], runningInstall);
    assert.equal(pruned.Codex, waitingSignIn);
    assert.equal(pruned.Antigravity, waitingCode);

    // Returns the same object reference when all setups are active (no unnecessary state churn).
    assert.equal(pruneInactiveSetups(pruned), pruned);
  });
});
