// The real-run test of one agent program, started by hand: it creates a board from one short PDF and one
// small table on the server, lets the agent program fill it (a source ingest per source and the start-up questions
// run, then the board run after them), and checks that the runs finish, that every card written passes the card checker, that at least one of them is a computed card, and that packages
// went into the board's Python environment and into no other. The boards of all real-run tests in one runs
// folder share one data folder with the package cache folder, as the boards of the app do. It uses the
// subscription of the signed-in user and takes minutes. The run's folder is kept, so that the cards can be
// looked at afterwards.

import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import type { AgentProgram, ModelChoice } from "../src/agent-programs/agent-program.ts";
import { ANTIGRAVITY_DEFAULT_CHOICE, AntigravityConnection } from "../src/agent-programs/antigravity.ts";
import { CLAUDE_CODE_DEFAULT_CHOICE, ClaudeCodeConnection } from "../src/agent-programs/claude-code.ts";
import { CODEX_DEFAULT_CHOICE, CodexConnection } from "../src/agent-programs/codex.ts";
import { CARD_ORDER_FILE, CARDS_FOLDER, INTEREST_PROFILE_FILE, REMOVED_CARDS_FILE, RUN_LOGS_FOLDER } from "../src/server/board-store.ts";
import { mergeProgramPath } from "../src/server/platform.ts";
import { listUvFolders, PACKAGE_CACHE_FOLDER_NAME, pinUvDownload, PYTHON_COMMAND, PYTHON_ENVIRONMENT, PYTHON_FOLDER, UV_COMMAND } from "../src/server/python-environment.ts";

process.env.PATH = mergeProgramPath(process.env).PATH;
import { startServer } from "../src/server/server.ts";
import { START_UP_QUESTION_CARD_ID_PREFIX } from "../src/server/start-up-questions.ts";
import type { BoardReport, TargetedRunKind } from "../src/shared/api.ts";
import { writeTinyPaper } from "./tiny-paper.ts";
import { writeTinyTable } from "./tiny-table.ts";

