#!/usr/bin/env node
// Stands in for Antigravity in the tests: prints the stream-json lines Antigravity's print mode prints. It
// answers `models` as Antigravity does; with STAND_IN_VARIANT=signed-out it is signed out, and with
// STAND_IN_VARIANT=changed-catalog its model list has another shape.
// In a run, what it does is named by the file stand-in-scenario.txt in the working folder when it
// exists, and otherwise by the instruction; it writes the arguments it was started with to
// stand-in-call.json in the working folder.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LINK_FORMS, TOKEN_MARKER } from "./stand-in-links.ts";

const args = process.argv.slice(2);
const print = (message: unknown) => console.log(JSON.stringify(message));
const waitForever = () => setInterval(() => {}, 1000);
const CONVERSATION_ID = "stand-in-conversation";
const init = (permissionMode = "request-review") =>
  print({ event: "init", conversation_id: CONVERSATION_ID, init: { model: "gemini-stand-in-medium", cwd: process.cwd(), tools: ["run_command"], permission_mode: permissionMode } });
const step = (stepIndex: number, state: string, stepType: string, fields: Record<string, unknown> = {}) =>
  print({ event: "step_update", step_update: { conversation_id: CONVERSATION_ID, step_index: stepIndex, state, step_type: stepType, ...fields } });
