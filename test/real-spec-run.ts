// The real-run test of running a spec with one agent program, started by hand. It creates a board with the fake
// agent program, so that no subscription is spent on a board run, writes a spec whose one script takes longer than
// the agent program's limit on one shell command, and runs the spec with the real agent program. It checks that the
// script finishes and saves its result, that the run ends done with its manifest written, and that no process
// started from the run's folder is left. With --stop, it stops the run once a saved script has run for 15 seconds,
// and checks that every process started from the run's folder ends. It uses the subscription of the signed-in user. The run's
// folder is kept, so that the run folder and the run log can be looked at afterwards.

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import type { AgentProgram, ModelChoice } from "../src/agent-programs/agent-program.ts";
import { readProcessList } from "../src/agent-programs/agent-process.ts";
import { ANTIGRAVITY_DEFAULT_CHOICE, AntigravityConnection } from "../src/agent-programs/antigravity.ts";
import { CLAUDE_CODE_DEFAULT_CHOICE, ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { CODEX_DEFAULT_CHOICE, CodexConnection } from "../src/agent-programs/codex.ts";
import { FakeAgentProgram } from "../src/agent-programs/fake-agent-program.ts";
import { JOBS_WORK_FOLDER, RUN_LOGS_FOLDER } from "../src/server/board-store.ts";
import { mergeProgramPath } from "../src/server/platform.ts";
import { BACKGROUND_RECORD_EXTENSION, listUvFolders, pinUvDownload } from "../src/server/python-environment.ts";
import { startServer, type RunningServer } from "../src/server/server.ts";
import type { BoardReport, QueuedJobReport } from "../src/shared/api.ts";
import { writeTinyTable } from "./tiny-table.ts";

process.env.PATH = mergeProgramPath(process.env).PATH;

const POLL_INTERVAL_MS = 1000;
const SPEC_ID = "j-realrn-background-timing";
const AGENT_PROGRAMS: Record<string, { defaultChoice: ModelChoice; connect: (choice: ModelChoice) => AgentProgram }> = {
  "claude-code": { defaultChoice: CLAUDE_CODE_DEFAULT_CHOICE, connect: (defaultChoice) => new ClaudeCodeConnection("claude", { defaultChoice }) },
  codex: { defaultChoice: CODEX_DEFAULT_CHOICE, connect: (defaultChoice) => new CodexConnection("codex", { defaultChoice }) },
  antigravity: { defaultChoice: ANTIGRAVITY_DEFAULT_CHOICE, connect: (defaultChoice) => new AntigravityConnection("agy", { defaultChoice, ...antigravityProfileHome() }) },
};

const { values } = parseArgs({
  options: {
    "runs-folder": { type: "string" },
    "agent-program": { type: "string", default: "claude-code" },
    // The Antigravity profile folder, with its sign-in; the one of the app's data folder when absent.
    "antigravity-profile": { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    // How long the spec's script runs; longer than the agent program's limit on one shell command.
    "script-minutes": { type: "string", default: "11" },
    stop: { type: "boolean", default: false },
  },
});
/** The Antigravity profile folder that --antigravity-profile names, or nothing for the default one. */
function antigravityProfileHome(): { profileHome?: string } {
  const profile = values["antigravity-profile"];
  return profile === undefined ? {} : { profileHome: path.resolve(profile) };
}
const agentProgramName = values["agent-program"];
const agentProgramChoice = AGENT_PROGRAMS[agentProgramName];
const scriptMinutes = Number(values["script-minutes"]);
if (values["runs-folder"] === undefined || agentProgramChoice === undefined || !(scriptMinutes > 0)) {
  console.error(
    `usage: node test/real-spec-run.ts --runs-folder <folder> [--agent-program ${Object.keys(AGENT_PROGRAMS).join(" | ")}] [--antigravity-profile <folder>] [--model <model>] [--effort <level>] [--script-minutes <minutes>] [--stop]`,
  );
  process.exit(2);
}
const model = values.model ?? agentProgramChoice.defaultChoice.model;
const effort = values.effort ?? agentProgramChoice.defaultChoice.effort;
const runFolder = path.resolve(values["runs-folder"], `${agentProgramName}-spec-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const boardsFolder = path.join(runFolder, "boards");
const dataFolder = path.join(runFolder, "app data");
const tablePath = path.join(runFolder, "dropped", "growth.csv");
await mkdir(boardsFolder, { recursive: true });
await mkdir(dataFolder, { recursive: true });
await mkdir(path.dirname(tablePath));
await writeTinyTable(tablePath);

const SPEC_TEXT = `# Background timing check

## Question
Does a script that runs for ${scriptMinutes} minutes finish and save its result?

## Why
It checks that a long script survives the limit on one shell command.

## Data
None; the script makes its own numbers.

## Steps
1. Write and run one Python script that waits ${scriptMinutes} minutes in steps of 10 seconds, printing the elapsed seconds after each step, and then saves timing.csv in the outputs folder with one header line "seconds" and one row: the seconds it ran. (independent)

## Expected results
timing.csv with at least ${scriptMinutes * 60} seconds. It needs no card.

## Estimate
about ${scriptMinutes}-${scriptMinutes + 3} min
`;

function startTestServer(agentPrograms: AgentProgram[]): Promise<RunningServer> {
  return startServer({
    boardsFolder,
    settingsFile: path.join(runFolder, "settings.json"),
    rendererFolder: path.resolve("dist", "renderer"),
    agentPrograms,
    cardCheckIntervalMs: 500,
    uvSetup: { uvFolders: listUvFolders(), dataFolder, uvDownload: pinUvDownload() },
    openSourcePage: async () => {},
    openExternalLink: async () => {},
    openSignInLink: async () => {
      throw new Error("Sign-in is not supported in the real-run test.");
    },
  });
}

async function request(server: RunningServer, urlPath: string, init: RequestInit = {}): Promise<BoardReport> {
  const response = await fetch(new URL(urlPath, server.url), { ...init, headers: server.authHeaders });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${urlPath} failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as BoardReport;
}

/** The ids and command lines of this user's processes whose command line names `fragment`. */
function listProcessesNaming(fragment: string): { pid: number; args: string }[] {
  const ownUid = process.getuid?.();
  return readProcessList(["-ww", "-o", "pid=,uid=,args="])
    .split("\n")
    .map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row))
    .filter((match) => match !== null && Number(match[2]) === ownUid && match[3]!.includes(fragment))
    .map((match) => ({ pid: Number(match![1]), args: match![3]! }));
}

// The board is made by the fake agent program, so that its first run spends nothing.
const fakeServer = await startTestServer([new FakeAgentProgram([])]);
const created = await request(fakeServer, "/api/boards", {
  method: "POST",
  body: JSON.stringify({ name: "Spec run test", sourcePaths: [tablePath], interestLine: "" }),
});
for (let board = created; board.run !== null; board = await request(fakeServer, `/api/boards/${created.id}`)) {
  await new Promise((resolve) => setTimeout(resolve, 100));
}
await fakeServer.close();
const boardFolder = path.join(boardsFolder, created.id);
await mkdir(path.join(boardFolder, JOBS_WORK_FOLDER), { recursive: true });
await writeFile(path.join(boardFolder, JOBS_WORK_FOLDER, `${SPEC_ID}.md`), SPEC_TEXT);

const agentProgram = agentProgramChoice.connect({ model, effort });
const server = await startTestServer([agentProgram]);
let stoppedBy: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stoppedBy = signal;
    void server.close();
  });
}
console.log(`Run folder: ${runFolder}\n${agentProgramName}, model ${model}, effort ${effort ?? "none"}, script ${scriptMinutes} min${values.stop ? ", stopped once its script runs" : ""}`);

const boardPath = `/api/boards/${encodeURIComponent(created.id)}`;
const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(0).padStart(4)} s`;
/** When a process naming the run folder was first and last seen, by its command line. */
const seenProcesses = new Map<string, { first: number; last: number }>();
let job: QueuedJobReport | undefined;
let runId: string | undefined;
let leftProcesses: { pid: number; args: string }[] = [];
try {
  await request(server, `${boardPath}/agent-program-choice`, {
    method: "PUT",
    body: JSON.stringify({ agentProgram: agentProgram.name, model, ...(effort === undefined ? {} : { effort }) }),
  });
  let board = await request(server, `${boardPath}/jobs/${SPEC_ID}/run`, { method: "POST" });
  runId = board.queuedJobs.find((candidate) => candidate.id === SPEC_ID)?.run?.id;
  if (runId === undefined) throw new Error("The spec did not start a run.");
  const fragment = `work/analyses/${SPEC_ID}/runs/${runId}`;
  let lastProgress = "";
  let isStopping = false;
  for (;;) {
    job = board.queuedJobs.find((candidate) => candidate.id === SPEC_ID);
    if (job?.run === null) break;
    const progress = board.targetedRuns.find((run) => run.id === runId)?.progress ?? "";
    if (progress !== lastProgress) {
      lastProgress = progress;
      console.log(`[${elapsed()}] ${progress}`);
    }
    const processes = listProcessesNaming(fragment);
    for (const { args } of processes) {
      const seen = seenProcesses.get(args);
      if (seen === undefined) console.log(`[${elapsed()}] started from the run folder: ${args.slice(-200)}`);
      seenProcesses.set(args, { first: seen?.first ?? Date.now(), last: Date.now() });
    }
    // Stopped once a saved script has run for a while, so that it runs in the background by then.
    const scriptRunningSince = [...seenProcesses.entries()].find(([args]) => args.includes(`${fragment}/scripts/`))?.[1].first;
    if (values.stop && scriptRunningSince !== undefined && Date.now() - scriptRunningSince > 15_000 && !isStopping) {
      isStopping = true;
      console.log(`[${elapsed()}] stopping the run`);
      await request(server, `${boardPath}/runs/${runId}/stop`, { method: "POST" });
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    board = await request(server, boardPath);
  }
  // A killed process takes a moment to go.
  for (let attempt = 0; attempt < 20; attempt++) {
    leftProcesses = listProcessesNaming(fragment);
    if (leftProcesses.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
} finally {
  await server.close();
}
if (stoppedBy !== undefined || job === undefined || runId === undefined) {
  console.log(`REAL SPEC RUN TEST STOPPED by ${stoppedBy}`);
  process.exit(1);
}

const minutes = (Date.now() - startedAt) / 60_000;
const specRunFolder = path.join(boardFolder, "work", "analyses", SPEC_ID, "runs", runId);
const manifest = JSON.parse(await readFile(path.join(specRunFolder, "manifest.json"), "utf8").catch(() => "null"));
const timing = await readFile(path.join(specRunFolder, "outputs", "timing.csv"), "utf8").catch(() => undefined);
const timedSeconds = Number(timing?.trim().split("\n")[1]);
const runLogs = await readdir(path.join(boardFolder, RUN_LOGS_FOLDER));
const runLog = (await Promise.all(runLogs.filter((name) => name.includes(runId!)).map((name) => readFile(path.join(boardFolder, RUN_LOGS_FOLDER, name), "utf8")))).join("\n");
const longestSeenMinutes = Math.max(0, ...[...seenProcesses.values()].map(({ first, last }) => (last - first) / 60_000));
const runFolderFiles = (await readdir(specRunFolder, { recursive: true })).sort();
// What the board's background command started, by the records it left next to its logs.
const recordedPids = await Promise.all(
  runFolderFiles
    .filter((file) => file.endsWith(BACKGROUND_RECORD_EXTENSION))
    .map(async (file) => (JSON.parse(await readFile(path.join(specRunFolder, file), "utf8")) as { pid: number }).pid),
);
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
console.log(`files of the run folder: ${runFolderFiles.join(", ")}`);
console.log(`processes recorded by the background command: ${recordedPids.join(", ") || "none"}; alive: ${recordedPids.filter(isAlive).join(", ") || "none"}`);
console.log(`processes started from the run folder: ${seenProcesses.size}; longest seen ${longestSeenMinutes.toFixed(1)} min`);
console.log(`nohup commands in the run log: ${(runLog.match(/nohup[^"\\]{0,200}/g) ?? []).length}`);
console.log(`summary: ${manifest?.summary}`);
console.log(`${minutes.toFixed(1)} minutes; spec state ${job.state}; manifest outcome ${manifest?.outcome}; timing.csv ${timing === undefined ? "missing" : `${timedSeconds} s`}`);

const failures = values.stop
  ? [
      ![...seenProcesses.keys()].some((args) => args.includes("/scripts/")) && "no saved script ran before the stop",
      recordedPids.length === 0 && "the background command recorded no process",
      recordedPids.some(isAlive) && "a process the background command recorded is still alive",
      job.state !== "stopped" && `the spec's state is ${job.state}, not stopped`,
      manifest?.outcome !== "stopped" && `the manifest's outcome is ${manifest?.outcome}`,
      leftProcesses.length > 0 && `processes started from the run folder are left: ${leftProcesses.map(({ pid, args }) => `${pid} ${args}`).join("; ")}`,
    ]
  : [
      job.state !== "done" && `the spec's state is ${job.state}, not done`,
      manifest?.outcome !== "done" && `the manifest's outcome is ${manifest?.outcome}`,
      !(timedSeconds >= scriptMinutes * 60) && `timing.csv holds ${timing === undefined ? "nothing" : timedSeconds}, not at least ${scriptMinutes * 60} seconds`,
      !manifest?.outputs?.some((output: { file: string }) => output.file.endsWith("/outputs/timing.csv")) && "the manifest lists no timing.csv",
      !(manifest?.scripts?.length > 0) && "the manifest lists no script",
      recordedPids.length === 0 && "the background command recorded no process",
      leftProcesses.length > 0 && `processes started from the run folder are left: ${leftProcesses.map(({ pid, args }) => `${pid} ${args}`).join("; ")}`,
    ];
const found = failures.filter((failure) => failure !== false);
console.log(found.length === 0 ? "REAL SPEC RUN TEST PASSED" : `REAL SPEC RUN TEST FAILED: ${found.join("; ")}`);
process.exit(found.length === 0 ? 0 : 1);
