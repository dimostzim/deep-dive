#!/usr/bin/env node
// Stands in for Codex in the tests: prints the JSON lines `codex exec --json` prints. It answers
// `login status` and `debug models` as Codex does; with STAND_IN_VARIANT=signed-out it is signed out, and
// with STAND_IN_VARIANT=changed-catalog its model catalog has another shape.
// In hot-spare `exec ... -` mode, it appends its startup PID to `stand-in-spares.jsonl`, waits for the
// instruction on stdin until EOF, and writes its startup args, the names of its environment variables and its
// run record to `stand-in-call.json` and `stand-in-turns.jsonl`.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const print = (message: unknown) => console.log(JSON.stringify(message));
const efforts = (...levels: string[]) => levels.map((effort) => ({ effort, description: `${effort} reasoning` }));
const waitForever = () => setInterval(() => {}, 1000);
const started = () => {
  print({ type: "thread.started", thread_id: "stand-in-thread" });
  print({ type: "turn.started" });
};
const command = (id: string, commandLine: string) => {
  print({ type: "item.started", item: { id, type: "command_execution", command: commandLine, exit_code: null, status: "in_progress" } });
};
const spawnReparentedSleep = (marker: string) => {
  execFileSync("sh", ["-c", `sleep ${marker} </dev/null >/dev/null 2>&1 &`], { stdio: "ignore" });
};
const spawnSubgroupSleep = (marker: string) => {
  execFileSync("perl", ["-e", `my $p = fork(); if ($p == 0) { setpgrp(0,0); open STDIN, "</dev/null"; open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec "sleep", "${marker}"; } exit 0;`], { stdio: "ignore" });
};
const USAGE_LIMIT = "You’ve hit your usage limit. Try again at 10:21 PM.";

