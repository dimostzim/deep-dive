#!/usr/bin/env bash
# Checks an installed Deep Dive .deb on Ubuntu 24.04 and prints the answers in plain lines.
# Run it as yourself, not with sudo; it asks for your password once to read the list of loaded AppArmor profiles.
# It changes nothing on the machine: the app start uses a temporary home folder that the script removes at the end,
# and the fake agent program, so that the app neither asks nor runs the agent programs installed on the machine.
#
#   bash scripts/check-linux-install.sh
#
# Optional: DEEP_DIVE_APP=/path/to/deep-dive to check an app installed elsewhere than /opt/Deep Dive.

set -u

APP="${DEEP_DIVE_APP:-/opt/Deep Dive/deep-dive}"
PROFILE_NAME="deep-dive"
PROFILE_FILE="/etc/apparmor.d/deep-dive"
START_SECONDS=40

if [ "$(id -u)" = "0" ]; then
  echo "Run this script as yourself, not as root: user namespaces are only restricted for ordinary users."
  exit 1
fi
if [ ! -x "$APP" ]; then
  echo "The app is not installed at $APP. Install the .deb first, or set DEEP_DIVE_APP to the app's path."
  exit 1
fi

if ! WORK="$(mktemp -d "${TMPDIR:-/tmp}/deep-dive-check.XXXXXX")"; then
  echo "Could not make a temporary folder in ${TMPDIR:-/tmp}. Set TMPDIR to a folder you can write to and run the script again."
  exit 1
fi
# The process that the app start began: it leads its own process group, which its child processes join.
APP_PID=""

# Whether process $1 exists and has not ended (an ended child process stays listed until it is waited for).
is_running() {
  local state
  state="$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null)" || return 1
  [ "${state%% *}" != "Z" ]
}

# The process ids of every process below process $1.
list_descendants() {
  local child
  for child in $(ps -o pid= --ppid "$1"); do
    echo "$child"
    list_descendants "$child"
  done
}

# Stops the process group of the app start and every process below it, also one that left the group, and waits until they have ended.
stop_app() {
  [ -n "$APP_PID" ] || return 0
  local pids pid alive=""
  pids="$APP_PID $(list_descendants "$APP_PID")"
  kill -TERM -- "-$APP_PID" 2>/dev/null
  # shellcheck disable=SC2086 # one process id per word
  kill -TERM $pids 2>/dev/null
  for _ in $(seq 40); do
    alive=""
    for pid in $pids; do
      if is_running "$pid"; then alive="$alive $pid"; fi
    done
    [ -z "$alive" ] && break
    sleep 0.25
  done
  if [ -n "$alive" ]; then
    kill -KILL -- "-$APP_PID" 2>/dev/null
    # shellcheck disable=SC2086 # one process id per word
    kill -KILL $alive 2>/dev/null
  fi
  wait "$APP_PID" 2>/dev/null
  APP_PID=""
}

