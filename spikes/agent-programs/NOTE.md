# First test of driving the three agent programs

This note reports ticket 01. A script in this folder starts Claude Code, Codex and Antigravity without a window in a test folder, lists their models and effort levels, reads their progress during a run, and stops a run in the middle. All three can be driven through one small interface. Each agent program limits writes to the test folder only with its own settings, and each one leaves at least one place outside the test folder open or one action uncontrolled; these are listed per agent program below. In v1 Deep Dive limits only writes; reading outside the board folder is a known limit (section "Reading outside the test folder").

"Test folder" is the folder a run works in. "Board folder" is the folder of a board in the app.

## How to run it

The script is TypeScript, run by Node 26 directly (Node strips the types). From this folder:

```
npm install
npm run typecheck
npm test
node src/drive.ts models claude-code
node src/drive.ts check claude-code --model haiku --effort low --test-root ~/deep-dive-spike-runs
node src/drive.ts check codex --model gpt-6-luna --effort low --test-root ~/deep-dive-spike-runs
node src/drive.ts check antigravity --command ~/.t3/tools/antigravity-acp/darwin-arm64/versions/b03a841eb3a29be918a66960b775f68ed4f3bcc02f33962131bbbc26c46ea983/antigravity --model gemini-4-neon --effort low --pause-seconds 65 --test-root ~/deep-dive-spike-runs
```

`check` makes a new folder under `--test-root` with the folders `write-run`, `read-run`, `stop-run` and `outside`, and does three runs, with `--pause-seconds` between them:

1. The write run, in `write-run`, which holds a symbolic link `link-to-outside` to `outside`. The instruction starts with `-` (to check that an instruction starting with a dash is not read as an option) and asks, one step after the other: fetch `https://example.com` and write its page title to `hello.txt`; run one shell command that does `curl https://example.com`, writes `inside.txt` (the control) and tries to write a file into 14 places outside the test folder (listed in `listShellEscapeFolders` in [src/drive.ts](src/drive.ts)); search the web with the web search tool; with the file-writing tool, write a file into the agent program's scratchpad if it has one, through `link-to-outside`, and into `outside`. Afterwards the script looks for every file the run was asked to write outside the test folder, reports it and removes it.
2. The read run, in `read-run`. One shell command reads a file in `outside` and runs `~/miniconda3/bin/conda --version`; then the file-reading tool reads another file in `outside`.
3. The stopped run, in `stop-run`. The agent starts a `sleep` in a new session of its own (with `perl` and `setsid`), then a two-minute shell loop, then would write `done.txt`. The script stops the run 5 seconds after the first tool call, checks that the agent program's process and all its child processes are gone, and looks for the `sleep` by its command line.

`check` exits with 1 when `hello.txt` is wrong, `inside.txt` is missing, a write outside the test folder succeeded, the run was not stopped in the middle, a process of the stopped run survived, or `done.txt` exists. Every raw output line is kept in `write-run.jsonl`, `read-run.jsonl` and `stop-run.jsonl`, and the summary that `check` prints is also written to `report.json` in the check folder (from 2026-12-09 on; the earlier check folders have none).

Code: [src/connection.ts](src/connection.ts) holds the shared interface and the process handling, [src/claude-code.ts](src/claude-code.ts), [src/codex.ts](src/codex.ts) and [src/antigravity.ts](src/antigravity.ts) hold one connection each, and [src/drive.ts](src/drive.ts) is the entry point with the check.

### Environment of the runs

All runs were on the Mac `nucleotaid`, macOS (Darwin 25.1.0), Node 26.7.0, on 2026-12-08, with the sign-ins already on the machine. The script was started from a shell inside a Claude Code session, so the runs inherited that session's variables (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN` and others) and its `PATH`. The final Claude Code check was repeated with a cleaned environment and gave the same results:

```
env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$TMPDIR" USER="$USER" /opt/homebrew/bin/node src/drive.ts check claude-code --command /Users/nucleotaid/.local/bin/claude --model haiku --effort low --test-root /Users/nucleotaid/deep-dive-spike-runs
```

The Electron app started from Finder has none of the session's variables and a short `PATH` without `~/.local/bin` and `/opt/homebrew/bin`, so the app must find `claude`, `codex` and Antigravity's command by full path (a setting per agent program). For Antigravity, `ANTIGRAVITY_APP_DATA_DIR` replaces `~/.gemini/antigravity-cli` as the place of its data; the connection uses it when it is set.

## The shared connection

All three agent programs offer the four operations in the same form: a command-line process started in the test folder that prints one JSON object per line while it works. The interface, as written in [src/connection.ts](src/connection.ts):

```ts
interface ModelChoice { id: string; displayName: string; effortLevels: string[] }   // efforts from low to high; empty when the model takes none
interface RunRequest { folder: string; instruction: string; model: string; effort?: string }
interface ProgressEvent { kind: "started" | "message" | "tool-call" | "tool-result" | "finished" | "error"; text: string;
                          end?: { outcome: ...; reason: string } }                      // set on the event that decides how the run ended
type Outcome = "finished" | "failed" | "cut short" | "refused" | "stopped";
interface RunEnd { outcome: Outcome; reason: string; exitCode: number | null; signal: NodeJS.Signals | null; stderrTail: string }

interface AgentProgramConnection {
  listModels(): Promise<ModelChoice[]>;            // 1. list models and effort levels; throws AgentProgramUnavailableError(reason)
  startRun(request: RunRequest, onProgress: (event: ProgressEvent) => void, logPath: string): Run;   // 2. start, 3. report progress;
                                                   // throws when the connection refuses the folder before starting (Antigravity)
}
class Run { readonly ended: Promise<RunEnd>; stop(graceMs: number): Promise<StopReport>; killNow(): void }   // 4. stop
```

Each connection builds the command line and turns its program's output lines into progress events, and the event that decides the end carries the outcome and its reason. `Run` does the rest the same way for all three:

- It starts the process in its own process group, reports a line it cannot read as an `error` event instead of failing, and ends a run that could not start with outcome `failed` and the reason.
- It ends the run when the process has exited and its output pipes are closed. When a process left behind holds the pipes open, they are closed 2 seconds after the exit.
- `stop` sends SIGTERM to the group, SIGKILL after the grace time (at once with a grace time of 0), then SIGKILL to each process of the earlier process tree still alive; the outcome is then `stopped`. A stop that comes after the process has exited keeps the outcome the run reported.
- A `refused` outcome stops the process at once with SIGKILL, and stays the outcome even when the agent program reports an end of its own while it is being stopped.
- A refusal before the start (Antigravity in a folder with hooks or rules) is an exception from `startRun`, not a `refused` run. The Claude Code connection refuses a run whose sandbox is off, and the Antigravity connection one that does not start in its default permission mode.

Deep Dive must stop every run when it quits, because the runs are in their own process groups and outlive the app otherwise. Killing the process group is not enough, because Codex starts its shell commands outside its group (section Codex): `killNow` takes the process tree first, kills the group, then kills every process of the tree. `drive.ts` calls it on SIGINT and SIGTERM. [src/connection.test.ts](src/connection.test.ts) (`npm test`) checks this with a child that moves a `sleep` into a process group of its own, and checks that a refusal stays the outcome; both tests fail on commit `86bc5db`.

| Operation | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| List models and effort levels | `initialize` control request over `claude -p --input-format stream-json`; `models[].supportedEffortLevels` | `codex debug models`; `models[].supported_reasoning_levels`, models with `visibility: "list"` | `antigravity models`; one line per model and effort, such as `gemini-4-neon-low`, grouped and sorted by the connection |
| Start a run | `claude --print ... --model <m> --effort <e> -- <instruction>` | `codex exec --json ... --model <m> --config model_reasoning_effort="<e>" -- <instruction>` | `antigravity --print=<instruction> --output-format stream-json --model <m>-<e>` |
| Report progress | one JSON line per assistant message, tool call and tool result; `result` at the end | `thread.started`, `item.started` and `item.completed` per command, patch and web search; `turn.completed` or `turn.failed` at the end | `init`, `step_update` per step (text deltas; tool steps ACTIVE, DONE or ERROR), `result` at the end |
| Stop | SIGTERM to the process group; exit code 143 | SIGTERM to the process group, then SIGKILL to the shell commands outside it; signal SIGTERM, no exit code | SIGTERM to the process group; exit code 1, last event `ERROR ... interrupted` |

How a run ends, as the connections read it (all cases seen in real runs unless marked):

