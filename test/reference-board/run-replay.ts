// Replays the visits of the reference board, started by hand: it starts the server of the app in --app-folder (this
// checkout, or a worktree of an older commit, built with `npm ci`) with scripts/start-server.ts and a throwaway data
// folder, drives it through its HTTP interface, and writes into a new folder of the runs folder the boards, the two
// exports, the server's log, replay.json, the readable table replay.md and the page final-board.html. With a real agent
// program it uses the subscription of the signed-in user and takes an hour or more.

import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, promisify } from "node:util";
import { API_TOKEN_HEADER } from "../../src/server/server.ts";
import type { AgentProgramChoice, AgentProgramReport } from "../../src/shared/api.ts";
import { replayReferenceBoard, ServerLogReader, type ReplayServer } from "./replay.ts";
import { REPLAY_TABLE_FILE, writeReplayReport } from "./write-replay-report.ts";

const TIMING = { pollMs: 1000, settleMs: 10_000, runStartWaitMs: 120_000 };

const { values } = parseArgs({
  options: {
    "runs-folder": { type: "string" },
    "app-folder": { type: "string", default: "." },
    "fake-agent-program": { type: "boolean", default: false },
    // The agent program by its name, as "Antigravity"; the server's default when absent.
    "agent-program": { type: "string" },
    // The agent program's default model and effort level when absent.
    model: { type: "string" },
    effort: { type: "string" },
    // The Antigravity profile folder, with its sign-in; otherwise one in the throwaway data folder, not signed in.
    "antigravity-profile": { type: "string" },
  },
});
if (values["runs-folder"] === undefined) {
  console.error("usage: node test/reference-board/run-replay.ts --runs-folder <folder> [--app-folder <folder>] [--fake-agent-program | --agent-program <name> [--model <model>] [--effort <level>]] [--antigravity-profile <folder>]");
  process.exit(2);
}
const appFolder = path.resolve(values["app-folder"]);
const commit = (await promisify(execFile)("git", ["-C", appFolder, "rev-parse", "--short", "HEAD"])).stdout.trim();
const runFolder = path.resolve(values["runs-folder"], `${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const boardsFolder = path.join(runFolder, "boards");
await mkdir(boardsFolder, { recursive: true });

const serverLog = createWriteStream(path.join(runFolder, "server.log"));
const serverLogReader = new ServerLogReader();
const child = spawn(
  process.execPath,
  [
    "scripts/start-server.ts",
    "--boards-folder",
    boardsFolder,
    "--throwaway-data-folder",
    ...(values["fake-agent-program"] ? ["--fake-agent-program"] : []),
    ...(values["antigravity-profile"] === undefined ? [] : ["--antigravity-profile", path.resolve(values["antigravity-profile"])]),
  ],
  { cwd: appFolder, stdio: ["ignore", "pipe", "pipe"] },
);
const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
for (const stream of [child.stdout, child.stderr]) {
  createInterface({ input: stream }).on("line", (line) => {
    serverLogReader.readLine(line);
    // The launch address holds the access token of the server, which the replay keeps in memory only.
    serverLog.write(line.includes("token=") ? "[the launch address, with its access token, left out]\n" : `${line}\n`);
  });
}
// A signal stops the server, which stops the runs: the agent programs are in process groups of their own.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill("SIGTERM"));

const launchUrl = await new Promise<URL>((resolve, reject) => {
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.includes("token=")) resolve(new URL(line.trim()));
  });
  void exited.then((code) => reject(new Error(`the server exited with ${code} before it started; see ${path.join(runFolder, "server.log")}`)));
});
const server: ReplayServer = {
  url: new URL(launchUrl.origin),
  authHeaders: { [API_TOKEN_HEADER]: launchUrl.searchParams.get("token")! },
  boardsFolder,
};

/** The named agent program with the given model and effort level, or its defaults; undefined for the server's default. */
async function chooseAgentProgram(): Promise<AgentProgramChoice | undefined> {
  const name = values["agent-program"];
  if (name === undefined) return undefined;
  const response = await fetch(new URL("/api/agent-programs", server.url), { headers: server.authHeaders });
  const report = ((await response.json()) as AgentProgramReport[]).find((agentProgram) => agentProgram.name === name);
  if (report === undefined || report.unavailableReason !== null) throw new Error(`The agent program ${name} is not available: ${report?.unavailableReason ?? "unknown name"}.`);
  const effort = values.effort ?? report.defaultChoice.effort;
  return { agentProgram: name, model: values.model ?? report.defaultChoice.model, ...(effort === undefined ? {} : { effort }) };
}

console.log(`Run folder: ${runFolder}\nApp ${commit} in ${appFolder}`);
try {
  const record = await replayReferenceBoard({
    server,
    serverLogReader,
    runFolder,
    agentProgramChoice: await chooseAgentProgram(),
    timing: TIMING,
    onVisit: (visit) => console.log(`[${new Date().toISOString()}] ${visit.visit}: ${visit.action}; ${visit.cardsAdded.length} cards added in ${visit.seconds} s`),
  });
  await writeReplayReport(runFolder, { appFolder, commit }, record);
  console.log(`Wrote ${path.join(runFolder, REPLAY_TABLE_FILE)}`);
} finally {
  child.kill("SIGTERM");
  await exited;
  serverLog.end();
}