const POLL_INTERVAL_MS = 1000;
/** How long no run may go on the board, without a board run having started, before the test stops waiting for one: none starts when every source ingest failed. */
const BOARD_RUN_START_WAIT_MS = 60_000;
/** By the value of --agent-program: each agent program's default model and effort level, and its connection with the chosen ones. */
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
    // The agent program's default model and effort level when absent.
    model: { type: "string" },
    effort: { type: "string" },
    // For a model that has no effort levels.
    "no-effort": { type: "boolean", default: false },
  },
});
/** The Antigravity profile folder that --antigravity-profile names, or nothing for the default one. */
function antigravityProfileHome(): { profileHome?: string } {
  const profile = values["antigravity-profile"];
  return profile === undefined ? {} : { profileHome: path.resolve(profile) };
}
const agentProgramName = values["agent-program"];
const agentProgramChoice = AGENT_PROGRAMS[agentProgramName];
if (values["runs-folder"] === undefined || agentProgramChoice === undefined) {
  console.error(
    `usage: node test/real-run.ts --runs-folder <folder> [--agent-program ${Object.keys(AGENT_PROGRAMS).join(" | ")}] [--antigravity-profile <folder>] [--model <model>] [--effort <level> | --no-effort]`,
  );
  process.exit(2);
}
const model = values.model ?? agentProgramChoice.defaultChoice.model;
const effort = values["no-effort"] ? undefined : (values.effort ?? agentProgramChoice.defaultChoice.effort);
const runFolder = path.resolve(values["runs-folder"], `${agentProgramName}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const boardsFolder = path.join(runFolder, "boards");
const paperPath = path.join(runFolder, "dropped", "paper.pdf");
const tablePath = path.join(runFolder, "dropped", "growth.csv");
await mkdir(boardsFolder, { recursive: true });
await mkdir(path.dirname(paperPath));
await writeTinyPaper(paperPath);
await writeTinyTable(tablePath);
// Shared by the boards of all real-run tests in the runs folder, as the app's data folder is by its boards. Its
// name and the board's name hold characters that a shell would read as its own; not a double quote, with
// which Codex 0.172.0 cannot build its sandbox for a folder.
const dataFolder = path.resolve(values["runs-folder"], `app data, $USER's copy`);
const packageCacheFolder = path.join(dataFolder, PACKAGE_CACHE_FOLDER_NAME);
const BOARD_NAME = `-Tiny paper, $USER's board`;
await mkdir(dataFolder, { recursive: true });
// Files changed after this marker in the folders the user's Pythons, uv and pip keep their files in were changed during the run.
const startMarker = path.join(runFolder, "started");
await writeFile(startMarker, "");

const agentProgram = agentProgramChoice.connect({ model, effort });
const server = await startServer({
  boardsFolder,
  settingsFile: path.join(runFolder, "settings.json"),
  rendererFolder: path.resolve("dist", "renderer"),
  agentPrograms: [agentProgram],
  cardCheckIntervalMs: 500,
  uvSetup: { uvFolders: listUvFolders(), dataFolder, uvDownload: pinUvDownload() },
  // Without the window, the button of an enlarged extracted card only says what it would open.
  openSourcePage: async (filePath, page) => console.log(`Open ${filePath} at page ${page}`),
  openExternalLink: async (url) => console.log(`Open ${url}`),
  openSignInLink: async () => {
    throw new Error("Sign-in is not supported in the real-run test.");
  },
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
  const response = await fetch(new URL(`/api/boards/${encodeURIComponent(boardId)}`, server.url), { headers: server.authHeaders });
  if (!response.ok) throw new Error(`Reading the board failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as BoardReport;
}

/**
 * Creates the board, prints the status line of each of its runs whenever it changes, and returns the board once the
 * board run after the source ingests and the start-up questions run has ended, with the kind of every targeted run seen, by id.
 */
async function followRuns(): Promise<{ board: BoardReport; targetedRunKinds: Map<string, TargetedRunKind> }> {
  const created = await fetch(new URL("/api/boards", server.url), {
    method: "POST",
    headers: server.authHeaders,
    body: JSON.stringify({ name: BOARD_NAME, sourcePaths: [paperPath, tablePath], interestLine: "" }),
  });
  if (created.status !== 201) throw new Error(`Creating the board failed: ${created.status} ${await created.text()}`);
  let board = (await created.json()) as BoardReport;
  const targetedRunKinds = new Map<string, TargetedRunKind>();
  const lastProgress = new Map<string, string>();
  let hasBoardRunStarted = false;
  let idleSince: number | undefined;
  for (;;) {
    for (const run of board.targetedRuns) targetedRunKinds.set(run.id, run.kind);
    const progress: [string, string][] = [
      ...(board.run === null ? [] : [["board run", board.run.progress] as [string, string]]),
      ...board.targetedRuns.map((run): [string, string] => [`${run.kind} ${run.sourceName ?? ""}`.trim(), run.progress]),
    ];
    for (const [runName, message] of progress) {
      if (lastProgress.get(runName) === message) continue;
      lastProgress.set(runName, message);
      console.log(`[${((Date.now() - startedAt) / 1000).toFixed(0).padStart(4)} s] ${runName}: ${message} (${board.cards.length} cards shown)`);
    }
    hasBoardRunStarted ||= board.run !== null;
    const isIdle = board.run === null && board.targetedRuns.length === 0;
    // The board run starts a moment after the last source ingest ends, so an idle board before it is not the end.
    if (isIdle && hasBoardRunStarted) return { board, targetedRunKinds };
    idleSince = isIdle ? (idleSince ?? Date.now()) : undefined;
    if (idleSince !== undefined && Date.now() - idleSince > BOARD_RUN_START_WAIT_MS) return { board, targetedRunKinds };
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    board = await readBoard(board.id);
  }
}

function parseJsonLine(line: string): any {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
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

/**
 * Lists the files and folders changed since the marker inside the folders where a package or Python installed
 * outside the board folder and the package cache folder would land: the user's uv cache, uv's own Pythons and
 * tools, the folder uv puts commands into, the user's uv and pip settings, the site-packages folders of every
 * python3 on the PATH, and the user's conda files.
 */
async function findChangedUserFiles(marker: string): Promise<string[]> {
  const pythonsOnPath = listUvFolders().map((folder) => path.join(folder, "python3"));
  const sitePackages = await Promise.all(pythonsOnPath.map(async (python) => {
    const printed = await promisify(execFile)(python, ["-I", "-c", "import site, json; print(json.dumps(site.getsitepackages()))"]).catch(() => undefined);
    return printed === undefined ? [] : (JSON.parse(printed.stdout) as string[]);
  }));
  const home = homedir();
  const xdgFolders = [
    process.env.XDG_CACHE_HOME ? path.join(process.env.XDG_CACHE_HOME, "uv") : undefined,
    process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, "uv") : undefined,
    process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, "uv") : undefined,
    process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, "pip") : undefined,
  ].filter((folder): folder is string => folder !== undefined && path.isAbsolute(folder));
  const folders = [
    ...[".cache/uv", "Library/Caches/uv", ".local/share/uv", ".local/bin", ".config/uv", ".config/pip", "Library/Application Support/pip", ".conda", ".condarc"].map(
      (name) => path.join(home, name),
    ),
    ...xdgFolders,
    ...new Set(sitePackages.flat()),
  ];
  const existing = (await Promise.all(folders.map(async (folder) => ((await lstat(folder).catch(() => undefined)) === undefined ? [] : [folder])))).flat();
  const { stdout } = await promisify(execFile)("find", [...existing, "-newer", marker], { maxBuffer: 64 * 1024 * 1024 }).catch((error) => ({ stdout: String(error.stdout ?? "") }));
  return stdout.split("\n").filter((line) => line !== "");
}

/** Lists the files of the board's Python environment, outside its bin folder, that are links or hard links, and so shared with the package cache. */
async function findLinkedEnvironmentFiles(boardFolder: string): Promise<string[]> {
  const libFolder = path.join(boardFolder, PYTHON_ENVIRONMENT, "lib");
  const entries = await readdir(libFolder, { recursive: true, withFileTypes: true }).catch(() => []);
  const linked: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink() || (entry.isFile() && (await lstat(entryPath)).nlink > 1)) linked.push(path.relative(boardFolder, entryPath));
  }
  return linked;
}

/**
 * Returns the folders inside the board folder that hold a Python environment, the packages of the board's
 * Python environment by name, and its Python version.
 */
async function readBoardPython(boardFolder: string): Promise<{ environments: string[]; packages: Map<string, string>; pythonVersion: string | undefined }> {
  const entries = await readdir(boardFolder, { recursive: true, withFileTypes: true });
  const environments = entries.filter((entry) => entry.name === "pyvenv.cfg" && entry.isFile()).map((entry) => path.relative(boardFolder, entry.parentPath));
  const listed = await promisify(execFile)(path.join(boardFolder, UV_COMMAND), ["pip", "list", "--format", "json"], { cwd: boardFolder }).catch(() => undefined);
  const packages = new Map<string, string>(listed === undefined ? [] : (JSON.parse(listed.stdout) as { name: string; version: string }[]).map(({ name, version }) => [name.toLowerCase(), version]));
  // uv 0.13+ writes major.minor only (`version_info = 3.12`) in pyvenv.cfg; ask the environment's Python for its exact patch version first.
  const queriedPython = await promisify(execFile)(
    path.join(boardFolder, PYTHON_COMMAND),
    ["-c", "import platform; print(platform.python_version())"],
    { cwd: boardFolder },
  ).catch(() => undefined);
  const queriedVersion = queriedPython?.stdout.trim();
  const pyvenv = await readFile(path.join(boardFolder, PYTHON_ENVIRONMENT, "pyvenv.cfg"), "utf8").catch(() => "");
  const pythonVersion = queriedVersion || /^version_info\s*=\s*(\S+)/m.exec(pyvenv)?.[1];
  return { environments, packages, pythonVersion };
}

/** The command lines of the runs that call the board's uv command, from their run logs. */
function findUvCommands(runLog: string): string[] {
  return [...new Set(runLog.match(new RegExp(`${UV_COMMAND.replace("/", "\\/")} [a-z-]+( [a-z]+)?[^"\\\\]*`, "g")) ?? [])];
}

console.log(`Run folder: ${runFolder}\n${agentProgramName}, model ${model}, effort ${effort ?? "none"}`);
const startedAt = Date.now();
let board: BoardReport | undefined;
let targetedRunKinds = new Map<string, TargetedRunKind>();
try {
  ({ board, targetedRunKinds } = await followRuns());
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
const runLogTexts = new Map(await Promise.all(runLogs.map(async (name) => [name, await readFile(path.join(boardFolder, RUN_LOGS_FOLDER, name), "utf8")] as const)));
// A targeted run's log ends with "-targeted-<run id>.jsonl"; the board run's has no such ending.
const targetedRunLogIds = new Set(runLogs.map((name) => /-targeted-(.+)\.jsonl$/.exec(name)?.[1]).filter((id) => id !== undefined));
const boardRunLogs = runLogs.filter((name) => !/-targeted-.+\.jsonl$/.test(name));
const runLog = [...runLogTexts.values()].join("\n");
const countTargetedRuns = (kind: TargetedRunKind) => [...targetedRunKinds.values()].filter((seen) => seen === kind).length;
// Question cards beyond the open ones the board shows wait, written but not shown, until one is answered. A question
// card that a run withdrew is in the list of removed cards, as an answered one is.
const removedCardList: unknown = await readJson(path.join(boardFolder, REMOVED_CARDS_FILE));
const removedCardIds = Array.isArray(removedCardList) ? removedCardList.filter((id): id is string => typeof id === "string") : [];
const writtenCardIds = (await readdir(path.join(boardFolder, CARDS_FOLDER))).filter((name) => name.endsWith(".html")).map((name) => name.slice(0, -".html".length));
const shownCards = await Promise.all(
  board.cards.map(async (card) => ({ ...card, record: await readJson(path.join(boardFolder, CARDS_FOLDER, card.id + ".json")) })),
);
const waitingQuestionCardIds: string[] = [];
for (const id of writtenCardIds) {
  if (board.cards.some((card) => card.id === id) || removedCardIds.includes(id)) continue;
  if ((await readJson(path.join(boardFolder, CARDS_FOLDER, id + ".json")))?.kind === "question") waitingQuestionCardIds.push(id);
}
for (const { id, width, record } of shownCards) {
  const cardBytes = (await stat(path.join(boardFolder, CARDS_FOLDER, id + ".html"))).size;
  const origins: Record<string, string> = {
    extracted: `${record.source} page ${record.page}, ${record.figure}, caption ${JSON.stringify(record.caption)}`,
    computed: `computed from ${record.inputFiles?.join(", ")} with ${JSON.stringify(record.packageVersions)}` +
      (record.originalFigure === undefined ? "" : `, recreating ${record.originalFigure.figure} of ${record.originalFigure.source} page ${record.originalFigure.page}`),
    insight: `rests on ${record.restsOn?.join(", ")}`,
    direction: `rests on ${record.restsOn?.join(", ")}`,
    question: `asks ${JSON.stringify(record.question)}, rests on ${record.restsOn?.join(", ")}`,
  };
  console.log(`${id}: ${record.kind}, width ${width}, ${cardBytes} bytes, ${origins[record.kind]}; ${record.agentProgram}, ${record.model}, ${record.date}`);
}
for (const failedAnalysis of runLog.split("\n").map(parseJsonLine).filter((line) => line?.failedAnalysis !== undefined)) {
  console.log(`failed analysis: ${failedAnalysis.failedAnalysis}: ${failedAnalysis.error}`);
}
const computedCards = shownCards.filter((card) => card.record.kind === "computed");
const boardPython = await readBoardPython(boardFolder);
const wrongPackageVersions = computedCards.flatMap(({ id, record }) =>
  Object.entries(record.packageVersions as Record<string, string>)
    .map(([name, version]) => {
      const isPython = name.toLowerCase() === "python";
      const installed = isPython ? boardPython.pythonVersion : boardPython.packages.get(name.toLowerCase());
      // A card may name Python by its minor version, such as "3.12".
      const matches = installed !== undefined && (installed === version || (isPython && installed.startsWith(version + ".")));
      return matches ? undefined : `${id} names ${name} ${version}, the board's Python environment has ${installed ?? "none"}`;
    })
    .filter((problem) => problem !== undefined),
);
const boardFolders = await readdir(boardsFolder);
const changedUserFiles = await findChangedUserFiles(startMarker);
const linkedEnvironmentFiles = await findLinkedEnvironmentFiles(boardFolder);
const measureSize = async (folder: string) => (await promisify(execFile)("du", ["-sh", folder]).catch(() => ({ stdout: "none" }))).stdout.split("\t")[0];
console.log(`uv commands of the runs: ${findUvCommands(runLog).join("; ") || "none"}`);
console.log(
  `Python environments in the board folder: ${boardPython.environments.join(", ") || "none"}; ${boardPython.packages.size} packages; ` +
    `size of ${PYTHON_FOLDER}/: ${await measureSize(path.join(boardFolder, PYTHON_FOLDER))}, of the package cache: ${await measureSize(packageCacheFolder)} (clones of the cache count in both)`,
);
const cardOrder: unknown = await readJson(path.join(boardFolder, CARD_ORDER_FILE));
const interestProfile = (await readFile(path.join(boardFolder, INTEREST_PROFILE_FILE), "utf8").catch(() => "")).trim();
const shownCardIds = shownCards.map((card) => card.id);
// The app writes the question cards of the start-up questions, always at the same width.
const agentWidthCards = shownCards.filter((card) => !card.id.startsWith(START_UP_QUESTION_CARD_ID_PREFIX));

const failures = [
  boardRunLogs.length !== 1 && `${boardRunLogs.length} board run logs`,
  countTargetedRuns("source-ingest") !== 2 && `${countTargetedRuns("source-ingest")} source ingests, not one per source`,
  countTargetedRuns("start-up-questions") !== 1 && `${countTargetedRuns("start-up-questions")} start-up questions runs`,
  ...[...targetedRunKinds].filter(([id]) => !targetedRunLogIds.has(id)).map(([id, kind]) => `the ${kind} run ${id} has no run log`),
  ...[...runLogTexts].filter(([, text]) => text.trim() === "").map(([name]) => `the run log ${name} is empty`),
  // A run that failed, or ended without saying how it ended, leaves its reason in the end-of-run message.
  board.endOfRunMessage !== null && `the end-of-run message is: ${board.endOfRunMessage}`,
  writtenCardIds.length === 0 && "no card was written",
  JSON.stringify(boardFolders) !== JSON.stringify([board.id]) && `the boards folder holds [${boardFolders.join(", ")}], not only the board folder`,
  computedCards.length === 0 && "no computed card passes the card checker",
  computedCards.length > 0 && JSON.stringify(boardPython.environments) !== JSON.stringify([PYTHON_ENVIRONMENT]) &&
    `the board folder holds the Python environments [${boardPython.environments.join(", ")}], not only ${PYTHON_ENVIRONMENT}`,
  ...wrongPackageVersions,
  ...changedUserFiles.map((filePath) => `a file of the user's Pythons, uv, pip or conda changed: ${filePath}`),
  linkedEnvironmentFiles.length > 0 && `files of the board's Python environment are links: ${linkedEnvironmentFiles.slice(0, 5).join(", ")}`,
  ...writtenCardIds
    .filter((id) => !shownCardIds.includes(id) && !waitingQuestionCardIds.includes(id) && !removedCardIds.includes(id))
    .map((id) => `the card ${id} does not pass the card checker`),
  ...shownCards.filter((card) => card.record.agentProgram !== agentProgram.name).map((card) => `the card record of ${card.id} does not name ${agentProgram.name}`),
  agentWidthCards.length >= 3 && new Set(agentWidthCards.map((card) => card.width)).size === 1 && `every card has the same width (${agentWidthCards[0]!.width})`,
  interestProfile === "" && "the interest profile is empty",
  !(
    Array.isArray(cardOrder) &&
    JSON.stringify(cardOrder.filter((id) => !waitingQuestionCardIds.includes(id) && !removedCardIds.includes(id)).sort()) === JSON.stringify([...shownCardIds].sort())
  ) &&
    "the card order does not list exactly the cards shown",
].filter((failure) => failure !== false);
const countKind = (kind: string) => shownCards.filter((card) => card.record.kind === kind).length;
console.log(`${minutes.toFixed(1)} minutes; ${countKind("extracted")} extracted cards, ${countKind("computed")} computed cards, ${countKind("insight")} insight cards`);
console.log(failures.length === 0 ? "REAL-RUN TEST PASSED" : `REAL-RUN TEST FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);