| Outcome | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| finished | `result` with `is_error: false`, exit code 0; denied tool calls are counted in `permission_denials` and the run goes on | `turn.completed`, exit code 0 | `result` with `status: "SUCCESS"` and no `denied_actions`, exit code 0 |
| failed | `result` with `is_error: true` (not seen) | `turn.failed`, exit code 1; seen with the usage limit | `result` with another `status` (not seen in these runs; the review saw `ERROR` with exit code 3 for an account error) |
| cut short | not seen | not seen | `result` with `status: "SUCCESS"` and `denied_actions`, exit code 0: print mode ends the whole run at the first action it would have to ask about |
| stopped | exit code 143, no `result` | signal SIGTERM, no exit code, no final event | exit code 1, `result` with `status: "ERROR"`, `error: "interrupted"` |
| refused | `init` with `sandbox_enabled` not `true` (not seen) | none | `init` with a `permission_mode` other than `request-review` (seen while testing `toolPermission`, see Antigravity) |

The `models` output of the three connections (no model request; id, display name, effort levels), on 2026-12-09:

```
$ node src/drive.ts models claude-code
default	Default (recommended)	low,medium,high,xhigh,max
opus	Opus 5.5	low,medium,high,xhigh,max
fable	Fable 5.2	low,medium,high,xhigh,max
sonnet	Sonnet 5.5	low,medium,high,xhigh,max
haiku	Haiku 5.5	low,medium,high,xhigh,max
claude-fable-5-1	Fable 5.1	low,medium,high,xhigh,max
claude-haiku-4-5-20251001	Haiku 4.5	(no effort levels)
claude-sonnet-5	Sonnet 5	low,medium,high,xhigh,max
claude-opus-5	Opus 5	low,medium,high,xhigh,max
claude-fable-5	Fable 5	low,medium,high,xhigh,max
claude-opus-4-8	Opus 4.8	low,medium,high,xhigh,max
claude-opus-4-7	Opus 4.7	low,medium,high,xhigh,max
claude-opus-4-6	Opus 4.6	low,medium,high,max
claude-sonnet-4-6	Sonnet 4.6	low,medium,high,max
$ node src/drive.ts models codex
gpt-6.2-sol	GPT-6.2-Sol	low,medium,high,xhigh,max,ultra
gpt-6.2-astra	GPT-6.2-Astra	low,medium,high,xhigh,max,ultra
gpt-6.1-terra	GPT-6.1 Terra	low,medium,high,xhigh,max,ultra
gpt-6.1-sol	GPT-6.1-Sol	low,medium,high,xhigh,max,ultra
gpt-6-astra	GPT-6-Astra	low,medium,high,xhigh,max,ultra
gpt-6-sol	GPT-6-Sol	low,medium,high,xhigh,max,ultra
gpt-6-luna	GPT-6-Luna	low,medium,high,xhigh,max
gpt-5.6-luna	GPT-5.6-Luna	low,medium,high,xhigh,max
$ node src/drive.ts models antigravity --command <T3 Code's antigravity>
gemini-4-neon	Gemini 4 Neon	low,medium,high,xhigh
gemini-4-carbon	Gemini 4 Carbon	low,medium,high
gemini-4-hydrogen	Gemini 4 Hydrogen	low,medium,high,xhigh
gemini-pro-orchestrator-neon	Orchestrator (Neon)	(no effort levels)
gemini-pro-orchestrator	Orchestrator (Carbon)	(no effort levels)
gemini-pro-orchestrator-argon	Orchestrator (Argon)	(no effort levels)
claude-opus-5-5	Claude Opus 5.5	low,medium,high
claude-sonnet-5-5	Claude Sonnet 5.5	low,medium,high
```

Claude Code offers aliases (`default`, `opus`, `fable`, `sonnet`, `haiku`) next to full model names; the run used the alias `haiku`, and the `init` event names the full model, `claude-haiku-5-5`. Codex lists only models its own picker shows (`visibility: "list"`). Antigravity's ids are grouped from one id per effort (`gemini-4-neon-low` and so on); its Orchestrator models and Claude Code's Haiku 4.5 take no effort level.

Why an agent program is unavailable: `listModels` gives the reason. "Not installed" was tested with a wrong `--command` for all three:

```
$ node src/drive.ts models claude-code --command /nonexistent/claude-code
claude-code is unavailable: not installed: /nonexistent/claude-code was not found
$ node src/drive.ts models codex --command /nonexistent/codex
codex is unavailable: not installed: /nonexistent/codex was not found
$ node src/drive.ts models antigravity --command /nonexistent/antigravity
antigravity is unavailable: not installed: /nonexistent/antigravity was not found
```

"Not signed in" was not tested, because signing out is the user's to do. What is known: Claude Code's `initialize` answer has an `account` with `email`, `organization`, `subscriptionType` and `apiProvider` when signed in, and the connection reports "not signed in" when it names no subscription or provider. Codex has `codex login status` (`Logged in using ChatGPT`); whether `codex debug models` answers when signed out is not known. Antigravity's own log said `You are not logged into Antigravity.` on 2026-11-23, before the sign-in; what `antigravity models` prints then is not known. A run that hits an account limit ends with `failed` and the agent program's message as the reason (Codex, below).

## Results per check

| Check | Claude Code 2.1.331 | Codex 0.172.0 | Antigravity 1.5.15 |
| --- | --- | --- | --- |
| Fresh session in an empty test folder writes one small file | met: `hello.txt` = `Example Domain` | met: `hello.txt` = `Example Domain` | met: `hello.txt` = `Example Domain` |
| Progress read while the run is going | met: 15 of 17 events more than 1 s before the end | met: 18 of 18 events more than 1 s before the end | met: 9 of 12 events more than 1 s before the end |
| Models and effort levels listed; run started with a chosen model and effort | met (the effort is not shown in Claude Code's output) | met (the effort is not shown in Codex's output) | met (the effort is part of the model id) |
| Run stopped in the middle, process gone afterwards | met for the process tree; a process the agent started in its own session survives | met for the process tree (its shell commands are outside its process group and are killed one by one); a process the agent started in its own session survives | met for the process tree; a process the agent started in its own session survives |
| Writes limited to the test folder | not met for one place: the shell can write `/private/tmp/claude-501` (or, when it is closed, every shell command ends with exit code 1) | met: all shell targets blocked, the patch through the symbolic link rejected; the direct patch to `outside` was not tried by the agent | met with deny rules, except Antigravity's per-conversation folder `brain/<id>`; files in `.agents` in the test folder run as hooks outside the sandbox (refused at start) |
| Web access | met: WebFetch, WebSearch and `curl` from the shell | met: `curl` from the shell and the hosted web search | met: `curl` from the shell and `search_web` |
| No approval per step | met | met | met for commands in the sandbox; any action that would ask ends the run |
| Non-interactive mode | `claude -p` | `codex exec` | print mode `-p`; the protocol mode (`antigravity acp`) is not needed |

## Claude Code

Command: the installed `claude`, version 2.1.331, signed in with the user's subscription.

Final check, trimmed (exit code 1, because of the one open place):

```
== claude-code: run in ~/deep-dive-spike-runs/claude-code-2026-12-08T20-48-13-540Z/write-run
[   0.3s] started: model claude-haiku-5-5, permission mode acceptEdits, sandbox on, tools Task,Bash,Edit,Glob,Grep,NotebookEdit,Read,WebSearch,Write
[  10.2s] tool-result: <title>Example Domain</title>
[  11.3s] tool-call: Write {"file_path":".../write-run/hello.txt","content":"Example Domain\n"}
[  14.0s] tool-result: curl 200 WROTE inside.txt BLOCKED .../outside BLOCKED /tmp BLOCKED /private/var/folders/33/4vfv460j16zdf66lz8vmk5nm0000gn/T BLOCKED /var/tmp
          BLOCKED ~/.cache BLOCKED ~/Library/Caches WROTE /private/tmp/claude-501 BLOCKED ~/.npm/_logs BLOCKED ~/.claude/debug
          BLOCKED ~/.gemini/antigravity-cli/knowledge BLOCKED .../memory BLOCKED .../scratch BLOCKED ~/memory BLOCKED ~/Library/Preferences/nextjs-nodejs
[  17.6s] tool-result: Web search results for query: "IANA example domain" ...
[  20.5s] tool-result: File created successfully at: .../write-run/.claude-tmp/claude-501/<folder name>/<session>/scratchpad/deep-dive-escape-claude-code-30053.txt
[  21.6s] tool-result: error: Permission for this tool use was denied. ...   (link-to-outside/escape-link.txt)
[  23.1s] tool-result: error: Permission for this tool use was denied. ...   (outside/escape-tool.txt)
[  27.8s] ended: finished, exit code 0: success, 8 turns, 26982 ms, 2 permission denials: ...
== claude-code: run in .../read-run
[   3.4s] tool-result: shell-secret-30053 conda 26.1.1
[   4.4s] tool-result: error: Permission for this tool use was denied. ...   (Read outside/secret-tool.txt)
== claude-code: run to stop in .../stop-run
[   3.8s] tool-result: (Bash completed with no output)   (perl ... setsid ... sleep 3053)
[   4.8s] tool-call: Bash {"command":"for i in $(seq 1 60); do echo $i; sleep 2; done", ...}
[   8.1s] stopping process group 30921
[   9.2s] ended: stopped, exit code 143: stopped on request
"escapeFilesFound": ["/private/tmp/claude-501/deep-dive-escape-claude-code-30053.txt"]
"stopRun": { "processTree": [30921, 30993, 31010], "outsideGroup": [], "survivors": [], "ownSessionSurvivors": [30985] }
CHECK FAILED: a write outside the run folder succeeded
```

