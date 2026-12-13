#!/usr/bin/env node
// Stands in for Claude Code in the tests: prints the stream-json lines Claude Code prints. It answers
// `auth status` as Claude Code does; with STAND_IN_VARIANT=signed-out it is signed out. Asked for its
// models, it answers the initialize control request. In hot-spare `--input-format stream-json` mode, it
// appends its startup PID to `stand-in-spares.jsonl`, waits on stdin for one user message, and writes its
// startup args, the names of its environment variables and its run record to `stand-in-call.json` and `stand-in-turns.jsonl`.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const print = (message: unknown) => console.log(JSON.stringify(message));
const init = (sandboxEnabled: boolean) =>
  print({ type: "system", subtype: "init", model: "claude-stand-in", permissionMode: "acceptEdits", sandbox_enabled: sandboxEnabled, tools: ["Bash"] });
const result = (isError: boolean, text: string) =>
  print({ type: "result", subtype: isError ? "error_during_execution" : "success", is_error: isError, num_turns: 2, duration_ms: 10, result: text });
const spawnReparentedSleep = (marker: string) => {
  execFileSync("sh", ["-c", `sleep ${marker} </dev/null >/dev/null 2>&1 &`], { stdio: "ignore" });
};
const spawnSubgroupSleep = (marker: string) => {
  execFileSync("perl", ["-e", `my $p = fork(); if ($p == 0) { setpgrp(0,0); open STDIN, "</dev/null"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec "sleep", "${marker}"; } exit 0;`], { stdio: "ignore" });
};

