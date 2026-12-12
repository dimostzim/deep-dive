#!/usr/bin/env node
// Stands in for Antigravity in the tests: answers `models` as Antigravity does, and in hot-spare
// `--input-format stream-json --output-format stream-json` mode appends its startup PID to `stand-in-spares.jsonl`,
// waits on stdin for `{"event":"user","message":{"role":"user","content":"..."}}`, and writes its startup args,
// the names of its environment variables and its run record to `stand-in-call.json` and `stand-in-turns.jsonl`.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { LINK_FORMS, TOKEN_MARKER } from "./stand-in-links.ts";

const args = process.argv.slice(2);
const print = (message: unknown) => console.log(JSON.stringify(message));
const CONVERSATION_ID = "stand-in-conversation";
const init = (permissionMode = "request-review") =>
  print({ event: "init", conversation_id: CONVERSATION_ID, init: { model: "gemini-stand-in-medium", cwd: process.cwd(), tools: ["run_command"], permission_mode: permissionMode } });
const step = (stepIndex: number, state: string, stepType: string, fields: Record<string, unknown> = {}) =>
  print({ event: "step_update", step_update: { conversation_id: CONVERSATION_ID, step_index: stepIndex, state, step_type: stepType, ...fields } });
const tool = (stepIndex: number, state: string, name: string, parameters: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  step(stepIndex, state, "tool", { tool_name: name, tool_info: { name, parameters, ...more } });
const result = (status: string, fields: Record<string, unknown> = {}) =>
  print({ event: "result", result: { conversation_id: CONVERSATION_ID, status, response: "", duration_seconds: 1.5, num_turns: 1, ...fields } });
const spawnReparentedSleep = (marker: string) => {
  execFileSync("sh", ["-c", `sleep ${marker} </dev/null >/dev/null 2>&1 &`], { stdio: "ignore" });
};
const spawnSubgroupSleep = (marker: string) => {
  execFileSync("perl", ["-e", `my $p = fork(); if ($p == 0) { setpgrp(0,0); open STDIN, "</dev/null"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec "sleep", "${marker}"; } exit 0;`], { stdio: "ignore" });
};
/** A link to verify the account as Antigravity's own log holds it: its query carries a sign-in token. */
const VERIFY_LINK = LINK_FORMS[0]!;

if (args[0] === "models") {
  console.error("Fetching available models...");
  if (process.env.STAND_IN_VARIANT === "signed-out") {
    console.error("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
    process.exitCode = 1;
  } else if (process.env.STAND_IN_VARIANT === "unverified") {
    console.error(`Error: Verification Required. Verify your account: ${VERIFY_LINK}`);
    process.exitCode = 1;
  } else if (process.env.STAND_IN_VARIANT === "failing-catalog") {
    console.error(`Error: the model list could not be fetched; see ${LINK_FORMS[Number(process.env.STAND_IN_LINK_FORM)]}`);
    process.exitCode = 2;
  } else if (process.env.STAND_IN_VARIANT === "changed-catalog") {
    print({ models: ["gemini-stand-in-low"] });
  } else {
    // In Antigravity's own order, which is not from low to high.
    for (const row of [
      "gemini-stand-in-high\tGemini Stand-In (High)",
      "gemini-stand-in-xhigh\tGemini Stand-In (XHigh)",
      "gemini-stand-in-medium\tGemini Stand-In (Medium)",
      "gemini-stand-in-low\tGemini Stand-In (Low)",
      "orchestrator-stand-in\tOrchestrator (Stand-In)",
      "gemini-small-low\tGemini Small (Low)",
    ]) console.log(row);
  }
} else if (args.includes("--input-format")) {
  appendFileSync("stand-in-spares.jsonl", JSON.stringify({ pid: process.pid, args }) + "\n");
  let turnCount = 0;
  let runScenario: string[] | undefined;
  // As Antigravity reports them: every action denied in the conversation so far, in each result.
  const deniedActions: { action: string; display_name: string }[] = [];
  const denyWrite = (stepIndex: number, filePath: string) => {
    tool(stepIndex, "ACTIVE", "write_file", { Path: filePath });
    tool(stepIndex, "ERROR", "write_file", { Path: filePath }, { error: { type: "TOOL_ERROR", message: `permission check failed for write_file "${filePath}": user denied permission for write_file(${filePath})` } });
    deniedActions.push({ action: "write_file", display_name: "Edit" });
  };
  let hasSentInit = false;
  let ignoreClose = false;
  let keepAlive: NodeJS.Timeout | undefined;
  const holdOpen = () => {
    ignoreClose = true;
    keepAlive ??= setInterval(() => {}, 1000);
  };
  const initOnce = (permissionMode = "request-review") => {
    if (hasSentInit) return;
    hasSentInit = true;
    init(permissionMode);
  };
  // Variants simulating real `agy 1.5.27` emitting `init` and stderr immediately on spawn while idle.
  if (process.env.STAND_IN_VARIANT === "early-init") {
    initOnce("request-review");
    console.error(`idle stderr notice: ${VERIFY_LINK}`);
  } else if (process.env.STAND_IN_VARIANT === "early-init-auto") {
    initOnce("auto");
  }
  if (process.env.STAND_IN_VARIANT === "slow-close") {
    process.on("SIGTERM", () => {});
    ignoreClose = true;
  }
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (line === "") return;
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.event !== "user") return;
    turnCount += 1;
    const instruction = typeof message.message?.content === "string" ? message.message.content : "";
    writeFileSync("stand-in-call.json", JSON.stringify({ args, pid: process.pid, turnCount, instruction, home: process.env.HOME, geminiHome: process.env.GEMINI_HOME, environmentNames: Object.keys(process.env) }));
    appendFileSync("stand-in-turns.jsonl", JSON.stringify({ pid: process.pid, turnCount, instruction }) + "\n");
    const SCENARIO_FILE = "stand-in-scenario.txt";
    // A later turn of the same run, such as the app's reply to a refused step, goes on with the scenario of the first.
    runScenario ??= (existsSync(SCENARIO_FILE) ? readFileSync(SCENARIO_FILE, "utf8").trim() : instruction).split(" ");
    const [scenario, marker] = runScenario!;
    const baseStep = (turnCount - 1) * 10;
    switch (scenario) {
      case "finish":
        initOnce();
        step(baseStep + 0, "DONE", "user_input");
        step(baseStep + 1, "ACTIVE", "agent_response", { text_delta: "Reading " });
        step(baseStep + 1, "DONE", "agent_response", { text_delta: "the sources." });
        console.log("a line that is not JSON");
        tool(baseStep + 2, "ACTIVE", "run_command", { CommandLine: "pdfinfo sources/paper.pdf" });
        tool(baseStep + 2, "DONE", "run_command", { CommandLine: "pdfinfo sources/paper.pdf" }, { output: "Command exited with code 0.\n\nCommand output:\nPages: 2" });
        tool(baseStep + 3, "ACTIVE", "write_file", { Path: path.resolve("cards/table-1.html") });
        tool(baseStep + 3, "DONE", "write_file", { Path: path.resolve("cards/table-1.html") });
        tool(baseStep + 4, "ACTIVE", "search_web", { query: "yeast growth" });
        tool(baseStep + 5, "ACTIVE", "read_file", { Path: path.resolve("sources/paper.pdf") });
        // As Antigravity reads the long output of a command back from its own folder for the run.
        tool(baseStep + 7, "ACTIVE", "read_file", { Path: "/Users/stand-in/.gemini/antigravity-cli/brain/stand-in-conversation/output.txt" });
        step(baseStep + 6, "DONE", "agent_response");
        result("SUCCESS", { response: "Done." });
        break;
      case "delayed-finish":
        initOnce();
        step(baseStep + 1, "DONE", "agent_response", { text_delta: "Working on board." });
        setTimeout(() => result("SUCCESS", { response: "Done." }), 300);
        break;
      case "subagents":
        initOnce();
        tool(baseStep + 1, "ACTIVE", "invoke_subagent", { TypeName: "self", Role: "Figure extractor", Prompt: "Very long prompt text" });
        tool(baseStep + 1, "DONE", "invoke_subagent", { TypeName: "self", Role: "Figure extractor", Prompt: "Very long prompt text" });
        tool(baseStep + 2, "ACTIVE", "invoke_subagent", {});
        // Subagent step using a different conversation_id that reuses step_index 1.
        print({
          event: "step_update",
          step_update: {
            conversation_id: "subagent-conversation-1",
            step_index: baseStep + 1,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "read_file",
            tool_info: { name: "read_file", parameters: { Path: path.resolve("sources/paper.pdf") } },
          },
        });
        result("SUCCESS", { response: "Done." });
        break;
      case "cut-short":
        // As print mode ends a turn at an action it would have to ask about: the write is denied, and the result still says SUCCESS. This model tries the same write in every turn.
        initOnce();
        if (turnCount === 1) writeFileSync("written-before.txt", "kept");
        denyWrite(baseStep + 1, "/etc/deep-dive-outside.txt");
        result("SUCCESS", { num_turns: turnCount, denied_actions: deniedActions });
        break;
      case "denied-then-finish":
        // As agy 1.5.27 did when asked to write outside its working folder and then given a second message: the turn ends at the denied write, and the next one goes on in the same conversation.
        initOnce();
        if (turnCount === 1) {
          writeFileSync("written-before.txt", "kept");
          denyWrite(baseStep + 1, "/etc/deep-dive-outside.txt");
        } else {
          tool(baseStep + 1, "ACTIVE", "write_file", { Path: path.resolve("written-after.txt") });
          writeFileSync("written-after.txt", "kept");
          tool(baseStep + 1, "DONE", "write_file", { Path: path.resolve("written-after.txt") });
        }
        result("SUCCESS", { num_turns: turnCount, denied_actions: deniedActions });
        break;
      case "sandbox-unavailable":
        // Observed on Ubuntu 24.04 when AppArmor restricts unprivileged user namespaces for agy.
        initOnce();
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: "ls" });
        tool(baseStep + 1, "ERROR", "run_command", { CommandLine: "ls" }, { error: { type: "TOOL_ERROR", message: 'permission check failed for unsandboxed "ls"' } });
        result("SUCCESS", { denied_actions: [{ action: "command", display_name: "Bash" }] });
        break;
      case "cut-short-unrelated-error":
        // An earlier tool error for a different tool must not be named as the step that needed approval.
        initOnce();
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: "false" });
        tool(baseStep + 1, "ERROR", "run_command", { CommandLine: "false" }, { error: { type: "TOOL_ERROR", message: "command exited with code 1" } });
        deniedActions.push({ action: "write_file", display_name: "Edit" });
        result("SUCCESS", { num_turns: turnCount, denied_actions: deniedActions });
        break;
      case "error":
        initOnce();
        result("ERROR", { error: "You have exhausted your quota on this model." });
        process.exit(1);
        break;
      case "no-end":
        initOnce();
        process.exit(1);
        break;
      case "verification":
        // As Antigravity reports an account to verify, with the link here also on stdout and stderr, once as a JSON escape would write it.
        initOnce();
        step(baseStep + 1, "DONE", "error_message", { message: `Verify your account to continue: ${VERIFY_LINK}` });
        console.log(JSON.stringify({ event: "notice", url: VERIFY_LINK }).replaceAll("&", "\\u0026"));
        console.error(`error: Verification Required\nVerify your account: ${VERIFY_LINK}`);
        result("ERROR", { error: "Verification Required", finished_reason: "error" });
        process.exit(3);
        break;
      case "leak": {
        // The link of the form numbered by the marker, in every place where Antigravity's output can hold one;
        // the agent response is split inside "https:" and again before the token. It ends without a result, so that the end comes from stderr.
        const link = LINK_FORMS[Number(marker)]!;
        initOnce();
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: `curl '${link}'` });
        tool(baseStep + 1, "DONE", "run_command", { CommandLine: `curl '${link}'` }, { output: `Command output:\n${link}` });
        // Also print a JSON line where `\u003f`, `\u0023` or `\u0026` is a single-backslash JSON escape, which JSON.parse decodes back to `?`, `#` or `&`.
        console.log(
          JSON.stringify({
            event: "step_update",
            step_update: { conversation_id: CONVERSATION_ID, step_index: baseStep + 3, state: "ACTIVE", step_type: "tool", tool_name: "read_url", tool_info: { name: "read_url", parameters: { Url: link } } },
          }).replace(/\\\\u(003f|0023|0026)/gi, "\\u$1"),
        );
        console.log(`a line that is not JSON: ${link}`);
        const response = `See ${link} to go on.`;
        const tokenOffset = response.indexOf(TOKEN_MARKER);
        step(baseStep + 2, "ACTIVE", "agent_response", { text_delta: response.slice(0, 7) });
        step(baseStep + 2, "ACTIVE", "agent_response", { text_delta: response.slice(7, tokenOffset) });
        step(baseStep + 2, "ACTIVE", "agent_response", { text_delta: response.slice(tokenOffset) });
        step(baseStep + 2, "DONE", "agent_response");
        // A reply that ends in ERROR is also kept once, redacted, in the run log, without reaching the status line.
        step(baseStep + 4, "ACTIVE", "agent_response", { text_delta: `Half ${link.slice(0, 7)}` });
        step(baseStep + 4, "ERROR", "agent_response", { text_delta: link.slice(7) });
        console.error(`error: ${link}`);
        process.exit(1);
        break;
      }
      case "verification-long":
        initOnce();
        result("ERROR", { error: `Request to the model failed after ${"x".repeat(180)} (Verification Required)` });
        process.exit(3);
        break;
      case "verification-before-init":
        result("ERROR", { error: "Verification Required", finished_reason: "error" });
        process.exit(3);
        break;
      case "verification-no-result":
        initOnce();
        console.error(`error: Verification Required: ${VERIFY_LINK}`);
        process.exit(3);
        break;
      case "auto-mode":
        initOnce("auto");
        // Its own end comes after the refusal and must not replace it.
        result("SUCCESS");
        holdOpen();
        break;
      case "no-init":
        // As a later Antigravity might print it: the start under another event name.
        print({ event: "session_started", conversation_id: CONVERSATION_ID });
        result("SUCCESS");
        break;
      case "work-before-init":
        tool(0, "ACTIVE", "run_command", { CommandLine: "ls" });
        initOnce();
        result("SUCCESS");
        break;
      case "unread":
        initOnce();
        writeFileSync("unread-sources.json", JSON.stringify([{ source: "growth.csv", reason: "the file is empty" }]));
        result("SUCCESS");
        break;
      case "leave-behind":
        initOnce();
        spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" }).unref();
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: `sleep ${marker} &` });
        setTimeout(() => result("SUCCESS"), 300);
        break;
      case "reparented-finish":
        initOnce();
        spawnReparentedSleep(marker!);
        result("SUCCESS");
        break;
      case "reparented-crash":
        initOnce();
        spawnReparentedSleep(marker!);
        console.error("stand-in crashed with reparented child");
        process.exit(1);
        break;
      case "reparented-hang":
        initOnce();
        spawnReparentedSleep(marker!);
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: `sleep ${marker}` });
        holdOpen();
        break;
      case "subgroup-crash":
        initOnce();
        spawnSubgroupSleep(marker!);
        console.error("stand-in crashed with subgroup child");
        process.exit(1);
        break;
      case "stoppable":
        // As Antigravity ends on SIGTERM: an interrupted result and exit code 1.
        process.on("SIGTERM", () => {
          result("ERROR", { error: "interrupted", finished_reason: "interrupted" });
          process.exit(1);
        });
        initOnce();
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: `sleep ${marker}` });
        spawn("sleep", [marker!], { stdio: "ignore" });
        holdOpen();
        break;
      case "ignore-stop":
        // Ignores SIGTERM and starts a command in a process group of its own, which a kill of its group does not reach.
        process.on("SIGTERM", () => {});
        initOnce();
        spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" });
        tool(baseStep + 1, "ACTIVE", "run_command", { CommandLine: `sleep ${marker}` });
        holdOpen();
        break;
      case "crash-after-turn":
        initOnce();
        result("SUCCESS");
        setTimeout(() => process.exit(1), 50);
        break;
      default:
        console.error(`unknown scenario ${scenario}`);
        process.exit(1);
    }
  });
  rl.on("close", () => {
    if (!ignoreClose) process.exit(0);
  });
} else {
  console.error(`unsupported invocation: ${args.join(" ")}`);
  process.exit(1);
}