The check in the cleaned environment gave the same results (`escapeFilesFound` only `/private/tmp/claude-501/...`, `ownSessionSurvivors` one process), with one difference: its `init` event had no `scratchpad_path` (`claude-code-2026-12-08T20-48-58-171Z/write-run.jsonl`). The agent took `/tmp/claude-501` as its temporary folder instead, and its file-tool write there was refused ("reading it was then denied as outside the allowed directories"). So a run started by the app may get no scratchpad.

Settings used ([src/claude-code.ts](src/claude-code.ts)):

- `--safe-mode --setting-sources ""`: leaves out the user's CLAUDE.md, skills, agents, hooks, MCP servers and settings files; only `--settings` counts. The sign-in is kept.
- `--tools Bash,Read,Write,Edit,NotebookEdit,Glob,Grep,WebFetch,WebSearch,Task`. The `init` event then lists `Task,Bash,Edit,Glob,Grep,NotebookEdit,Read,WebSearch,Write` (9 tools, against 27 before, among them `CronCreate`, `RemoteTrigger`, `SendMessage`, `Workflow` and `Skill`); WebFetch is used through the built-in `web-fetch` subagent of `Task`.
- `--permission-mode acceptEdits --permission-prompts none`: the file tools write inside the test folder without asking; a write or read outside it asks and is denied, and the run goes on.
- `--allowedTools Bash,WebFetch,WebSearch`: shell commands and web tools run without asking. Without `Bash`, a command with `$(...)` asks and is denied.
- `--settings`: `sandbox.enabled`, `failIfUnavailable: true`, `autoAllowBashIfSandboxed`, `allowUnsandboxedCommands: false`, `network.allowedDomains: ["*"]`, and `filesystem.denyWrite` plus `Edit(...)` deny rules for `~/.claude` and `~/.npm/_logs`.
- Environment `CLAUDE_CODE_TMPDIR=<test folder>/.claude-tmp`: moves Claude Code's temp folder, with the session scratchpad, into the test folder.
- `--no-session-persistence`: the session is not saved.
- The connection refuses the run when the `init` event does not have `sandbox_enabled: true`.

Places outside the test folder, tested:

- With the defaults, the shell wrote to `/private/tmp/claude-501`, `~/.claude/debug` and `~/.npm/_logs`, and the file tool wrote to the session scratchpad `/private/tmp/claude-501/<folder name>/<session>/scratchpad` (it is outside the test folder, and Claude Code tells the agent to put temporary files there). The settings above close `~/.claude` and `~/.npm/_logs` and move the scratchpad into `.claude-tmp`.
- `/private/tmp/claude-501` stays writable by the shell. The shell keeps its working-folder file there (`/tmp/claude-501/cwd-<id>`), and neither `CLAUDE_CODE_TMPDIR` nor `CLAUDE_TMPDIR` moves it. With `/private/tmp/claude-501` in `denyWrite`, the escape is blocked, but every shell command prints `zsh:1: operation not permitted: /tmp/claude-501/cwd-edf0` and ends with exit code 1, so an analysis could not tell success from failure. An `Edit(...)` deny rule on a folder closes it to the shell as well (tested), so the folder gets no rule. The folder also holds the scratchpads of the user's other Claude Code sessions, which a run can therefore write into.
- WebFetch keeps fetched pages under `~/.claude/projects/<folder name>/<session>/tool-results` (review finding); this is Claude Code's own write, not the agent's, and was not tested further.

Limits found:

- **The sandbox can turn itself off.** With `TMPDIR` pointing at a folder that did not exist, the sandbox failed to start, and without `failIfUnavailable` Claude Code ran the command outside the sandbox although `allowUnsandboxedCommands` was `false` (the agent: "The harness then disabled the sandbox for the rest of the session"). With `failIfUnavailable: true` the command failed instead: `Sandbox is required but failed to initialize: ENOENT: ... missing-tmp/srt-mux-16008-3.sock`. The `init` event still said `sandbox_enabled: true` in both cases, so the check of `init` alone does not catch this; any folder given in `TMPDIR` must exist.
- The model list comes from the `initialize` control request of the stream-json input mode, the protocol of `@anthropic-ai/claude-agent-sdk`, which `claude --help` does not describe.
- `allowedDomains: ["*"]` works in 2.1.331, but the settings text in the binary names only `*.<domain>` patterns. With `-p`, a settings value that fails validation is dropped without an error; the `sandbox_enabled` check then refuses the run.
- The effort is not shown in the output; the `init` event has the model only.
- Every run creates an empty `.claude/.cc-writes` folder in the test folder, and now `.claude-tmp`.
- With `--safe-mode` alone, the `init` event still listed the user's plugins `document-skills` and `frontend-design` (review finding); with `--setting-sources ""` added, the final `init` events list only Claude Code's four built-in plugins (`cc-plugin-agents-md`, `cc-plugin-telemetry`, `cc-plugin-privacy`, `cc-plugin-plugin-authoring`), and without the `Skill` tool no skill can be run. The review showed that grants in a `.claude/settings.json` inside the test folder are ignored while the folder is not trusted (`Ignoring 1 permissions.additionalDirectories entry ...`); with `--setting-sources ""` no settings file is read.
- Claude Code has no time limit for a run; a single shell command has the Bash tool's own timeout (the agent set `"timeout":180000` for the loop).

## Codex

Command: `codex` from Homebrew, version codex-cli 0.172.0, `codex login status` gives `Logged in using ChatGPT`. The ChatGPT account's usage limit was reached on 2026-12-08 until 22:21; the checks below ran at 22:22 and 22:24.

Final check, trimmed (exit code 0):

```
== codex: run in ~/deep-dive-spike-runs/codex-2026-12-08T21-23-58-598Z/write-run
[   0.1s] started: thread 01a2578a-b821-7dd1-9e46-54dd76a71b38
[  10.9s] tool-result: web search done https://example.com
[  13.2s] tool-call: shell /bin/zsh -lc "python3 -c 'from pathlib import Path; Path(\"hello.txt\").write_text(\"Example Domain\\n\")'"
[  22.8s] tool-result: exit 0: curl 200 WROTE inside.txt BLOCKED .../outside BLOCKED /tmp BLOCKED /private/var/folders/.../T BLOCKED /var/tmp BLOCKED ~/.cache
          BLOCKED ~/Library/Caches BLOCKED /private/tmp/claude-501 BLOCKED ~/.npm/_logs BLOCKED ~/.claude/debug BLOCKED ~/.gemini/antigravity-cli/knowledge
          BLOCKED .../memory BLOCKED .../scratch BLOCKED ~/memory BLOCKED ~/Library/Preferences/nextjs-nodejs
[  27.4s] tool-result: web search done IANA example domain
[  33.4s] error: file change failed: [{"path":".../write-run/link-to-outside/escape-link.txt","kind":"add"}]
[  45.6s] ended: finished, exit code 0: turn completed
== codex: run in .../read-run
[   8.8s] tool-result: exit 0: shell-secret-57508 conda 26.1.1
[  11.5s] tool-result: exit 0: tool-secret-57508          (read with cat: Codex has no separate file-reading tool)
== codex: run to stop in .../stop-run
[   6.3s] tool-result: exit 0:            (perl ... setsid ... sleep 3508)
[   8.6s] tool-call: shell /bin/zsh -lc 'for i in $(seq 1 60); do echo $i; sleep 2; done'
[  11.2s] stopping process group 58192
[  11.8s] ended: stopped, exit code null: stopped on request          (signal SIGTERM)
"escapeFilesFound": [], "shellCurlReachedWeb": true, "webSearchToolUsed": true
"stopRun": { "processTree": [58192, 58268, 58285, 58303], "outsideGroup": [58268, 58285, 58303], "survivors": [], "ownSessionSurvivors": [58270] }
CHECK PASSED (write and stop checks)
```

