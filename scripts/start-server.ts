// Starts the built-in server alone, without the window, and prints its address, so that a board can be
// looked at in a browser. Build the window first with `npm run build`. Ctrl-C or SIGTERM stops the runs and the server.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createAppAgentPrograms } from "../src/agent-programs/app-agent-program.ts";
import { startServer } from "../src/server/server.ts";

const CARD_CHECK_INTERVAL_MS = 500;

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
const server = await startServer({
  boardsFolder: path.resolve(values["boards-folder"]),
  // Its own settings file, so that the app's settings are not touched.
  settingsFile: path.join(await mkdtemp(path.join(tmpdir(), "deep-dive-server-")), "settings.json"),
  rendererFolder: path.resolve("dist", "renderer"),
  agentPrograms: createAppAgentPrograms(values["fake-agent-program"], {}),
  cardCheckIntervalMs: CARD_CHECK_INTERVAL_MS,
  // Without the window, the button of an enlarged extracted card only says what it would open.
  openSourcePage: async (filePath, page) => console.log(`Open ${filePath} at page ${page}`),
});
console.log(server.url);
// The runs' agent programs are in process groups of their own and would outlive this script.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void server.close().finally(() => process.exit(0)));
}