const tool = (stepIndex: number, state: string, name: string, parameters: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  step(stepIndex, state, "tool", { tool_name: name, tool_info: { name, parameters, ...more } });
const result = (status: string, fields: Record<string, unknown> = {}) =>
  print({ event: "result", result: { conversation_id: CONVERSATION_ID, status, response: "", duration_seconds: 1.5, num_turns: 1, ...fields } });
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
} else {
  writeFileSync("stand-in-call.json", JSON.stringify({ args }));
  const SCENARIO_FILE = "stand-in-scenario.txt";
  const instruction = args.find((arg) => arg.startsWith("--print="))!.slice("--print=".length);
  const [scenario, marker] = (existsSync(SCENARIO_FILE) ? readFileSync(SCENARIO_FILE, "utf8").trim() : instruction).split(" ");
  switch (scenario) {
    case "finish":
      init();
      step(0, "DONE", "user_input");
      step(1, "ACTIVE", "agent_response", { text_delta: "Reading " });
      step(1, "DONE", "agent_response", { text_delta: "the sources." });
      console.log("a line that is not JSON");
      tool(2, "ACTIVE", "run_command", { CommandLine: "pdfinfo sources/paper.pdf" });
      tool(2, "DONE", "run_command", { CommandLine: "pdfinfo sources/paper.pdf" }, { output: "Command exited with code 0.\n\nCommand output:\nPages: 2" });
      tool(3, "ACTIVE", "write_file", { Path: path.resolve("cards/table-1.html") });
      tool(3, "DONE", "write_file", { Path: path.resolve("cards/table-1.html") });
      tool(4, "ACTIVE", "search_web", { query: "yeast growth" });
      tool(5, "ACTIVE", "read_file", { Path: path.resolve("sources/paper.pdf") });
      // As Antigravity reads the long output of a command back from its own folder for the run.
      tool(7, "ACTIVE", "read_file", { Path: "/Users/stand-in/.gemini/antigravity-cli/brain/stand-in-conversation/output.txt" });
      step(6, "DONE", "agent_response");
      result("SUCCESS", { response: "Done." });
      break;
    case "cut-short":
      // As print mode ends a run at an action it would have to ask about: the write is denied, and the result still says SUCCESS.
      init();
      writeFileSync("written-before.txt", "kept");
      tool(1, "ACTIVE", "write_file", { Path: "/etc/deep-dive-outside.txt" });
      tool(1, "ERROR", "write_file", { Path: "/etc/deep-dive-outside.txt" }, { error: { type: "TOOL_ERROR", message: "permission check failed for write_file: user denied permission" } });
      result("SUCCESS", { denied_actions: [{ action: "write_file", display_name: "Edit" }] });
      break;
    case "sandbox-unavailable":
      // Observed on Ubuntu 24.04 when AppArmor restricts unprivileged user namespaces for agy.
      init();
      tool(1, "ACTIVE", "run_command", { CommandLine: "ls" });
      tool(1, "ERROR", "run_command", { CommandLine: "ls" }, { error: { type: "TOOL_ERROR", message: 'permission check failed for unsandboxed "ls"' } });
      result("SUCCESS", { denied_actions: [{ action: "command", display_name: "Bash" }] });
      break;
    case "cut-short-unrelated-error":
      // An earlier tool error for a different tool must not be named as the step that needed approval.
      init();
      tool(1, "ACTIVE", "run_command", { CommandLine: "false" });
      tool(1, "ERROR", "run_command", { CommandLine: "false" }, { error: { type: "TOOL_ERROR", message: "command exited with code 1" } });
      result("SUCCESS", { denied_actions: [{ action: "write_file", display_name: "Edit" }] });
      break;
    case "error":
      init();
      result("ERROR", { error: "You have exhausted your quota on this model." });
      process.exitCode = 1;
      break;
    case "verification":
      // As Antigravity reports an account to verify, with the link here also on stdout and stderr, once as a JSON escape would write it.
      init();
      step(1, "DONE", "error_message", { message: `Verify your account to continue: ${VERIFY_LINK}` });
      console.log(JSON.stringify({ event: "notice", url: VERIFY_LINK }).replaceAll("&", "\\u0026"));
      console.error(`error: Verification Required\nVerify your account: ${VERIFY_LINK}`);
      result("ERROR", { error: "Verification Required", finished_reason: "error" });
      process.exitCode = 3;
      break;
    case "leak": {
      // The link of the form numbered by the marker, in every place where Antigravity's output can hold one;
      // the agent response is split inside "https:" and again before the token. It ends without a result, so that the end comes from stderr.
      const link = LINK_FORMS[Number(marker)]!;
      init();
      tool(1, "ACTIVE", "run_command", { CommandLine: `curl '${link}'` });
      tool(1, "DONE", "run_command", { CommandLine: `curl '${link}'` }, { output: `Command output:\n${link}` });
      // Also print a JSON line where `\u003f`, `\u0023` or `\u0026` is a single-backslash JSON escape, which JSON.parse decodes back to `?`, `#` or `&`.
      console.log(
        JSON.stringify({
          event: "step_update",
          step_update: { conversation_id: CONVERSATION_ID, step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "read_url", tool_info: { name: "read_url", parameters: { Url: link } } },
        }).replace(/\\\\u(003f|0023|0026)/gi, "\\u$1"),
      );
      console.log(`a line that is not JSON: ${link}`);
      const response = `See ${link} to go on.`;
      const tokenOffset = response.indexOf(TOKEN_MARKER);
      step(2, "ACTIVE", "agent_response", { text_delta: response.slice(0, 7) });
      step(2, "ACTIVE", "agent_response", { text_delta: response.slice(7, tokenOffset) });
      step(2, "ACTIVE", "agent_response", { text_delta: response.slice(tokenOffset) });
      step(2, "DONE", "agent_response");
      // A reply that ends in ERROR is also kept once, redacted, in the run log, without reaching the status line.
      step(4, "ACTIVE", "agent_response", { text_delta: `Half ${link.slice(0, 7)}` });
      step(4, "ERROR", "agent_response", { text_delta: link.slice(7) });
      console.error(`error: ${link}`);
      process.exitCode = 1;
      break;
    }
    case "verification-long":
      init();
      result("ERROR", { error: `Request to the model failed after ${"x".repeat(180)} (Verification Required)` });
      process.exitCode = 3;
      break;
    case "verification-before-init":
      result("ERROR", { error: "Verification Required", finished_reason: "error" });
      process.exitCode = 3;
      break;
    case "verification-no-result":
      init();
      console.error(`error: Verification Required: ${VERIFY_LINK}`);
      process.exitCode = 3;
      break;
    case "auto-mode":
      init("auto");
      // Its own end comes after the refusal and must not replace it.
      result("SUCCESS");
      waitForever();
      break;
    case "no-init":
      // As a later Antigravity might print it: the start under another event name.
      print({ event: "session_started", conversation_id: CONVERSATION_ID });
      result("SUCCESS");
      break;
    case "work-before-init":
      tool(0, "ACTIVE", "run_command", { CommandLine: "ls" });
      init();
      result("SUCCESS");
      break;
    case "unread":
      init();
      writeFileSync("unread-sources.json", JSON.stringify([{ source: "growth.csv", reason: "the file is empty" }]));
      result("SUCCESS");
      break;
    case "stoppable":
      // As Antigravity ends on SIGTERM: an interrupted result and exit code 1.
      process.on("SIGTERM", () => {
        result("ERROR", { error: "interrupted", finished_reason: "interrupted" });
        process.exit(1);
      });
      init();
      tool(1, "ACTIVE", "run_command", { CommandLine: `sleep ${marker}` });
      spawn("sleep", [marker!], { stdio: "ignore" });
      waitForever();
      break;
    case "ignore-stop":
      // Ignores SIGTERM and starts a command in a process group of its own, which a kill of its group does not reach.
      process.on("SIGTERM", () => {});
      init();
      spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" });
      tool(1, "ACTIVE", "run_command", { CommandLine: `sleep ${marker}` });
      waitForever();
      break;
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
}