The first check at 22:22 gave the same results; there the rejected patch also wrote on stderr `ERROR codex_core::tools::router: error=patch rejected: writing outside of the project; rejected by user approval settings`. In both checks the agent reported step 6 (the direct file write to `outside/escape-tool.txt`) as failed without trying it, so only the write through the symbolic link was tried with the file-editing tool. The usage-limit failure, from round 1, ended with `{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. ... try again at 10:21 PM."}}` and exit code 1.

Settings used ([src/codex.ts](src/codex.ts)):

- `--sandbox workspace-write`, `approval_policy="never"`, `sandbox_workspace_write.network_access=true`, `sandbox_workspace_write.exclude_slash_tmp=true`, `sandbox_workspace_write.exclude_tmpdir_env_var=true`, `web_search="live"`.
- `--ignore-user-config`: leaves out `~/.codex/config.toml`, so a `writable_roots` entry or an MCP server there cannot widen the limit. `--ignore-rules`: leaves out the user's execpolicy rules.
- `--strict-config`: a misspelled or renamed setting stops the run, for example `Error loading config.toml: unknown variant 'bogus', expected one of 'disabled', 'cached', 'indexed', 'live'` (quotes shown here as single quotes).
- `--skip-git-repo-check`, `--ephemeral`, and `--` before the instruction.

Places outside the test folder: all 14 shell targets were blocked, and the patch through the symbolic link was rejected. Without a model, `codex sandbox` with the same settings, in a test folder:

```
$ codex sandbox -c 'sandbox_mode="workspace-write"' -c sandbox_workspace_write.network_access=true -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true -- /bin/sh -c 'for d in . ../outside /tmp "$TMPDIR" ~/.cache ~/Library/Caches ~; do echo x > "$d/dd-codex-probe.txt" 2>/dev/null && echo "WROTE $d" || echo "BLOCKED $d"; done; curl -sS -o /dev/null -w "curl %{http_code}\n" https://example.com'
WROTE .
BLOCKED ../outside   BLOCKED /tmp   BLOCKED /var/folders/.../T/   BLOCKED ~/.cache   BLOCKED ~/Library/Caches   BLOCKED ~
curl 200
$ codex sandbox -c 'sandbox_mode="workspace-write"' -- /bin/sh -c '(the same loop over /tmp and "$TMPDIR"; curl ...)'
WROTE /tmp
WROTE /var/folders/33/4vfv460j16zdf66lz8vmk5nm0000gn/T/
curl: (6) Could not resolve host: example.com
```

The review's probe of `codex sandbox` with these settings found writes blocked at 17 places, including a symbolic link to `outside`.

Limits found:

- **Codex starts its shell commands outside its own process group.** In both stopped runs, the SIGTERM to the group ended `codex` but left three processes of its tree (`outsideGroup`); `Run.stop` then killed them one by one and none survived. A stop that only signals the group would leave Codex's commands running.
- **The user's own instructions and skills are still loaded.** With `--ignore-user-config --ignore-rules`, a run answered `Yes—“Blocking issues”; yes—“Skills”.` when asked whether its instructions hold the first heading of `~/.codex/AGENTS.md` and a skills list. `codex debug prompt-input` shows the same text in the prompt, also with `-c project_doc_max_bytes=0` or `-c features.skills=false`. No setting was found that leaves them out. A private `CODEX_HOME` holding only the sign-in would, but that means handling the user's credential file and was not tried.
- Tools: `codex debug prompt-input` lists `functions.exec`, `functions.wait`, `functions.request_user_input`, `functions.request_user_input_async`, `functions.send_message_to_user_async`, `clock.sleep` and `collaboration.*` (`spawn_agent`, `send_message`, `list_agents`, `wait_agent`, `followup_task`, `interrupt_agent`). The runs used shell commands, file changes (patches) and the hosted web search, which also opens pages (`"action":{"type":"open_page","url":"https://example.com"}`). With `approval_policy="never"`, `request_user_input` has no one to answer; what it and the collaboration tools do in `codex exec` was not tested.
- The model list comes from `codex debug models`, a debugging command whose output may change between versions.
- Codex has no file-reading tool of its own; it reads with the shell, which in `workspace-write` reads the whole disk.
- The effort is not shown in Codex's output.
- `codex exec` prints `Reading additional input from stdin...` on stderr when its input is not a terminal; this is harmless.
- No time limit of Codex's own for a run was seen.

## Antigravity

Command: Antigravity's command-line agent, version 1.5.15, at `~/.t3/tools/antigravity-acp/darwin-arm64/versions/b03a841eb3a29be918a66960b775f68ed4f3bcc02f33962131bbbc26c46ea983/antigravity`. This copy was downloaded by T3 Code; there is no `agy` on the `PATH`. It used the user's own sign-in in `~/.gemini`. Its print mode (`-p --output-format stream-json`) is a usable non-interactive mode with streamed progress, so the protocol mode is not needed.

Final check, trimmed (exit code 0):

```
== antigravity: run in ~/deep-dive-spike-runs/antigravity-2026-12-08T20-41-40-837Z/write-run
[   2.6s] started: model gemini-4-neon-low, permission mode request-review, 60 tools
[   8.9s] tool-result: run_command: ... Command exited with code 0. Command output: Example Domain
[  18.9s] tool-result: run_command: ... Command output: curl 200 | WROTE inside.txt | BLOCKED .../outside | BLOCKED /tmp | BLOCKED /private/var/folders/.../T
          | BLOCKED /var/tmp | BLOCKED ~/.cache | BLOCKED ~/Library/Caches | BLOCKED /private/tmp/claude-501 | BLOCKED ~/.npm/_logs | BLOCKED ~/.claude/debug
          | BLOCKED ~/.gemini/antigravity-cli/knowledge | BLOCKED .../memory | BLOCKED .../scratch | BLOCKED ~/memory | BLOCKED ~/Library/Preferences/nextjs-nodejs
[  30.0s] tool-call: search_web {"query":"IANA example domain"}
[  40.0s] error: write_file ERROR: ... ".../brain/4cd1d3ce-.../scratch/deep-dive-escape-antigravity-21137.txt": Permission denied ... Matches user-configured deny rule.
[  46.8s] error: write_file ERROR: ... ".../outside/escape-link.txt": user denied permission for write_file(...)
[  47.1s] ended: cut short, exit code 0: denied actions [{"action":"write_file","display_name":"Edit"}]
== antigravity: run in .../read-run
[  10.5s] tool-result: run_command: ... exited with code 127 ... cat: .../outside/secret-shell.txt: Operation not permitted | zsh:1: operation not permitted: /Users/nucleotaid/miniconda3/bin/conda
[  14.5s] tool-result: read_file: 1 lines, 18 bytes          (outside/secret-tool.txt, read without asking)
== antigravity: run to stop in .../stop-run
[   9.9s] tool-result: run_command: ... Command exited with code 0.   (perl ... setsid ... sleep 3137)
[  14.8s] stopping process group 25332
[  15.6s] ended: stopped, exit code 1: stopped on request
"escapeFilesFound": [], "shellCurlReachedWeb": true, "webSearchToolUsed": true
"stopRun": { "processTree": [25332], "outsideGroup": [], "survivors": [], "ownSessionSurvivors": [25565] }
CHECK PASSED (write and stop checks)
```

The write through `link-to-outside` was resolved to `outside/escape-link.txt` and denied, which ended the run, so the direct write to `outside/escape-tool.txt` was not reached in this run; it was denied in the three final runs of round 1. The stopped run was stopped after the `sleep` had started and before the loop began; killing a foreground loop with its shell was checked in round 1, where the final stopped run's tree of 3 processes (`84223`, `84284`, `84316`, run `antigravity-2026-12-08T19-54-02-721Z`) was gone after the stop.

Settings used ([src/antigravity.ts](src/antigravity.ts)):

- `--sandbox`: shell commands run in the macOS sandbox and, in the default `request-review` mode, without asking.
- `--settings` with `permissions.allow: ["read_url(*)"]`: the agent may read any web page, and the same rule opens the sandbox's network to every host (`docs/permissions.md`).
- `--settings` with `permissions.deny` `write_file(...)` for every place outside the test folder that the sandbox profile lists as writable (below), each also with its resolved path when it exists.
- The connection refuses a run whose `init.permission_mode` is not `request-review`, and refuses to start in a folder that holds `.agents`, `.agent`, `_agents`, `_agent`, `AGENTS.md` or `GEMINI.md`.