cleanup() {
  stop_app
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "Deep Dive install check"
echo "App: $APP"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  echo "System: $(. /etc/os-release && echo "$PRETTY_NAME"), kernel $(uname -r)"
fi
restrict_file=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [ -r "$restrict_file" ]; then
  if [ "$(cat "$restrict_file")" = "1" ]; then
    echo "This system restricts user namespaces for programs without an AppArmor profile that allows them."
  else
    echo "This system does not restrict user namespaces through AppArmor."
  fi
else
  echo "This system has no AppArmor setting for user namespaces."
fi
echo

# 1. The app's AppArmor profile.
if [ -f "$PROFILE_FILE" ]; then
  echo "The .deb installed the app's AppArmor profile file $PROFILE_FILE."
else
  echo "The app's AppArmor profile file $PROFILE_FILE is missing."
fi
loaded_list="$WORK/profiles"
# The file shows as readable by everyone, but AppArmor lets only root read it on Ubuntu 24.04.
cat /sys/kernel/security/apparmor/profiles > "$loaded_list" 2>/dev/null
if [ ! -s "$loaded_list" ]; then
  echo "Reading the list of loaded AppArmor profiles needs sudo (it only reads):"
  # shellcheck disable=SC2024 # the list is written as yourself into the script's temporary folder
  sudo cat /sys/kernel/security/apparmor/profiles > "$loaded_list" 2>/dev/null
fi
if [ ! -s "$loaded_list" ]; then
  echo "Could not read the list of loaded AppArmor profiles."
elif grep -q "^$PROFILE_NAME (" "$loaded_list"; then
  echo "The app's AppArmor profile \"$PROFILE_NAME\" is loaded: $(grep "^$PROFILE_NAME (" "$loaded_list")."
else
  echo "The app's AppArmor profile \"$PROFILE_NAME\" is not loaded."
fi
if [ -s "$loaded_list" ] && grep -q "^bwrap (" "$loaded_list"; then
  echo "A profile named \"bwrap\" is also loaded (for example the one README.md describes): $(grep "^bwrap (" "$loaded_list")."
  echo "With it loaded, the next check shows what bwrap gets with that profile, not without it."
fi
if [ -s "$loaded_list" ] && grep -q "^bwrap-userns-restrict\b\|^unpriv_bwrap\b" "$loaded_list"; then
  echo "Ubuntu's bwrap-userns-restrict profile is loaded; it limits what runs inside bwrap."
fi
echo

# 2. A bwrap started by the app. The app's own binary runs as Node.js (ELECTRON_RUN_AS_NODE), so AppArmor
# applies the same profile as when the app is started from the desktop, and starts bwrap with the app's sandbox flags.
BWRAP="$(command -v bwrap || true)"
if [ -z "$BWRAP" ]; then
  echo "bwrap is not installed; Deep Dive needs it for its sandbox (sudo apt install bubblewrap)."
else
  cat > "$WORK/bwrap-check.js" <<'NODE'
const { spawn } = require("node:child_process");
const { readFileSync } = require("node:fs");
const label = (pid) => {
  try { return readFileSync(`/proc/${pid}/attr/current`, "utf8").replace(/\0/g, "").trim(); } catch (error) { return `unreadable (${error.code})`; }
};
const bwrap = process.argv[2];
const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--tmpfs", "/tmp",
  "--unshare-ipc", "--unshare-pid", "--die-with-parent", "--", "/bin/sh", "-c", "cat /proc/self/attr/current; echo; sleep 2"];
const child = spawn(bwrap, args, { stdio: ["ignore", "pipe", "pipe"] });
let stdout = "", stderr = "", bwrapLabel = "ended before it could be read";
child.stdout.on("data", (chunk) => { stdout += chunk; });
child.stderr.on("data", (chunk) => { stderr += chunk; });
setTimeout(() => { bwrapLabel = label(child.pid); }, 500);
child.on("close", (code) => {
  console.log(JSON.stringify({ app: label("self"), bwrap: bwrapLabel, inside: stdout.replace(/\0/g, "").trim(), code, stderr: stderr.trim() }));
});
NODE
  result="$(ELECTRON_RUN_AS_NODE=1 "$APP" "$WORK/bwrap-check.js" "$BWRAP" 2>&1)"
  field() { ELECTRON_RUN_AS_NODE=1 "$APP" -e 'const r = JSON.parse(process.argv[1]); console.log(String(r[process.argv[2]] ?? ""))' "$result" "$1" 2>/dev/null; }
  if ! field code > /dev/null 2>&1 || [ -z "$(field app)" ]; then
    echo "Could not run the app's binary as Node.js: $result"
  else
    echo "The app runs under the AppArmor label: $(field app)."
    echo "A bwrap started by the app ($BWRAP) runs under the AppArmor label: $(field bwrap)."
    if [ "$(field code)" = "0" ]; then
      echo "That bwrap made its user namespace and ran a command inside it (label inside: $(field inside))."
      echo "Answer: bwrap, started by the app, can make a user namespace and run a command in it on this system."
      echo "This check does not make a board's Python environment, which the app also does inside bwrap."
    else
      echo "That bwrap failed with exit code $(field code): $(field stderr)"
      echo "Answer: bwrap, started by the app, could not run a command on this system, so the app cannot make a board's Python environment either; see the section \"Ubuntu 24.04\" of README.md."
    fi
  fi
  if [ "$(field app)" = "unconfined" ]; then
    echo "The app is not under its own profile, so the bwrap result above is what any program would get."
  fi
fi
echo

# 3. The app starts from its install folder, with a temporary home folder so that it writes nothing into yours, with the
# fake agent program and without the agent programs' own settings, so that it neither asks nor runs an installed agent program.
sandbox_helper="$(dirname "$APP")/chrome-sandbox"
if [ -e "$sandbox_helper" ]; then
  echo "The app's chrome-sandbox has mode $(stat -c '%a, owner %U' "$sandbox_helper")."
  case "$(stat -c '%a' "$sandbox_helper")" in
    4*) echo "It is setuid, which the .deb sets only when user namespaces did not work at install time." ;;
  esac
fi
runner=()
can_start="yes"
if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
  if command -v xvfb-run > /dev/null; then
    runner=(xvfb-run -a)
    echo "No display is open; the app start uses xvfb-run."
  else
    can_start=""
    echo "No display is open and xvfb-run is not installed; run the script in a desktop session to check the app start."
  fi
fi
if [ -n "$can_start" ]; then
  home="$WORK/home"
  mkdir -p "$home"
  log="$WORK/app.log"
  xauthority="${XAUTHORITY:-$HOME/.Xauthority}"
  # The settings that Claude Code, Codex and Antigravity read, such as CODEX_HOME, are left out of the app's environment.
  agent_settings=()
  while IFS= read -r name; do
    case "$name" in
      ANTHROPIC_* | CLAUDE_* | VERTEX_REGION_* | CLOUD_ML_REGION | CODEX_* | OPENAI_* | AGY_* | ANTIGRAVITY_* | GEMINI_* | GOOGLE_GEMINI_*)
        agent_settings+=(-u "$name") ;;
    esac
  done < <(compgen -e)
  # setsid makes the app start lead a new process group, so that the clean-up reaches every process it started.
  setsid env "${agent_settings[@]}" \
    HOME="$home" XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" XDG_DATA_HOME="$home/.local/share" \
    XAUTHORITY="$xauthority" \
    "${runner[@]}" "$APP" --fake-agent-program --allow-multiple-instances --user-data-dir="$home/user-data" --boards-folder="$home/boards" \
    --remote-debugging-port=0 > "$log" 2>&1 < /dev/null &
  APP_PID=$!
  started=""
  for _ in $(seq "$START_SECONDS"); do
    sleep 1
    is_running "$APP_PID" || break
    port_file="$home/user-data/DevToolsActivePort"
    if [ -s "$port_file" ]; then
      port="$(head -n 1 "$port_file")"
      pages="$(NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 curl -s --max-time 2 "http://127.0.0.1:$port/json/list" || true)"
      if printf '%s' "$pages" | grep -q '"type": "page"'; then
        started="$(printf '%s' "$pages" | grep -m 1 '"title"' | sed 's/.*"title": "\(.*\)",*/\1/')"
        break
      fi
    fi
  done
  if [ -n "$started" ]; then
    echo "The app started from $(dirname "$APP") and opened its window (title: $started)."
  elif is_running "$APP_PID"; then
    echo "The app is still running after $START_SECONDS s but showed no window. Its last output:"
    tail -n 15 "$log"
  else
    echo "The app did not start from $(dirname "$APP"). Its last output:"
    tail -n 15 "$log"
  fi
fi
