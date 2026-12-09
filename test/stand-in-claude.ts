#!/usr/bin/env node
// Stands in for Claude Code in the tests: prints the stream-json lines Claude Code prints. It answers
// `auth status` as Claude Code does; with STAND_IN_VARIANT=signed-out it is signed out. Asked for its
// models, it answers the initialize request. In a run, what it does is named by the file
// stand-in-scenario.txt in the working folder when it exists, and otherwise by the instruction; it
// writes the arguments it was started with to stand-in-call.json in the working folder.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const print = (message: unknown) => console.log(JSON.stringify(message));
const init = (sandboxEnabled: boolean) =>
  print({ type: "system", subtype: "init", model: "claude-stand-in", permissionMode: "acceptEdits", sandbox_enabled: sandboxEnabled, tools: ["Bash"] });
const result = (isError: boolean, text: string) =>
  print({ type: "result", subtype: isError ? "error_during_execution" : "success", is_error: isError, num_turns: 2, duration_ms: 10, result: text });
const waitForever = () => setInterval(() => {}, 1000);

if (args[0] === "auth" && args[1] === "status") {
  const isSignedOut = process.env.STAND_IN_VARIANT === "signed-out";
  // Signed in, it names the account, which the app must never show.
  const account = isSignedOut ? {} : { email: "stand-in-user@example.com", orgName: "stand-in-user@example.com's Organization" };
  print({ loggedIn: !isSignedOut, authMethod: isSignedOut ? "none" : "claude.ai", apiProvider: "firstParty", ...account });
  if (isSignedOut) process.exitCode = 1;
} else if (args.includes("--input-format")) {
  process.stdin.once("data", () => {
    const models = [
      { value: "sonnet", resolvedModel: "claude-stand-in", displayName: "Sonnet 5.5", supportedEffortLevels: ["low", "medium", "high"] },
      { value: "old-model", resolvedModel: "old-model", displayName: "Old model" },
    ];
    print({ type: "control_response", response: { subtype: "success", request_id: "models", response: { account: { subscriptionType: "max" }, models } } });
  });
  waitForever();
} else {
  writeFileSync("stand-in-call.json", JSON.stringify({ args, temporaryFolder: process.env.CLAUDE_CODE_TMPDIR }));
  const SCENARIO_FILE = "stand-in-scenario.txt";
  const [scenario, marker] = (existsSync(SCENARIO_FILE) ? readFileSync(SCENARIO_FILE, "utf8").trim() : args.at(-1)!).split(" ");
  switch (scenario) {
    case "finish":
      init(true);
      console.log("a line that is not JSON");
      print({ type: "assistant", message: { content: [{ type: "text", text: "Reading the sources." }] } });
      print({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: path.resolve("cards/table-1.html") } }] } });
      print({ type: "user", message: { content: [{ type: "tool_result", content: "File created successfully" }] } });
      result(false, "Done.");
      break;
    case "error":
      init(true);
      result(true, "usage limit reached");
      process.exitCode = 1;
      break;
    case "no-end":
      init(true);
      console.error("stand-in crashed");
      process.exitCode = 1;
      break;
    case "sandbox-off":
      init(false);
      // Its own end comes after the refusal and must not replace it.
      result(false, "Done.");
      waitForever();
      break;
    case "unread":
      init(true);
      writeFileSync("unread-sources.json", JSON.stringify([{ source: "growth.csv", reason: "the file is empty" }]));
      result(false, "Done.");
      break;
    case "work-before-init":
      print({ type: "assistant", message: { content: [{ type: "text", text: "Working." }] } });
      init(true);
      result(false, "Done.");
      break;
    case "leave-behind":
      // Leaves a command running in its process group when it exits, as a command started in the background does.
      init(true);
      spawn("sleep", [marker!], { stdio: "ignore" }).unref();
      result(false, "Done.");
      break;
    case "sandbox-unavailable":
      print({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        startup_failure_reason: "sandbox_required_unavailable",
        errors: [
          "Sandbox required but unavailable: sandbox is enabled but dependencies are missing: socat not installed. Set sandbox.failIfUnavailable=false to allow unsandboxed execution.",
        ],
      });
      process.exitCode = 1;
      break;
    case "ignore-stop-tree":
      // Ignores SIGTERM and spawns a detached subgroup leader (setpgrp) that itself ignores SIGTERM and spawns a grandchild sleep.
      process.on("SIGTERM", () => {});
      init(true);
      spawn(
        "perl",
        ["-e", `$SIG{TERM} = "IGNORE"; setpgrp(0,0); my $p = fork(); if ($p == 0) { exec "sleep", "${marker}"; } waitpid($p, 0);`],
        { stdio: "ignore" },
      );
      print({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: `sleep ${marker}`, description: "Wait tree" } }] } });
      waitForever();
      break;
    case "ignore-stop":
      // Ignores SIGTERM and starts a command in a process group of its own, which a kill of its group does not reach.
      process.on("SIGTERM", () => {});
      init(true);
      spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" });
      print({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: `sleep ${marker}`, description: "Wait" } }] } });
      waitForever();
      break;
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
}