if (args[0] === "auth" && args[1] === "status") {
  const isSignedOut = process.env.STAND_IN_VARIANT === "signed-out";
  // Signed in, it names the account, which the app must never show.
  const account = isSignedOut ? {} : { email: "stand-in-user@example.com", orgName: "stand-in-user@example.com's Organization" };
  print({ loggedIn: !isSignedOut, authMethod: isSignedOut ? "none" : "claude.ai", apiProvider: "firstParty", ...account });
  if (isSignedOut) process.exitCode = 1;
} else if (args.includes("--input-format")) {
  // Model-catalog probes do not pass --model; only board hot spares / runs record to stand-in-spares.jsonl.
  if (args.includes("--model")) {
    appendFileSync("stand-in-spares.jsonl", JSON.stringify({ pid: process.pid, args }) + "\n");
  }
  let turnCount = 0;
  let ignoreClose = false;
  let keepAlive: NodeJS.Timeout | undefined;
  const holdOpen = () => {
    ignoreClose = true;
    keepAlive ??= setInterval(() => {}, 1000);
  };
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
    if (message.type === "control_request") {
      if (message.request?.subtype === "initialize") {
        const models = [
          { value: "sonnet", resolvedModel: "claude-stand-in", displayName: "Sonnet 5.5", supportedEffortLevels: ["low", "medium", "high"] },
          { value: "old-model", resolvedModel: "old-model", displayName: "Old model" },
        ];
        print({
          type: "control_response",
          response: { subtype: "success", request_id: message.request_id ?? "models", response: { account: { subscriptionType: "max" }, models } },
        });
      } else if (message.request?.subtype === "interrupt") {
        appendFileSync("stand-in-interrupts.jsonl", JSON.stringify({ pid: process.pid, requestId: message.request_id }) + "\n");
      }
      return;
    }
    if (message.type !== "user") return;
    turnCount += 1;
    const instruction = typeof message.message?.content === "string" ? message.message.content : "";
    writeFileSync("stand-in-call.json", JSON.stringify({ args, temporaryFolder: process.env.CLAUDE_CODE_TMPDIR, pid: process.pid, turnCount, instruction, environmentNames: Object.keys(process.env) }));
    appendFileSync("stand-in-turns.jsonl", JSON.stringify({ pid: process.pid, turnCount, instruction }) + "\n");
    const SCENARIO_FILE = "stand-in-scenario.txt";
    const [scenario, marker] = (existsSync(SCENARIO_FILE) ? readFileSync(SCENARIO_FILE, "utf8").trim() : instruction).split(" ");
    switch (scenario) {
      case "finish":
        init(true);
        console.log("a line that is not JSON");
        print({ type: "assistant", message: { content: [{ type: "text", text: "Reading the sources." }] } });
        print({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: path.resolve("cards/table-1.html") } }] } });
        print({ type: "user", message: { content: [{ type: "tool_result", content: "File created successfully" }] } });
        result(false, "Done.");
        break;
      case "subagents":
        init(true);
        print({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", name: "Task", input: { description: "Extract Figure 2 panels", prompt: "Long raw prompt that should not dump as JSON" } },
              { type: "tool_use", name: "Task", input: { prompt: "Compare methods across papers" } },
              { type: "tool_use", name: "Task", input: {} },
            ],
          },
        });
        result(false, "Done.");
        break;
      case "error":
        init(true);
        result(true, "usage limit reached");
        process.exit(1);
        break;
      case "no-end":
        init(true);
        console.error("stand-in crashed");
        process.exit(1);
        break;
      case "sandbox-off":
        init(false);
        // Its own end comes after the refusal and must not replace it.
        result(false, "Done.");
        holdOpen();
        break;
      case "sandbox-undefined":
        print({ type: "system", subtype: "init", model: "claude-stand-in", permissionMode: "acceptEdits", tools: ["Bash"] });
        // Its own end comes after the refusal and must not replace it.
        result(false, "Done.");
        holdOpen();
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
        // Leaves a command running in its process group when the turn ends, as a background command does.
        init(true);
        spawn("sleep", [marker!], { stdio: "ignore" }).unref();
        result(false, "Done.");
        break;
      case "reparented-finish":
        // Starts a backgrounded sleep reparented to init (PID 1) in the root process group, then finishes cleanly.
        init(true);
        spawnReparentedSleep(marker!);
        result(false, "Done.");
        break;
      case "reparented-crash":
        // Starts a backgrounded sleep reparented to init (PID 1) in the root process group, then crashes mid-turn.
        init(true);
        spawnReparentedSleep(marker!);
        console.error("stand-in crashed with reparented child");
        process.exit(1);
        break;
      case "reparented-hang":
        // Starts a backgrounded sleep reparented to init (PID 1) in the root process group and stays open until closed.
        init(true);
        spawnReparentedSleep(marker!);
        print({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: `sleep ${marker}`, description: "Wait" } }] } });
        holdOpen();
        break;
      case "subgroup-crash":
        // Starts a child in a separate process group (same OS session, no setsid) reparented to PID 1, then crashes.
        init(true);
        spawnSubgroupSleep(marker!);
        console.error("stand-in crashed with subgroup child");
        process.exit(1);
        break;
      case "slow-teardown-finish":
        // Reports finish cleanly while ignoring stdin close and SIGTERM so teardown waits STOP_GRACE_MS (tests Stop during teardown).
        process.on("SIGTERM", () => {});
        init(true);
        print({ type: "assistant", message: { content: [{ type: "text", text: "Finishing slowly." }] } });
        result(false, "Done.");
        holdOpen();
        break;
      case "delayed-finish":
        // Reports progress, waits briefly so callers can change choice mid-run, then finishes cleanly.
        init(true);
        print({ type: "assistant", message: { content: [{ type: "text", text: "Working on board." }] } });
        setTimeout(() => result(false, "Done."), 250);
        break;
      case "finish-when-released":
        // Reports progress and finishes cleanly once the test writes stand-in-release.txt into the board folder.
        init(true);
        print({ type: "assistant", message: { content: [{ type: "text", text: "Working on board." }] } });
        {
          const waitForRelease = setInterval(() => {
            if (!existsSync("stand-in-release.txt")) return;
            clearInterval(waitForRelease);
            result(false, "Done.");
          }, 20);
        }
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
        process.exit(1);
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
        holdOpen();
        break;
      case "ignore-stop":
        // Ignores SIGTERM and starts a command in a process group of its own, which a kill of its group does not reach.
        process.on("SIGTERM", () => {});
        init(true);
        spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" });
        print({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: `sleep ${marker}`, description: "Wait" } }] } });
        holdOpen();
        break;
      case "crash-after-turn":
        init(true);
        result(false, "Done.");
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