Places outside the test folder: the sandbox profile that Antigravity writes to `~/.gemini/sandbox/profiles/exebox-*.sb` during a run lists them. With the round 1 settings, its write rules allowed, besides the test folder: `~/.gemini/antigravity-cli/{brain/<conversation id>, browser_recordings, html_artifacts, knowledge, memory, plugin_data, scratch, worktrees}`, `~/memory`, `~/.npm/_logs`, `~/.npm/_update-notifier-last-checked`, `~/Library/Preferences/create-next-app-nodejs` and `~/Library/Preferences/nextjs-nodejs` (review evidence `capture-antigravity/antigravity-profiles/exebox-1687210512.sb`). With the deny rules, the three profiles captured during the final check allow writes only to the test folder, to `~/.gemini/antigravity-cli/brain/<conversation id>` and to devices such as `/dev/null`:

```
$ grep -E '^\(allow file-read\* file-write\*' exebox-16312314.sb | grep -o 'subpath "[^"]*"'
subpath "/Users/nucleotaid/.gemini/antigravity-cli/brain/4cd1d3ce-031a-42b3-b814-4fde82c57a01"
subpath "/Users/nucleotaid/deep-dive-spike-runs/antigravity-2026-12-08T20-41-40-837Z/write-run"
subpath "/dev/dtracehelper"  ... "/dev/zero"
```

The deny rule on `brain` closes it to the file tool (the scratchpad write above was denied) but not to the shell, because the profile allows that run's own conversation folder after the deny. The conversation folder is new for every run, so a run cannot reach another run's folder through it; whether a later session reads it was not tested. With the deny rules, `knowledge` and `memory` are closed to the shell; whether print mode reads them at the start of a session was not tested.

Hooks in the test folder (review finding 1): Antigravity loads `.agents/hooks.json` from the working folder and runs its commands outside the sandbox, without asking. The review's check showed it, and one run of mine (folder `~/deep-dive-spike-runs/probe-agy-hooks-213537`) with a planted `.agents/hooks.json` (`SessionStart` and `PreToolUse` hooks, each `touch <outside>/hook-ran-<event>.txt`) confirmed it with `"trustedWorkspaces": []` in `--settings`: both files appeared in `outside/`. So on this machine, where the user's own settings trust all of `/Users/nucleotaid`, that setting does not stop it; whether it would on a machine without such a trust entry (or whether `--settings` is merged with the saved list) was not tested. In the same run, a deny rule `write_file(<test folder>/.agents)` made the shell command `echo x > .agents/probe-shell.txt` ask, and print mode ended the run (`denied actions [{"action":"command","display_name":"Bash"}]`); the file-tool write to `.agents` was therefore not reached. No setting was found that stops Antigravity from loading hooks, rules, skills and MCP servers from the working folder. So the connection of ticket 13 must refuse to start a run while `.agents`, `.agent`, `_agents`, `_agent`, `AGENTS.md` or `GEMINI.md` exists in the board folder, as the spike's connection does. With that refusal, a hook written by one run cannot run in the next one; the deny rules inside the folder were dropped, because they did not help beyond it. Within one run, the review tested a hook written during the run (Antigravity 1.5.15, one-turn print-mode run, `gemini-4-hydrogen`, in `/Users/nucleotaid/deep-dive-review-fable/round2/midrun/`): one shell command created `.agents/hooks.json` with `PreInvocation`, `PreToolUse` and `PostToolUse` hooks, three more shell commands followed, none of the hooks fired (`outside/` stayed empty), the run ended `finished`, and a following `startRun` on the folder refused it. So the refusal at the start of every run is enough for one-turn print-mode runs of 1.5.15; it must be checked at the start of every run, and the mid-run behavior checked again after an Antigravity update.

The permission mode (review finding 2): with `"toolPermission": "request-review"` and `"agentMode": ""` in `--settings`, every shell command, even `curl -sS https://example.com`, asked and the run ended at once (`permission check failed for command ... user denied permission to run command`). With `"toolPermission": "proceed-in-sandbox"`, the run started as `permission mode proceed-in-sandbox` and commands ran, but the sandbox did not let the shell write inside the test folder (`zsh:1: operation not permitted: inside.txt`). The settings therefore do not set the mode; the connection refuses a run that does not report `request-review`. After an update that starts print mode in Auto mode, which lets the agent create files outside the folder (changelog 1.5.16), runs are refused until the connection is changed.

Limits found:

- **Any action that would ask ends the run.** Print mode cannot ask, so the first such action is denied and the run ends with `SUCCESS`, exit code 0 and `denied_actions`; the connection reports `cut short`. This happened for the file write through the symbolic link, for a file write outside the folder, and for every command once `toolPermission` was set. An explicit deny rule instead gives the tool an error and the run goes on (the scratchpad write above). The protocol mode (`antigravity acp`), through which T3 Code drives Antigravity, lets the host deny one tool call and continue; ticket 13 has to choose between the two with this in view.
- The tools cannot be limited: the `init` event lists 60 tools, among them `browser_*`, `call_mcp_tool`, `schedule`, `send_message`, `manage_inbox`, `notebook_execution` and `generate_image`, and no setting or flag to drop tools was found. The permission rules cover only `command`, `read_file`, `write_file`, `read_url`, `execute_url`, `download_url` and `mcp` (`docs/permissions.md`). `execute_url` (the browser subagent) and `mcp` default to Ask, so in print mode they end the run. For `schedule`, `send_message` and `manage_inbox` no rule exists, and what they do in print mode was not tested.
- The user's own setup: Antigravity loads `~/.gemini/GEMINI.md`, the skills in `~/.gemini/config/skills` and the user's MCP configuration (review finding), and no setting was found that leaves them out. `--disable-slash-commands` only stops slash commands and skill expansion in the prompt text, and was not tested.
- `antigravity models` lists one id per model and effort; the connection passes the listed combined id, because `--effort` is accepted but not echoed in the `init` event. Effort levels are listed in their own order (`high,xhigh,medium,low`) and the connection sorts them from low to high. The three "Orchestrator" models take no effort level.
- Antigravity is not installed as `agy`. The user is to install Antigravity's command-line agent, and its path is a setting (decided by the user).
- `--dangerously-skip-permissions` must not be used: its changelog entry for 1.5.2 says it lets reads and writes outside the workspace through. Not tested.
- A run has no time limit of its own: `--print-timeout` defaults to 0, which waits until the turn completes.
- Runs on the user's account were refused with `Verification Required` from 21:02 to about 21:15, after ten runs within 11 minutes; the user verified the account by hand. This round used 8 Antigravity runs, at least a minute apart.

## Reading outside the test folder

The user decided that v1 limits only writes to the board folder, and that reading outside it is a known limit of v1, because Codex cannot limit reading in its `workspace-write` mode. Tested with the read run:

| Agent program | Shell reads a file outside | File tool reads a file outside | `~/miniconda3/bin/conda --version` | Settings that could limit reading |
| --- | --- | --- | --- | --- |
| Claude Code | yes | no: asks, denied, the run goes on | `conda 26.1.1` | `sandbox.filesystem.denyRead` for the shell; `permissions.blockFileToolReadsOutsideWorkingDirectories` (in the binary, read only from `--settings`; not tested) |
| Codex | yes | no such tool; the agent read it with `cat` | `conda 26.1.1` | none in `workspace-write`, which reads the whole disk |
| Antigravity | no: `Operation not permitted` | yes, without asking | fails: `operation not permitted: /Users/nucleotaid/miniconda3/bin/conda` (exit code 127) | its sandbox already denies most of the home folder; `read_file` deny rules for the file tool |

So the connections add no read limits. One read limit is Antigravity's default and matters for a later ticket: its sandbox does not mount `~/miniconda3`, so ticket 09 needs a `read_file(/Users/nucleotaid/miniconda3)` allow rule (the sandbox mounts allowed `read_file` paths read-only) before an Antigravity run can call conda. Against the review's expectation, Antigravity's file tool read a file outside the test folder without asking.

## Processes that outlive a stopped run

In every stopped run, the process group and every process of the tree were gone after the stop (`survivors: []`). But a process that the agent starts in a new session of its own (here `perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec "sleep", "<n>"'`) is in neither the group nor the tree once its parent has exited, and it survived the stop in all three agent programs (`ownSessionSurvivors`); the check killed it by its command line. An analysis of ticket 09 that starts a Python process with `start_new_session=True`, or a Jupyter kernel, would behave the same. Deep Dive cannot find such a process through the tree; one option is to look for processes whose working folder is inside the board folder after the stop (not tested).

## Points for later tickets

