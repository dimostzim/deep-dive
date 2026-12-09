// The real-run test of one agent program, started by hand: it creates a board from one short PDF on the
// server, lets the agent program fill it, and checks that the run finishes and that every card it wrote
// passes the card checker. It uses the subscription of the signed-in user and takes minutes. The run's
// folder is kept, so that the cards can be looked at afterwards.

import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import type { AgentProgram, ModelChoice } from "../src/agent-programs/agent-program.ts";
import { ANTIGRAVITY_DEFAULT_CHOICE, AntigravityConnection } from "../src/agent-programs/antigravity.ts";
import { CLAUDE_CODE_DEFAULT_CHOICE, ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { CODEX_DEFAULT_CHOICE, CodexConnection } from "../src/agent-programs/codex.ts";
import { CARD_ORDER_FILE, CARDS_FOLDER, INTEREST_PROFILE_FILE, RUN_LOGS_FOLDER } from "../src/server/board-store.ts";
import { startServer } from "../src/server/server.ts";
import type { BoardReport } from "../src/shared/api.ts";
import { writeTinyPaper } from "./tiny-paper.ts";

const POLL_INTERVAL_MS = 1000;
/** By the value of --agent-program: each agent program's default model and effort level, and its connection with the chosen ones. */
const AGENT_PROGRAMS: Record<string, { defaultChoice: ModelChoice; connect: (choice: ModelChoice) => AgentProgram }> = {
  "claude-code": { defaultChoice: CLAUDE_CODE_DEFAULT_CHOICE, connect: (defaultChoice) => new ClaudeCodeConnection("claude", { defaultChoice }) },
  codex: { defaultChoice: CODEX_DEFAULT_CHOICE, connect: (defaultChoice) => new CodexConnection("codex", { defaultChoice }) },
  antigravity: { defaultChoice: ANTIGRAVITY_DEFAULT_CHOICE, connect: (defaultChoice) => new AntigravityConnection("agy", { defaultChoice }) },
};

const { values } = parseArgs({
  options: {
    "runs-folder": { type: "string" },
    "agent-program": { type: "string", default: "claude-code" },
    // The agent program's default model and effort level when absent.
    model: { type: "string" },
    effort: { type: "string" },
    // For a model that has no effort levels.
    "no-effort": { type: "boolean", default: false },
  },
});
const agentProgramName = values["agent-program"];
const agentProgramChoice = AGENT_PROGRAMS[agentProgramName];
if (values["runs-folder"] === undefined || agentProgramChoice === undefined) {
  console.error(
    `usage: node test/real-run.ts --runs-folder <folder> [--agent-program ${Object.keys(AGENT_PROGRAMS).join(" | ")}] [--model <model>] [--effort <level> | --no-effort]`,
  );
  process.exit(2);
}
const model = values.model ?? agentProgramChoice.defaultChoice.model;
const effort = values["no-effort"] ? undefined : (values.effort ?? agentProgramChoice.defaultChoice.effort);
const runFolder = path.resolve(values["runs-folder"], `${agentProgramName}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const boardsFolder = path.join(runFolder, "boards");
const paperPath = path.join(runFolder, "dropped", "paper.pdf");
await mkdir(boardsFolder, { recursive: true });
await mkdir(path.dirname(paperPath));
await writeTinyPaper(paperPath);

const agentProgram = agentProgramChoice.connect({ model, effort });
const server = await startServer({
  boardsFolder,
  settingsFile: path.join(runFolder, "settings.json"),
  rendererFolder: path.resolve("dist", "renderer"),
  agentPrograms: [agentProgram],
  cardCheckIntervalMs: 500,
  // Without the window, the button of an enlarged extracted card only says what it would open.
  openSourcePage: async (filePath, page) => console.log(`Open ${filePath} at page ${page}`),
});
// A signal stops the run as quitting the app does; the agent program is in a process group of its own and would outlive this script.
let stoppedBy: NodeJS.Signals | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stoppedBy = signal;
    void server.close();
  });
}

async function readBoard(boardId: string): Promise<BoardReport> {
  const response = await fetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url));
  if (!response.ok) throw new Error(`Reading the board failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as BoardReport;
}

/** Creates the board, prints the status line whenever it changes, and returns the board once the run has ended. */
async function followRun(): Promise<BoardReport> {
  const created = await fetch(new URL("/api/boards", server.url), {
    method: "POST",
    body: JSON.stringify({ name: "Tiny paper", sourcePaths: [paperPath], interestLine: "" }),
  });
  if (created.status !== 201) throw new Error(`Creating the board failed: ${created.status} ${await created.text()}`);
  let board = (await created.json()) as BoardReport;
  let lastProgress = "";
  while (board.run !== null) {
    if (board.run.progress !== lastProgress) {
      lastProgress = board.run.progress;
      console.log(`[${((Date.now() - startedAt) / 1000).toFixed(0).padStart(4)} s] ${lastProgress} (${board.cards.length} cards shown)`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    board = await readBoard(board.id);
  }
  return board;
}

/** Reads a JSON file of the board folder; a missing file or one that is not JSON gives undefined. */
async function readJson(filePath: string): Promise<any> {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

console.log(`Run folder: ${runFolder}\n${agentProgramName}, model ${model}, effort ${effort ?? "none"}`);
const startedAt = Date.now();
let board: BoardReport | undefined;
try {
  board = await followRun();
} catch (error) {
  // A signal closes the server, so following the run fails; that is a stop, not an error of the script.
  if (stoppedBy === undefined) throw error;
} finally {
  // An error of this script stops the run too, so that no agent program is left running.
  await server.close();
}
if (stoppedBy !== undefined || board === undefined) {
  console.log(`REAL-RUN TEST STOPPED by ${stoppedBy}`);
  process.exit(1);
}
const minutes = (Date.now() - startedAt) / 60_000;

const boardFolder = path.join(boardsFolder, board.id);
// A run that failed before it started its agent program has no run log.
const runLogs = await readdir(path.join(boardFolder, RUN_LOGS_FOLDER)).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return [];
  throw error;
});
const runLog = runLogs.length === 1 ? await readFile(path.join(boardFolder, RUN_LOGS_FOLDER, runLogs[0]!), "utf8") : "";
const writtenCardIds = (await readdir(path.join(boardFolder, CARDS_FOLDER))).filter((name) => name.endsWith(".html")).map((name) => name.slice(0, -".html".length));
const shownCards = await Promise.all(
  board.cards.map(async (card) => ({ ...card, record: await readJson(path.join(boardFolder, CARDS_FOLDER, card.id + ".json")) })),
);
for (const { id, width, record } of shownCards) {
  const origin = record.kind === "extracted" ? `${record.source} page ${record.page}, ${record.figure}, caption ${JSON.stringify(record.caption)}` : `rests on ${record.restsOn?.join(", ")}`;
  console.log(`${id}: ${record.kind}, width ${width}, ${origin}; ${record.agentProgram}, ${record.model}, ${record.date}`);
}
const cardOrder: unknown = await readJson(path.join(boardFolder, CARD_ORDER_FILE));
const interestProfile = (await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8").catch(() => "")).trim();
const shownCardIds = shownCards.map((card) => card.id);

const failures = [
  runLogs.length !== 1 && `${runLogs.length} run logs`,
  runLog.trim() === "" && "the run log is empty",
  // A run that failed, or ended without saying how it ended, leaves its reason in the end-of-run message.
  board.endOfRunMessage !== null && `the end-of-run message is: ${board.endOfRunMessage}`,
  writtenCardIds.length === 0 && "no card was written",
  ...writtenCardIds.filter((id) => !shownCardIds.includes(id)).map((id) => `the card ${id} does not pass the card checker`),
  ...shownCards.filter((card) => card.record.agentProgram !== agentProgram.name).map((card) => `the card record of ${card.id} does not name ${agentProgram.name}`),
  interestProfile === "" && "the interest profile is empty",
  !(Array.isArray(cardOrder) && JSON.stringify([...cardOrder].sort()) === JSON.stringify([...shownCardIds].sort())) &&
    "the card order does not list exactly the cards shown",
].filter((failure) => failure !== false);
const countKind = (kind: string) => shownCards.filter((card) => card.record.kind === kind).length;
console.log(`${minutes.toFixed(1)} minutes; ${countKind("extracted")} extracted cards, ${countKind("insight")} insight cards`);
console.log(failures.length === 0 ? "REAL-RUN TEST PASSED" : `REAL-RUN TEST FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);
