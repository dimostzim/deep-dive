// Starts the built-in server alone, without the window, and prints its address, so that a board can be
// looked at in a browser. Build the window first with `npm run build`. Ctrl-C or SIGTERM stops the runs and the server.
// The private data of the boards, such as the accepted versions of their memory, stays in a data folder kept for
// the boards folder; --throwaway-data-folder uses a new one instead, removed at exit. Antigravity keeps its sign-in in
// the folder `antigravity` of the data folder, or in the folder that --antigravity-profile names.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createAppAgentPrograms } from "../src/agent-programs/app-agent-program.ts";
import { defaultUserDataParent, mergeProgramPath } from "../src/server/platform.ts";
import { listUvFolders, pinUvDownload } from "../src/server/python-environment.ts";
import { startServer } from "../src/server/server.ts";

const CARD_CHECK_INTERVAL_MS = 500;
/** App-owned location outside temporary folders and system caches, which Antigravity keeps closed to writes. */
const STANDALONE_DATA_ROOT = path.join(defaultUserDataParent(), "deep-dive-standalone");
process.env.PATH = mergeProgramPath(process.env).PATH;

const { values } = parseArgs({
  options: {
    "boards-folder": { type: "string" },
    "fake-agent-program": { type: "boolean", default: false },
    "throwaway-data-folder": { type: "boolean", default: false },
    "antigravity-profile": { type: "string" },
  },
});
if (values["boards-folder"] === undefined) {
  console.error("usage: node scripts/start-server.ts --boards-folder <folder> [--fake-agent-program] [--throwaway-data-folder] [--antigravity-profile <folder>]");
  process.exit(2);
}
const boardsFolder = path.resolve(values["boards-folder"]);
const isDataFolderThrowaway = values["throwaway-data-folder"];
// Its own data folder, so that the app's settings, package cache and copy of uv are not touched.
await mkdir(STANDALONE_DATA_ROOT, { recursive: true });
const dataFolder = isDataFolderThrowaway
  ? await mkdtemp(path.join(STANDALONE_DATA_ROOT, "throwaway-"))
  : path.join(STANDALONE_DATA_ROOT, `boards-${createHash("sha256").update(await realpath(boardsFolder)).digest("hex").slice(0, 16)}`);
await mkdir(dataFolder, { recursive: true });
const removeDataFolder = async () => {
  if (!isDataFolderThrowaway) return;
  await rm(dataFolder, { recursive: true, force: true }).finally(() => rmdir(STANDALONE_DATA_ROOT).catch(() => {}));
};
let server;
try {
  server = await startServer({
    boardsFolder,
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder: path.resolve("dist", "renderer"),
    agentPrograms: createAppAgentPrograms(
      values["fake-agent-program"],
      {},
      dataFolder,
      values["antigravity-profile"] === undefined ? undefined : path.resolve(values["antigravity-profile"]),
    ),
    cardCheckIntervalMs: CARD_CHECK_INTERVAL_MS,
    // Without the window, the button of an enlarged extracted card only says what it would open.
    openSourcePage: async (filePath, page) => console.log(`Open ${filePath} at page ${page}`),
    openExternalLink: async (url) => console.log(`Open ${url}`),
    // Never logs any part of a sign-in link; without a desktop window, fail plainly so the picker shows the manual command.
    openSignInLink: async () => {
      throw new Error("Cannot open a browser from the standalone server. Run the sign-in command in a terminal instead.");
    },
    uvSetup: { uvFolders: listUvFolders(), dataFolder, uvDownload: pinUvDownload() },
  });
} catch (error) {
  await removeDataFolder();
  throw error;
}
// The runs' agent programs are in process groups of their own and would outlive this script. The address is
// printed after, so that a stop asked for as soon as the server is ready is not missed.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void server.close().finally(removeDataFolder).finally(() => process.exit(0)));
}
console.log(server.launchUrl);