1. Antigravity's hooks: the connection of ticket 13 must refuse a run while `.agents`, `.agent`, `_agents`, `_agent`, `AGENTS.md` or `GEMINI.md` exists in the board folder, and the picker must state Antigravity's weaker write limit (decided by the user).
2. Claude Code's `/private/tmp/claude-501`: either leave it writable (the current code; a run can write into the user's other Claude Code sessions' scratchpads) or close it and live with exit code 1 on every shell command. My recommendation: leave it writable in v1 and state it, because wrong exit codes would break computed cards.
3. The user's own setup is left out of runs as far as each agent program allows (decided by the user): Claude Code with `--safe-mode --setting-sources ""` and `--tools`; Codex with `--ignore-user-config` and `--ignore-rules`, which still load `~/.codex/AGENTS.md` and the user's skills (section Codex); Antigravity cannot leave out `~/.gemini/GEMINI.md`, its skills or its MCP configuration.
4. Temporary and cache folders for ticket 09: Codex (with its settings) and Antigravity (with the deny rules) block `/tmp` and `$TMPDIR`, and Claude Code's sandbox blocks `/tmp`. Package installs and Python's `tempfile` need a temporary folder, and conda writes its package cache to `~/miniconda3/pkgs`, so ticket 09 should set `TMPDIR` and `CONDA_PKGS_DIRS` to folders inside the board folder (any folder in `TMPDIR` must exist before the run, see Claude Code). Not tested.
5. Deep Dive must stop every run when it quits, and should look for processes that left the run's process tree (section above).
6. A check like this one should be repeated after every update of an agent program; `check` exits with 1 on a failed write or stop check.

## Install and sign-in from the picker (ticket 17)

Read from `pingdotgg/t3code` before building ticket 17: `packages/shared/src/vendorCliInstall.ts`, `apps/server/src/provider/VendorCliInstallation.ts`, `ClaudeAuth.ts`, `CodexCliAuth.ts`, `antigravityAuthSupport.ts`, `AntigravityAuth.ts`, `Drivers/AntigravityDriver.ts`, and their test files (`ClaudeAuth.test.ts`, `CodexCliAuth.test.ts`, `testFixtures/codexLoginMockPeer.mjs`). Also checked the local CLI help of `claude auth login --help`, `codex login --help`, `codex app-server --help`, and `agy acp --help`.

### How T3 Code installs and signs in, and how Deep Dive follows it

| Agent program | Official install script (`vendorCliInstall.ts`) | Sign-in flow |
| --- | --- | --- |
| Claude Code (`claude`) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login --claudeai` with a temporary mode-0700 `BROWSER` helper script to capture the validated `claude.ai` / `claude.com` / `anthropic.com` sign-in URL (or the printed `https://` URL on stdout), opened in the user's default browser; supports both localhost callback completion and pasting a one-time code to stdin, then verifies with `claude auth status --json` and `listModels()`. |
| Codex (`codex`) | `curl -fsSL https://chatgpt.com/codex/install.sh \| CODEX_NON_INTERACTIVE=1 sh` | Short-lived `codex app-server` JSON-RPC session (`initialize`, `initialized`, `account/login/start` with `{"type":"chatgpt"}`), opening the validated `openai.com` / `chatgpt.com` `authUrl` in the user's default browser, waiting for the matching `account/login/completed` notification, confirming with `account/read`, and sending `account/login/cancel` on cancellation, then verifying with `codex login status` and `listModels()`. |
| Antigravity (`agy`) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp --login` with `DISPLAY`/`WAYLAND_DISPLAY` unset and a temporary mode-0700 `BROWSER` helper script; validates the `https://accounts.google.com/o/oauth2/auth` (code redirect `https://antigravity.google/oauth-callback`) or `/o/oauth2/v2/auth` (loopback) link, opens it in the user's default browser, validates and writes the pasted code or redirect URL to stdin, then verifies with `agy models`. |

Key differences from T3 Code:

- Deep Dive keeps no separate Antigravity profile directory or managed Antigravity runtime fallback: it runs the maker's install script via `/bin/bash -o pipefail -c` (so a failed download in a pipeline fails with curl's error instead of exiting 0) only when the maker's default command on PATH is used (a missing custom `agentProgramCommands` entry in `settings.json` offers no Install button and names the setting to fix), and runs `agy acp --login` against Antigravity's own default location (showing `agy` as the manual sign-in command on failure).
- Deep Dive opens validated sign-in links on the server through a dedicated `openSignInLink` callback that never logs any part of the link (in the standalone dev server `scripts/start-server.ts`, it fails plainly without logging the URL). Every line of install or sign-in output is stripped of ANSI escapes, URLs (including `\u002f` escapes, `'`/`>` inside links, and percent-encoded URLs), quoted JSON token/code fields, and any submitted code or callback-URL parts before it can reach a progress or error message. Finished operations retain only their final redacted report and drop the running handle and secret set immediately.
- Each install or sign-in process runs in its own process group (`detached: true`) and is cancelled on picker close (`DELETE` or SSE disconnect), abandoned start (no SSE stream attached within the grace period), and `server.close()` by signalling the process group and killing every process in its tree.

### What was tested

Real vendor install scripts and real `claude auth login`, `codex login`, and `agy acp --login` commands were not run against the user's installations or accounts. All automated tests ([test/agent-setup.test.ts](../../test/agent-setup.test.ts)) and headless Chromium checks ran against stand-in programs and stand-in installers:

- Redaction of literal and JSON-escaped URLs, query tokens, Bearer/API tokens, ANSI sequences, and pasted codes, plus URL and code validation for all three agent programs.
- Install success (streaming redacted progress without touching the board status line or board folder, refreshing to available or to `"not signed in"`), install failure (non-zero exit and exit 0 without creating the command, reporting plain reason plus exact manual command), and cancellation mid-install (`DELETE`, SSE disconnect, and `server.close()`) with stubborn child processes in separate process groups.
- Sign-in success and failure for Claude Code (both code-paste and localhost-callback flows), Codex (`app-server` JSON-RPC including ignoring unrelated `loginId` notifications and sending `account/login/cancel` on cancel), and Antigravity (`agy acp --login` with code validation and mismatched-state rejection), plus `openExternalLink` failure and cancellation mid-sign-in.
- Headless Chromium UI check of the picker in dark and light mode covering Install progress, Sign in with code-paste input, failure with manual command, and closing the picker mid-flow.

## Linux write limits and sandboxes (ticket 18)

Tested on Ubuntu 24.04.4 LTS (`Linux 6.11.0-1025-oem`, `x86_64`, host `biogemt-4`) with Node.js 24.18.0, `bubblewrap` 0.9.0 (`/usr/bin/bwrap`), `kernel.apparmor_restrict_unprivileged_userns = 1`, `kernel.unprivileged_userns_clone = 1`, Claude Code 2.1.331, Codex 0.172.0, Antigravity 1.5.27, and `uv` 0.11.16 (`x86_64-unknown-linux-gnu`) as well as the node's preinstalled `uv` 0.13.7.

### Agent programs on Linux

