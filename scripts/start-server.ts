// Starts the built-in server alone, without the window, and prints its address, so that a board can be
// looked at in a browser. Build the window first with `npm run build`. Ctrl-C or SIGTERM stops the runs and the server.

import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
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
  },
});
if (values["boards-folder"] === undefined) {
  console.error("usage: node scripts/start-server.ts --boards-folder <folder> [--fake-agent-program]");
  process.exit(2);
}
// Its own data folder, so that the app's settings, package cache and copy of uv are not touched.
await mkdir(STANDALONE_DATA_ROOT, { recursive: true });
const dataFolder = await mkdtemp(path.join(STANDALONE_DATA_ROOT, "server-"));
const removeDataFolder = () =>
  rm(dataFolder, { recursive: true, force: true }).finally(() => rmdir(STANDALONE_DATA_ROOT).catch(() => {}));
let server;
try {
  server = await startServer({
    boardsFolder: path.resolve(values["boards-folder"]),
    settingsFile: path.join(dataFolder, "settings.json"),
    rendererFolder: path.resolve("dist", "renderer"),
    agentPrograms: createAppAgentPrograms(values["fake-agent-program"], {}),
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
console.log(server.launchUrl);
// The runs' agent programs are in process groups of their own and would outlive this script.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void server.close().finally(removeDataFolder).finally(() => process.exit(0)));
}