if (args[0] === "login" && args[1] === "status") {
  if (process.env.STAND_IN_VARIANT === "signed-out") {
    console.error("Not logged in");
    process.exitCode = 1;
  } else {
    console.error("Logged in using ChatGPT");
  }
} else if (args[0] === "debug" && args[1] === "models") {
  const models = [
    { slug: "gpt-stand-in", display_name: "GPT-Stand-In", visibility: "list", supported_reasoning_levels: efforts("low", "medium", "high") },
    { slug: "gpt-hidden", display_name: "GPT-Hidden", visibility: "hide", supported_reasoning_levels: efforts("low") },
    { slug: "gpt-small", display_name: "GPT Small", visibility: "list", supported_reasoning_levels: efforts("low", "medium") },
  ];
  // As a later Codex might print it: the catalog under another name.
  print(process.env.STAND_IN_VARIANT === "changed-catalog" ? { catalog: models } : { models });
} else if (args[0] === "exec") {
  appendFileSync("stand-in-spares.jsonl", JSON.stringify({ pid: process.pid, args }) + "\n");
  const runWithInstruction = (instruction: string) => {
    writeFileSync("stand-in-call.json", JSON.stringify({ args, pid: process.pid, turnCount: 1, instruction, environmentNames: Object.keys(process.env) }));
    appendFileSync("stand-in-turns.jsonl", JSON.stringify({ pid: process.pid, turnCount: 1, instruction }) + "\n");
    const SCENARIO_FILE = "stand-in-scenario.txt";
    const [scenario, marker] = (existsSync(SCENARIO_FILE) ? readFileSync(SCENARIO_FILE, "utf8").trim() : instruction).split(" ");
    switch (scenario) {
      case "finish":
        started();
        console.log("a line that is not JSON");
        // As Codex reports a lost connection before it tries again.
        print({ type: "error", message: "Reconnecting... 1/5" });
        print({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Reading the sources." } });
        command("item_1", "/bin/zsh -lc 'pdfinfo sources/paper.pdf'");
        print({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "pdfinfo", aggregated_output: "Pages: 2", exit_code: 0, status: "completed" } });
        print({ type: "item.started", item: { id: "item_2", type: "file_change", changes: [{ path: path.resolve("cards/table-1.html"), kind: "add" }], status: "in_progress" } });
        print({ type: "item.started", item: { id: "item_3", type: "web_search", query: "", action: { type: "other" } } });
        print({ type: "item.completed", item: { id: "item_4", type: "reasoning", text: "" } });
        print({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } });
        break;
      case "subagents":
        started();
        print({ type: "item.started", item: { id: "item_1", type: "collab_tool_call", tool: "spawn_agent", prompt: "Inspect Figure 2 in paper.pdf" } });
        print({ type: "item.started", item: { id: "item_2", type: "collab_tool_call", tool: "spawn_agent" } });
        print({ type: "item.started", item: { id: "item_3", type: "collab_tool_call", tool: "send_input", prompt: "Also check Table 1" } });
        print({ type: "item.started", item: { id: "item_4", type: "collab_tool_call", tool: "wait" } });
        print({ type: "item.started", item: { id: "item_5", type: "collab_tool_call", tool: "close_agent" } });
        print({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } });
        break;
      case "usage-limit":
        // As Codex reports a usage limit: an error event, then the failed turn, and exit code 1.
        started();
        print({ type: "error", message: USAGE_LIMIT });
        print({ type: "turn.failed", error: { message: USAGE_LIMIT } });
        process.exitCode = 1;
        break;
      case "no-end":
        started();
        console.error("stand-in crashed");
        process.exitCode = 1;
        break;
      case "unread":
        started();
        writeFileSync("unread-sources.json", JSON.stringify([{ source: "growth.csv", reason: "the file is empty" }]));
        print({ type: "turn.completed", usage: {} });
        break;
      case "leave-behind":
        // Ends its turn while a shell command it started outside its process group still runs, and exits a moment later.
        started();
        spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" }).unref();
        command("item_1", `sleep ${marker} &`);
        setTimeout(() => print({ type: "turn.completed", usage: {} }), 300);
        setTimeout(() => {}, 500);
        break;
      case "reparented-finish":
        started();
        spawnReparentedSleep(marker!);
        print({ type: "turn.completed", usage: {} });
        break;
      case "reparented-crash":
        started();
        spawnReparentedSleep(marker!);
        console.error("stand-in crashed with reparented child");
        process.exit(1);
        break;
      case "reparented-hang":
        started();
        spawnReparentedSleep(marker!);
        command("item_1", `sleep ${marker}`);
        waitForever();
        break;
      case "subgroup-crash":
        started();
        spawnSubgroupSleep(marker!);
        console.error("stand-in crashed with subgroup child");
        process.exit(1);
        break;
      case "outside-group":
        // Codex starts its shell commands outside its own process group; this one also ignores SIGTERM.
        process.on("SIGTERM", () => {});
        started();
        spawn("perl", ["-e", `setpgrp(0,0); exec "sleep", "${marker}"`], { stdio: "ignore" });
        command("item_1", `sleep ${marker}`);
        waitForever();
        break;
      case "crash-after-turn":
        started();
        print({ type: "turn.completed", usage: {} });
        setTimeout(() => process.exit(1), 50);
        break;
      case "delayed-finish":
        started();
        print({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Working on board." } });
        setTimeout(() => print({ type: "turn.completed", usage: {} }), 300);
        break;
      default:
        console.error(`unknown scenario ${scenario}`);
        process.exit(1);
    }
  };

  if (args.at(-1) === "-") {
    const slowClose = process.env.STAND_IN_VARIANT === "slow-close";
    if (slowClose) process.on("SIGTERM", () => {});
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on("end", () => {
      const instruction = Buffer.concat(chunks).toString("utf8");
      // Idle hot spare closed via stdin EOF without receiving an instruction.
      if (instruction === "") {
        if (slowClose) {
          waitForever();
          return;
        }
        process.exit(0);
      }
      runWithInstruction(instruction);
    });
  } else {
    runWithInstruction(args.at(-1) ?? "");
  }
} else {
  console.error(`unsupported invocation: ${args.join(" ")}`);
  process.exit(1);
}