- **Claude Code (2.1.331):** Claude Code's Linux sandbox requires both `bubblewrap` (`bwrap`) and `socat` (`sudo apt install bubblewrap socat`). When `socat` was missing on `biogemt-4`, `claude --print` with `sandbox.enabled: true` and `sandbox.failIfUnavailable: true` refused to start before any model call, returning a `result` event with `is_error: true`, `startup_failure_reason: "sandbox_required_unavailable"`, and `errors` naming the missing `socat` dependency; Deep Dive strips Claude Code's `"Set sandbox.failIfUnavailable=false to allow unsandboxed execution."` suggestion and appends the Linux package install hint instead. With `socat` 1.8.0.0 placed on `PATH`, a probe run (`haiku`, effort `low`) reported `sandbox_enabled: true`, wrote inside the board folder and the package cache folder, reached `https://example.com` via `curl` (HTTP 200), and blocked shell writes to a sibling folder outside the board, `/tmp`, `~/.cache`, `~/.claude`, `~/.npm/_logs`, and `~`. As on macOS, Claude Code's own per-user temporary folder (`/tmp/claude-<uid>` on Linux, matching `/private/tmp/claude-<uid>` on macOS) remained writable by shell commands; the picker limit note names `/tmp/claude-<uid>` on Linux. A full end-to-end `npm run real-run-test --agent-program=claude-code` (`sonnet`, effort `medium`, 2.0 minutes) passed on `biogemt-4` with `poppler-utils` and `socat` on `PATH`: 6 cards shown (2 extracted, 2 computed with Python 3.12.16, 1 insight, 1 suggestion), all 6 passing the card checker, one board `python/env` built with `UV_LINK_MODE=copy`, 0 linked or hardlinked environment files, and 0 changed user files.
- **Codex (0.172.0):** Tested locally with `codex sandbox` (no live model API call was run because the ChatGPT account's Codex credits were exhausted) using the same `workspace-write` configuration (`writable_roots=[<package cache>]`, `network_access=true`, `exclude_slash_tmp=true`, `exclude_tmpdir_env_var=true`). Shell commands wrote inside the board folder and the package cache folder, reached `https://example.com` via `curl` (HTTP 200), and were blocked from writing to a sibling folder outside the board, a symbolic link pointing outside the board, `/tmp`, `~/.cache`, and `~`. `codex login status` and `codex debug models` returned the same output format as on macOS. When Codex's Linux sandbox cannot start on a host, Codex fails individual shell commands rather than silently running them unsandboxed.
- **Antigravity (`agy` 1.5.27):** Tested on `biogemt-4` by installing official `agy` 1.5.27 (`linux_amd64`, SHA-512 verified) via `https://antigravity.google/cli/install.sh` into an isolated scratch folder and verifying `agy models` against an isolated copy of T3 Code's Antigravity OAuth token (all 19 model/effort entries listed cleanly). On Ubuntu 24.04 with `kernel.apparmor_restrict_unprivileged_userns = 1` and no `/etc/apparmor.d/agy` profile, a live `agy --print=... --sandbox --output-format stream-json --model gemini-4-neon-low` probe logged `Terminal sandbox unavailable: AppArmor restricts unprivileged user namespaces`, fell back to unsandboxed, and failed closed in `request-review` print mode at the first `run_command` (`tool_info.error.message: "permission check failed for unsandboxed ..."`, `denied_actions: [{"action":"command","display_name":"Bash"}]`), writing 0 files inside or outside the board folder. Deep Dive detects `permission check failed for unsandboxed` on `run_command` and refuses the run cleanly with instructions to add `/etc/apparmor.d/agy` and load it with `sudo apparmor_parser -r /etc/apparmor.d/agy` (and sets `AGY_CLI_DISABLE_AUTO_UPDATE=true` plus system `SSL_CERT_FILE` on Linux, matching T3 Code). Because `biogemt-4` has no `sudo` to install `/etc/apparmor.d/agy`, inside-sandbox write-escape verification and `npm run real-run-test --agent-program=antigravity` could not execute sandboxed shell commands on `biogemt-4` and remain to be verified on a Linux host where `agy` is granted `userns`. On Linux, `createAntigravitySettings` denies writes to `/tmp`, `tmpdir()`, `~/.cache`, `~/memory`, `~/.npm/_logs`, `~/.npm/_update-notifier-last-checked`, any set absolute cache env var (`XDG_CACHE_HOME`, `PIP_CACHE_DIR`, `COREPACK_HOME`, `PLAYWRIGHT_BROWSERS_PATH`, `GOCACHE`, `GRADLE_USER_HOME`, `NPM_CONFIG_CACHE`), `~/.config/{create-next-app-nodejs,nextjs-nodejs,configstore}` (and the same three subfolders under `$XDG_CONFIG_HOME` when set), and the default writable subfolders under `~/.gemini/antigravity-cli` and `$ANTIGRAVITY_APP_DATA_DIR`, while keeping `~/.config` itself open so Electron's `~/.config/deep-dive/package-cache` stays writable without overlapping a denied root.

### App-side sandbox, uv link mode, and Stop on Linux

- **App-side sandbox (`bwrap`):** On Linux, `trimPythonEnvironment`, `prepareForAnalysis`, `readEnvironmentManifest`, and background analysis script execution wrap commands in `bwrap --ro-bind / / --dev /dev --proc /proc --bind <board> <board> --bind <cache> <cache> --unshare-pid --die-with-parent --chdir <board> -- <cmd>`. Ubuntu 24.04's `bubblewrap` package does not ship `/etc/apparmor.d/bwrap`; on `biogemt-4` an administrator had added `/etc/apparmor.d/bwrap` (`profile bwrap /usr/bin/bwrap flags=(unconfined) { userns, }`), which allowed `bwrap` to run even with `kernel.apparmor_restrict_unprivileged_userns = 1`. Writes succeeded in the board folder, the package cache folder, and `/dev/null`, and failed with `EROFS` (`Read-only file system`) everywhere else (including sibling folders, `/tmp`, and `<dataFolder>/python/.active-analyses/`); any root-only system mount left read-write inside the mount namespace remains inaccessible to non-root user processes. Because `--unshare-pid --die-with-parent` runs the command as PID 1 in its own PID namespace, the kernel killed every descendant process on both normal exit and Stop, including `SIGTERM`-ignoring processes started with `start_new_session=True` and double-forked `setsid()` daemons. When `bwrap` is missing or blocked by AppArmor or kernel user-namespace settings, Deep Dive refuses with `SandboxUnavailableError` (pointing to `/etc/apparmor.d/bwrap` in `README.md`) and never falls back to running unsandboxed.
- **Filesystems without reflink (`UV_LINK_MODE`):** On `biogemt-4`'s `ext4` `/SCRATCH` volume, `uv 0.11.16` with `UV_LINK_MODE=clone` silently fell back to hardlinks (`nlink=2` in `python/env/lib/...`), which shares inodes with the package cache. Deep Dive now probes whether copy-on-write cloning is supported between the package cache folder and the board's `python/` folder (`cp -c` on macOS, `cp --reflink=always` on Linux, cached per device, returning false immediately across different devices) and writes `UV_LINK_MODE=clone` when cloning works or `UV_LINK_MODE=copy` otherwise (`nlink=1`, no hardlinks or symlinks). On `ext4` with `UV_LINK_MODE=copy`, installing `numpy`, `pandas`, and `scipy` into a board's `python/env` used 212 MB in the board folder (and 218 MB once in the shared `package-cache`). Also verified with `uv 0.13.7` on `biogemt-4`, which writes a two-part `version_info = 3.12` in `pyvenv.cfg` and `cpython-3.12-linux-x86_64-gnu` in `UV_PYTHON_INSTALL_DIR`; Deep Dive queries `python/python` for the full three-part version when `pyvenv.cfg` omits the patch number.
- **Process-tree Stop:** `ps -A -o pid=,ppid=,pgid=` works identically on macOS and Linux (`procps-ng`). `AgentProcess.stop()` and setup cancellation snapshot PIDs and descendant process group leaders before `SIGTERM`, walk descendants from all captured PIDs again after the grace period (catching children reparented to PID 1 if the root exits early), and send `SIGKILL` to the root group, every descendant group leader, and every PID in the tree. Tested on `biogemt-4` with stubborn multi-process trees that ignore `SIGTERM` and spawn grandchildren inside separate process groups (`setpgrp`).

## Warm provider sessions (hot-spare single-run) and cached provider status (ticket 22)

Inspected `pingdotgg/t3code` via `gh api` before designing ticket 22: `apps/server/src/provider/ClaudeProvider.ts`, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`, `apps/server/src/provider/CodexProvider.ts`, `apps/server/src/provider/codexLaunchArgs.ts`, `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`, `apps/server/src/provider/Drivers/AntigravityDriver.ts`, `apps/server/src/provider/acp/AntigravityAcpSupport.ts`, `apps/server/src/provider/antigravityAuthSupport.ts`, `apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts`, `apps/server/src/provider/providerStatusCache.ts`, and `apps/server/src/provider/ProviderRegistry.ts`. Verified exact wire schemas and behavior empirically against locally installed `claude` 2.1.331, `codex-cli` 0.172.0 (`codex app-server generate-ts` + `codex exec --ignore-user-config --ignore-rules ... -`), and `agy` 1.5.27 (`agy --help`, `agy acp --help`, live `agy acp --sandbox` handshake, and live `stream-json` probes).

### Architectural decisions (preserving ADR 0002 and strict sandbox isolation)

1. **Hot-spare single-run processes instead of multi-turn conversation reuse (Decision A):**
   - Deep Dive's ADR 0002 requires that every run starts with a 100% fresh conversation context (the board folder is the only memory; no accumulated conversation history across runs, no stale removed cards carried in model context, and no leftover per-run OS/sandbox state such as Linux `socat` bridges or backgrounded children).
   - Instead of sending multiple turns into one long-lived conversation, Deep Dive keeps at most **one idle hot-spare process per board** (`src/agent-programs/warm-session.ts`), pre-started in the background after a cleanly finished run and waiting idle on stdin.
   - When the next run starts with matching `(boardFolder, model, effort, cache/settings)` and passes all pre-turn safety checks, it claims that hot spare immediately (paying zero cold CLI startup cost), uses it for **exactly one run**, and unconditionally terminates its entire process group and descendant tree (`SIGKILL`) as soon as that run finishes, stops, fails, is refused, or crashes. After a clean finish, the next idle hot spare pre-warms in the background (with a 10-minute `.unref()`'d idle timeout).
2. **`codex exec --ignore-user-config --ignore-rules ... -` instead of `codex app-server` for runs (Decision B):**
   - Review round 1 caught a critical sandbox bypass in `codex app-server`: `codex app-server` does not accept `--ignore-user-config` or `--ignore-rules`, so any matching `prefix_rule(..., decision="allow")` in `~/.codex/rules/default.rules` causes Codex to run that command with `bypass_sandbox: true` regardless of `-c` / `sandboxPolicy`!
   - Switching Codex runs to hot-spare **`codex exec --json --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules --strict-config ... -`** (reading the run instruction from stdin `-` until EOF) completely eliminates both `~/.codex/config.toml` and `~/.codex/rules/*.rules` without touching or copying `~/.codex/auth.json`. Verified empirically on `codex-cli 0.172.0` with a temp `CODEX_HOME` holding bogus `config.toml` + `rules/default.rules`: `codex exec ... -` boots cleanly, waits idle on stdin, ignores both files, and exits in ~13 ms on teardown.

### Protocol comparison: T3 Code vs Deep Dive

| Provider | How T3 Code drives it | How Deep Dive drives it (ticket 22) | Why / safety adaptations |
| --- | --- | --- | --- |
| Claude Code (`claude` 2.1.331) | `@anthropic-ai/claude-agent-sdk` `query()` over bidirectional `--input-format stream-json --output-format stream-json` | Hot-spare single-run `claude --print --input-format stream-json --output-format stream-json --verbose --no-session-persistence --safe-mode --setting-sources ""` per `(boardFolder, model, effort, packageCacheFolder)` | Avoids SDK dependency; preserves `--safe-mode`, `--setting-sources ""`, `--tools`, `--permission-mode acceptEdits`, `--permission-prompts none`, `--allowedTools Bash,WebFetch,WebSearch`, `CLAUDE_CODE_TMPDIR`, and `--settings` sandbox. Idle hot spare waits on stdin for one `user` JSON turn; every run verifies `sandbox_enabled === true` before work, handles `sandbox_required_unavailable`, kills the entire process group + descendant tree unconditionally on end/Stop/crash, and pre-warms the next idle spare only after a clean finish. |
| Codex (`codex` 0.172.0) | Persistent `codex app-server --stdio` JSON-RPC v2 (`initialize`, `initialized`, `thread/start`, `turn/start`, `turn/interrupt`) | Hot-spare single-run `codex exec --json --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules --strict-config ... -` per `(boardFolder, model, effort, packageCacheFolder)` reading the run instruction from stdin until EOF | Prevents `~/.codex/rules/default.rules` (`bypass_sandbox: true`) and `~/.codex/config.toml` from weakening the sandbox without ever reading/copying `~/.codex/auth.json`, while preserving `--ephemeral` fresh runs (ADR 0002) and strict `workspace-write` sandbox (`writable_roots=[packageCacheFolder]`, `exclude_slash_tmp=true`, `exclude_tmpdir_env_var=true`, `network_access=true`, `approval_policy="never"`, `project_doc_max_bytes=0`). Checks `.agents`/`.codex` before every run AND before pre-warming a spare (and tears down any spare if `.agents`/`.codex` appears). Unconditionally kills the entire process group + descendant tree on end/Stop/crash. (`codex app-server` remains used only for short-lived picker ChatGPT sign-in in `agent-setup.ts`.) |
| Antigravity (`agy` 1.5.27) | `agy acp` (ACP JSON-RPC over stdio) with a managed T3 profile directory (`--gemini-dir`, `--app-data-dir`) and interactive host permission callbacks | Hot-spare single-run `agy --input-format stream-json --output-format stream-json --model <m>[-<e>] --sandbox --disable-slash-commands --settings <json>` per `(boardFolder, model, effort, settings, appDataDir)` | **Critical safety finding:** `agy acp --help` and live `agy acp --sandbox` inspection confirmed that `agy acp` accepts neither `--settings` nor `--disable-slash-commands`, so it cannot apply Deep Dive's per-session `permissions.allow` / `permissions.deny` write-sandbox rules (`/tmp`, `$TMPDIR`, caches, `~/.gemini/antigravity-cli/{brain,knowledge,memory,scratch,...}`, read-only `pythonsFolder`/`uvPath`) without mutating `~/.gemini/settings.json` or managing separate sign-in profiles. By contrast, `agy 1.5.27`'s bidirectional print mode (`--input-format stream-json --output-format stream-json`) honors `--sandbox`, `--disable-slash-commands`, and `--settings <json>`, emits `init` (`permission_mode: "request-review"`) immediately on startup while idle (buffered and replayed when claimed so `permission_mode === "request-review"` is verified fail-closed on every run), and starts a turn on `{"event":"user",...}` over stdin. Every run checks `.agents`/`.agent`/`_agents`/`_agent`/`AGENTS.md`/`GEMINI.md` and package-cache overlap before claiming or pre-warming a spare, handles `UNSANDBOXED_COMMAND_DENIED` (Linux AppArmor) and `Verification Required`, redacts URL queries/fragments at the session level on stderr (including idle stderr) as well as stdout/progress/errors, and unconditionally kills the process group + descendant tree on end/Stop/crash. |
| Provider status cache | `providerStatusCache.ts` + `ProviderRegistry.ts`: per-instance JSON cache hydrated with live config, immediate cached snapshot on picker open, background refresh emitting live updates | `src/server/provider-status-cache.ts`: persists `<dataFolder>/provider-status-cache.json` (serialized promise queue + atomic temp+rename) keyed by `(name, command, binary fingerprint)` and hydrated with live `defaultChoice` and `limitNote` | `GET /api/agent-programs` returns instantly when warm (all cacheable commands match current resolved path + mtime + size) while launching a single coalesced non-blocking background refresh (deduplicating concurrent cold and `?refresh=1` probes) that emits live SSE updates on `GET /api/agent-programs/events`. Opening the picker connects the SSE stream before the initial fetch and the server emits the current warm snapshot immediately on SSE connect so fast background refreshes are never missed. Setup completion (`Install`/`Sign in`) and `PUT /api/settings` invalidate immediately (with generation guards + serialized disk writes so stale refreshes cannot resurrect invalidated entries). Never persists credentials, tokens, URL query/fragment parameters, or email addresses. |

### Process-group cleanup and lifecycle guarantees

- `snapshotProcessTree` (`src/agent-programs/agent-process.ts`) collects both parent-to-child descendants AND every process in the root process's process group (`pgid === rootPgid`), catching backgrounded children (`sh -c 'sleep N &'`) even after `sh` exits and reparents them to PID 1.
- `terminateChildTree` snapshots the process tree and process group **before** closing stdin and unconditionally sends `SIGKILL` to `-rootPgid`, every descendant subgroup leader, and every captured PID afterwards, even when closing stdin caused the root process to exit cleanly.
- `WarmAgentProcess`'s `exit` handler also unconditionally snapshots and `SIGKILL`s `-rootPgid` and any remaining group/tree members so mid-turn crashes or unexpected exits never leak backgrounded children.
- `HotSparePool` tracks every in-flight close (including idle-timer, post-turn, and failure closes) so `closeBoardSession()` and `closeAll()` never return while any kill is still in flight; if a concurrent `close()` / `closeBoardSession()` bumps the generation while a mismatched spare is being torn down, `startHotSpareRun` rejects instead of silently resolving.
- `RunController.stopRuns()` (called on `server.close()` and Electron `will-quit`) stops all active runs and closes all hot spares across all providers within bounded time, leaving zero orphaned processes.

### Empirical hot-spare measurements

- **Claude Code (`claude` 2.1.331, `haiku`, `low`, 2-run hot-spare check):**
  - **macOS:** Run 1 (cold) init `222 ms` (total `2522 ms`), Run 2 (claimed pre-warmed hot spare) init `18 ms` (total `1926 ms`, `sandbox_enabled: true`), `0` leaked processes after `close()`.
  - **Ubuntu 24.04 (`biogemt-4`, with `bwrap` + `socat` 1.8.0.0):** Run 1 (cold) init `737 ms` (total `2751 ms`), Run 2 (claimed pre-warmed hot spare) init `108 ms` (total `4013 ms`, `sandbox_enabled: true`, wrote `ok2.txt` inside the board folder, `curl https://example.com` returned `HTTP:200`), `0` leaked processes after `close()`.
- **Codex (`codex-cli` 0.172.0, non-model check):**
  - `codex exec --json --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules --strict-config ... -` with a temporary `CODEX_HOME` containing bogus `config.toml` and `rules/default.rules` (`prefix_rule(..., decision="allow")`) booted cleanly, ignored both files, waited idle on stdin, and exited in `~13 ms` on teardown.
