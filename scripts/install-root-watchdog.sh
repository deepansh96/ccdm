#!/bin/sh
set -eu

# Opt-in macOS LaunchAgent for the root agent watchdog. It periodically runs
# `scripts/ccdm root-watchdog check` to bring root_agent back if it stays
# disconnected past its grace period while the Router is up and ready.

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd -P)
PROJECT_ROOT=$(cd -- "$SCRIPT_DIR/.." && pwd -P)
TEMPLATE_PATH=$SCRIPT_DIR/com.ccdm.root-watchdog.plist.in
CCDM_PATH=$SCRIPT_DIR/ccdm.py
LABEL=com.ccdm.root-watchdog
MINIMUM_NODE_MAJOR=22

PROVIDER=claude
CHANNEL=""
INTERVAL=60
GRACE_PERIOD=90
COOLDOWN=120
MAX_BACKOFF=1800

usage() {
  echo "Usage: $0 [--provider claude|codex] [--channel <id>] [--interval <seconds>] [--grace-period <seconds>] [--cooldown <seconds>] [--max-backoff <seconds>]"
  echo "Validates the root watchdog configuration, then installs and loads the $LABEL LaunchAgent."
  echo "  --provider      root provider to launch: claude (default) or codex"
  echo "  --channel       root Codex channel ID (only valid with --provider codex)"
  echo "  --interval      check interval in seconds, 15..86400 (default: 60)"
  echo "  --grace-period  seconds root must stay disconnected before restart, 0..86400 (default: 90)"
  echo "  --cooldown      minimum seconds between restart attempts, 0..86400 (default: 120)"
  echo "  --max-backoff   maximum failure/flap backoff in seconds, 0..86400 (default: 1800)"
}

require_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    echo "Error: option $1 requires a value" >&2
    usage >&2
    exit 2
  fi
}

validate_int_range() {
  name=$1
  value=$2
  min=$3
  max=$4
  case "$value" in
    *[!0-9]*|"")
      echo "Error: $name must be an integer between $min and $max: $value" >&2
      exit 2
      ;;
  esac
  # Reject oversized integers (>5 digits; max allowed is 86400) before POSIX [ -lt ]
  # comparison so 64-bit overflow cannot bypass range checks.
  if [ "${#value}" -gt 5 ]; then
    echo "Error: $name must be an integer between $min and $max: $value" >&2
    exit 2
  fi
  if [ "$value" -lt "$min" ] || [ "$value" -gt "$max" ]; then
    echo "Error: $name must be an integer between $min and $max: $value" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --provider)
      require_value "$@"
      PROVIDER=$2
      shift 2
      ;;
    --channel)
      require_value "$@"
      CHANNEL=$2
      shift 2
      ;;
    --interval)
      require_value "$@"
      INTERVAL=$2
      shift 2
      ;;
    --grace-period)
      require_value "$@"
      GRACE_PERIOD=$2
      shift 2
      ;;
    --cooldown)
      require_value "$@"
      COOLDOWN=$2
      shift 2
      ;;
    --max-backoff)
      require_value "$@"
      MAX_BACKOFF=$2
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$PROVIDER" in
  claude|codex) ;;
  *)
    echo "Error: --provider must be 'claude' or 'codex': $PROVIDER" >&2
    exit 2
    ;;
esac

if [ -n "$CHANNEL" ] && [ "$PROVIDER" != "codex" ]; then
  echo "Error: --channel is only valid with --provider codex" >&2
  exit 2
fi

# When ROOT_CODEX_CHANNEL_ID is set in the shell for a Codex install, promote it
# to --channel so preflight and the loaded LaunchAgent agree on the channel.
if [ "$PROVIDER" = "codex" ] && [ -z "$CHANNEL" ] && [ -n "${ROOT_CODEX_CHANNEL_ID:-}" ]; then
  CHANNEL=$ROOT_CODEX_CHANNEL_ID
fi

validate_int_range "--interval" "$INTERVAL" 15 86400
validate_int_range "--grace-period" "$GRACE_PERIOD" 0 86400
validate_int_range "--cooldown" "$COOLDOWN" 0 86400
validate_int_range "--max-backoff" "$MAX_BACKOFF" 0 86400

PYTHON_PATH=${CCDM_PYTHON:-$(command -v python3 || true)}
case "$PYTHON_PATH" in
  /*) ;;
  *)
    echo "Error: python3 is required to install the root watchdog LaunchAgent; set CCDM_PYTHON to its absolute path" >&2
    exit 1
    ;;
esac
if [ ! -x "$PYTHON_PATH" ]; then
  echo "Error: python3 is not executable at $PYTHON_PATH" >&2
  exit 1
fi

NODE_BIN=${CCDM_ROUTER_NODE:-$(command -v node || true)}
case "$NODE_BIN" in
  /*) ;;
  *)
    echo "Error: node $MINIMUM_NODE_MAJOR or newer is required; set CCDM_ROUTER_NODE to its absolute path" >&2
    exit 1
    ;;
esac
if [ ! -x "$NODE_BIN" ] || ! "$NODE_BIN" -e "process.exit(Number(process.versions.node.split('.')[0]) >= $MINIMUM_NODE_MAJOR ? 0 : 1)" >/dev/null 2>&1; then
  echo "Error: node $MINIMUM_NODE_MAJOR or newer is required at $NODE_BIN" >&2
  exit 1
fi
TMUX_PATH=$(command -v tmux || true)
case "$TMUX_PATH" in
  /*) ;;
  *)
    echo "Error: tmux is required to launch root_agent" >&2
    exit 1
    ;;
esac
for required in "$TEMPLATE_PATH" "$CCDM_PATH"; do
  if [ ! -f "$required" ]; then
    echo "Error: required root watchdog file not found: $required" >&2
    exit 1
  fi
done

BASE_STATE_ROOT=${CCDM_STATE_ROOT:-$HOME/.local/state/ccdm}
STATE_DIR=${CCDM_ROOT_WATCHDOG_STATE_DIR:-$BASE_STATE_ROOT/root-watchdog}
ROUTER_STATE_DIR=${CCDM_ROUTER_STATE_DIR:-$BASE_STATE_ROOT/router}
for configured in "$BASE_STATE_ROOT" "$STATE_DIR" "$ROUTER_STATE_DIR"; do
  case "$configured" in
    /*) ;;
    *)
      echo "Error: CCDM_STATE_ROOT, CCDM_ROOT_WATCHDOG_STATE_DIR, and CCDM_ROUTER_STATE_DIR must be absolute paths" >&2
      exit 2
      ;;
  esac
done

OPT_STATE_ROOT=${CCDM_STATE_ROOT:-}
OPT_ROOT_CODEX_HOME=""
OPT_CODEX_HOME=""
OPT_CODEX_PATH=""
OPT_CODEX_WS_PORT=""
OPT_CLAUDE_CONFIG_DIR=""
if [ "$PROVIDER" = "codex" ]; then
  OPT_ROOT_CODEX_HOME=${ROOT_CODEX_HOME:-}
  OPT_CODEX_HOME=${CODEX_HOME:-}
  OPT_CODEX_PATH=${CCDM_CODEX_PATH:-}
  OPT_CODEX_WS_PORT=${ROOT_CODEX_WS_PORT:-}
else
  OPT_CLAUDE_CONFIG_DIR=${CLAUDE_CONFIG_DIR:-}
fi

for opt_pair in \
  "CCDM_STATE_ROOT:$OPT_STATE_ROOT" \
  "ROOT_CODEX_HOME:$OPT_ROOT_CODEX_HOME" \
  "CODEX_HOME:$OPT_CODEX_HOME" \
  "CCDM_CODEX_PATH:$OPT_CODEX_PATH" \
  "CLAUDE_CONFIG_DIR:$OPT_CLAUDE_CONFIG_DIR"
do
  opt_name=${opt_pair%%:*}
  opt_val=${opt_pair#*:}
  if [ -n "$opt_val" ]; then
    case "$opt_val" in
      /*) ;;
      *)
        echo "Error: $opt_name must be an absolute path: $opt_val" >&2
        exit 2
        ;;
    esac
  fi
done

if [ -n "$OPT_CODEX_WS_PORT" ]; then
  validate_int_range "ROOT_CODEX_WS_PORT" "$OPT_CODEX_WS_PORT" 1 65535
fi

# Read-only validation before touching the state directory or existing LaunchAgent.
# Keep stderr separate from stdout so startup warnings never corrupt JSON output,
# and clear ROOT_CODEX_CHANNEL_ID so preflight validates the exact rendered args.
preflight_status=0
if [ -n "$CHANNEL" ]; then
  preflight_output=$(ROOT_CODEX_CHANNEL_ID="" CCDM_ROUTER_NODE="$NODE_BIN" CCDM_ROUTER_STATE_DIR="$ROUTER_STATE_DIR" \
    "$PYTHON_PATH" "$CCDM_PATH" root-watchdog preflight --provider "$PROVIDER" --channel "$CHANNEL" --state-dir "$STATE_DIR" --json) || preflight_status=$?
else
  preflight_output=$(ROOT_CODEX_CHANNEL_ID="" CCDM_ROUTER_NODE="$NODE_BIN" CCDM_ROUTER_STATE_DIR="$ROUTER_STATE_DIR" \
    "$PYTHON_PATH" "$CCDM_PATH" root-watchdog preflight --provider "$PROVIDER" --state-dir "$STATE_DIR" --json) || preflight_status=$?
fi

if [ "$preflight_status" -ne 0 ]; then
  echo "Error: root watchdog preflight failed; the existing LaunchAgent was left unchanged" >&2
  printf '%s\n' "$preflight_output" | "$PYTHON_PATH" -c '
import json
import sys

text = sys.stdin.read()
try:
    parsed = json.loads(text)
    blockers = parsed.get("blockers") or [parsed.get("reason") or "unknown failure"]
except (ValueError, AttributeError):
    blockers = ["the root watchdog could not run its preflight"]
for blocker in blockers:
    print(f"  - {blocker}", file=sys.stderr)
'
  exit 2
fi

PLIST_DIR=$HOME/Library/LaunchAgents
PLIST_PATH=$PLIST_DIR/$LABEL.plist
CANDIDATE_PATH=$PLIST_DIR/.$LABEL.$$.candidate
BACKUP_PATH=$PLIST_DIR/.$LABEL.$$.backup
STDOUT_PATH=$STATE_DIR/watchdog.log
STDERR_PATH=$STATE_DIR/watchdog.err

EXTRA_BIN=""
if [ "$PROVIDER" = "codex" ]; then
  EXTRA_BIN=${OPT_CODEX_PATH:-$(command -v codex || true)}
else
  EXTRA_BIN=$(command -v claude || true)
fi

SEARCH_PATH=$("$PYTHON_PATH" -c '
import os
import sys

directories = []
for binary in sys.argv[1:]:
    if binary and os.path.isabs(binary):
        directory = os.path.dirname(binary)
        if directory not in directories:
            directories.append(directory)
for fallback in ("/usr/bin", "/bin"):
    if fallback not in directories:
        directories.append(fallback)
print(":".join(directories))
' "$NODE_BIN" "$PYTHON_PATH" "$TMUX_PATH" "$EXTRA_BIN")

mkdir -p "$PLIST_DIR"

"$PYTHON_PATH" - "$TEMPLATE_PATH" "$CANDIDATE_PATH" "$PYTHON_PATH" "$CCDM_PATH" "$PROJECT_ROOT" \
  "$STATE_DIR" "$NODE_BIN" "$SEARCH_PATH" "$ROUTER_STATE_DIR" "$STDOUT_PATH" "$STDERR_PATH" "$LABEL" \
  "$PROVIDER" "$CHANNEL" "$INTERVAL" "$GRACE_PERIOD" "$COOLDOWN" "$MAX_BACKOFF" \
  "$OPT_STATE_ROOT" "$OPT_ROOT_CODEX_HOME" "$OPT_CODEX_HOME" "$OPT_CODEX_PATH" "$OPT_CODEX_WS_PORT" "$OPT_CLAUDE_CONFIG_DIR" <<'PY'
import html
import os
import plistlib
import sys
from pathlib import Path

(
    template_name,
    destination_name,
    python_path,
    ccdm_path,
    project_root,
    state_dir,
    node_path,
    search_path,
    router_state_dir,
    stdout_path,
    stderr_path,
    label,
    provider,
    channel,
    interval_raw,
    grace_period_raw,
    cooldown_raw,
    max_backoff_raw,
    opt_state_root,
    opt_root_codex_home,
    opt_codex_home,
    opt_codex_path,
    opt_codex_ws_port,
    opt_claude_config_dir,
) = sys.argv[1:]

template_path = Path(template_name)
candidate_path = Path(destination_name)
temporary_path = candidate_path.with_name(f".{candidate_path.name}.{os.getpid()}.tmp")

interval_seconds = int(interval_raw)
grace_period_seconds = int(grace_period_raw)
cooldown_seconds = int(cooldown_raw)
max_backoff_seconds = int(max_backoff_raw)

extra_args = []
if channel:
    extra_args.extend(["--channel", channel])
extra_args_xml = "".join(f"\n<string>{html.escape(arg, quote=True)}</string>" for arg in extra_args)

# Only non-secret path/port variables may be written into the LaunchAgent plist.
allowed_environment = {
    "CCDM_ROOT_WATCHDOG_STATE_DIR",
    "CCDM_ROUTER_NODE",
    "CCDM_ROUTER_STATE_DIR",
    "PATH",
    "CCDM_STATE_ROOT",
    "ROOT_CODEX_HOME",
    "CODEX_HOME",
    "CCDM_CODEX_PATH",
    "ROOT_CODEX_WS_PORT",
    "CLAUDE_CONFIG_DIR",
}
non_path_env_keys = {"PATH", "ROOT_CODEX_WS_PORT"}

optional_env = {}
if opt_state_root:
    optional_env["CCDM_STATE_ROOT"] = opt_state_root
if opt_root_codex_home:
    optional_env["ROOT_CODEX_HOME"] = opt_root_codex_home
if opt_codex_home:
    optional_env["CODEX_HOME"] = opt_codex_home
if opt_codex_path:
    optional_env["CCDM_CODEX_PATH"] = opt_codex_path
if opt_codex_ws_port:
    optional_env["ROOT_CODEX_WS_PORT"] = opt_codex_ws_port
if opt_claude_config_dir:
    optional_env["CLAUDE_CONFIG_DIR"] = opt_claude_config_dir

optional_env_xml = "".join(
    f"\n<key>{html.escape(k, quote=True)}</key>\n<string>{html.escape(v, quote=True)}</string>"
    for k, v in sorted(optional_env.items())
)

values = {
    "__PYTHON_PATH__": python_path,
    "__CCDM_PATH__": ccdm_path,
    "__PROJECT_ROOT__": project_root,
    "__STATE_DIR__": state_dir,
    "__NODE_PATH__": node_path,
    "__SEARCH_PATH__": search_path,
    "__ROUTER_STATE_DIR__": router_state_dir,
    "__STDOUT_PATH__": stdout_path,
    "__STDERR_PATH__": stderr_path,
    "__PROVIDER__": provider,
    "__INTERVAL_SECONDS__": str(interval_seconds),
    "__GRACE_PERIOD_SECONDS__": str(grace_period_seconds),
    "__COOLDOWN_SECONDS__": str(cooldown_seconds),
    "__MAX_BACKOFF_SECONDS__": str(max_backoff_seconds),
}


def invalid(message):
    try:
        temporary_path.unlink()
    except FileNotFoundError:
        pass
    print(f"Error: rendered LaunchAgent plist is invalid: {message}", file=sys.stderr)
    raise SystemExit(1)


try:
    if not (15 <= interval_seconds <= 86400):
        invalid("StartInterval is out of range")
    for name, sec in (("grace-period", grace_period_seconds), ("cooldown", cooldown_seconds), ("max-backoff", max_backoff_seconds)):
        if not (0 <= sec <= 86400):
            invalid(f"{name} is out of range")
    if not os.path.isabs(python_path) or not os.path.isabs(ccdm_path):
        invalid("ProgramArguments executable and script paths must be absolute")

    rendered = template_path.read_text(encoding="utf-8")
    for marker, value in values.items():
        rendered = rendered.replace(marker, html.escape(value, quote=True))
    rendered = rendered.replace("__EXTRA_PROGRAM_ARGUMENTS__", extra_args_xml)
    rendered = rendered.replace("__OPTIONAL_ENVIRONMENT__", optional_env_xml)
    if any(marker in rendered for marker in list(values) + ["__EXTRA_PROGRAM_ARGUMENTS__", "__OPTIONAL_ENVIRONMENT__"]):
        invalid("the template contains an unresolved placeholder")

    parsed = plistlib.loads(rendered.encode("utf-8"))
    expected_args = [
        python_path,
        ccdm_path,
        "root-watchdog",
        "check",
        "--provider",
        provider,
        "--grace-period",
        str(grace_period_seconds),
        "--cooldown",
        str(cooldown_seconds),
        "--max-backoff",
        str(max_backoff_seconds),
        "--state-dir",
        state_dir,
    ] + extra_args
    if parsed.get("Label") != label:
        invalid("Label does not match the configured agent label")
    if parsed.get("ProgramArguments") != expected_args:
        invalid("ProgramArguments must run the resolved root-watchdog check command")
    if parsed.get("RunAtLoad") is not True or parsed.get("StartInterval") != interval_seconds:
        invalid("the watchdog must run at load and on the configured StartInterval")
    if parsed.get("AbandonProcessGroup") is not True:
        invalid("AbandonProcessGroup must be true so launchd does not kill tmux sessions when root-watchdog exits")
    if parsed.get("Umask") != 63:
        invalid("Umask must be 63 (0077)")
    environment = parsed.get("EnvironmentVariables")
    expected_env = {
        "CCDM_ROOT_WATCHDOG_STATE_DIR": state_dir,
        "CCDM_ROUTER_NODE": node_path,
        "CCDM_ROUTER_STATE_DIR": router_state_dir,
        "PATH": search_path,
        **optional_env,
    }
    if not isinstance(environment, dict) or set(environment) != set(expected_env) or not set(environment).issubset(allowed_environment):
        invalid("EnvironmentVariables contains unexpected or missing keys")
    for env_key, env_val in expected_env.items():
        if environment.get(env_key) != env_val:
            invalid(f"EnvironmentVariables[{env_key}] does not match the resolved value")
        if env_key not in non_path_env_keys and not os.path.isabs(env_val):
            invalid(f"EnvironmentVariables[{env_key}] must be an absolute path")
    for key in ("StandardOutPath", "StandardErrorPath", "WorkingDirectory"):
        if not isinstance(parsed.get(key), str) or not os.path.isabs(parsed[key]):
            invalid(f"{key} must be an absolute path")

    candidate_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path.write_text(rendered, encoding="utf-8")
    plistlib.loads(temporary_path.read_bytes())
    os.replace(temporary_path, candidate_path)
except SystemExit:
    raise
except (OSError, UnicodeError, ValueError, plistlib.InvalidFileException) as error:
    invalid(str(error) or "unable to parse the rendered XML")
PY

# Watchdog state and logs are private; launchd appends to the prepared logs.
if ! "$PYTHON_PATH" - "$STATE_DIR" "$STDOUT_PATH" "$STDERR_PATH" <<'PY'
import os
import stat
import sys
from pathlib import Path

state_dir = Path(sys.argv[1])
try:
    info = os.lstat(state_dir)
except FileNotFoundError:
    info = None
if info is not None and (stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode)):
    raise SystemExit("state_dir must be a real directory, not a symlink or file")
state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chmod(state_dir, 0o700)
flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
for name in sys.argv[2:]:
    fd = os.open(name, flags, 0o600)
    try:
        os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
PY
then
  echo "Error: unable to prepare the private root watchdog state directory" >&2
  "$PYTHON_PATH" -c 'import pathlib, sys; pathlib.Path(sys.argv[1]).unlink(missing_ok=True)' "$CANDIDATE_PATH"
  exit 1
fi

prior_job_loaded=0
if launchctl list "$LABEL" >/dev/null 2>&1; then
  prior_job_loaded=1
fi

if ! launchctl unload "$PLIST_PATH" >/dev/null 2>&1; then
  if [ "$prior_job_loaded" -eq 1 ]; then
    echo "Error: unable to unload LaunchAgent '$LABEL'" >&2
    "$PYTHON_PATH" -c 'import pathlib, sys; pathlib.Path(sys.argv[1]).unlink(missing_ok=True)' "$CANDIDATE_PATH"
    exit 1
  fi
fi

prior_plist_exists=0
if [ -f "$PLIST_PATH" ]; then
  prior_plist_exists=1
fi

if ! "$PYTHON_PATH" - "$PLIST_PATH" "$CANDIDATE_PATH" "$BACKUP_PATH" "$prior_plist_exists" <<'PY'
import os
from pathlib import Path
import shutil
import sys

destination_path = Path(sys.argv[1])
candidate_path = Path(sys.argv[2])
backup_path = Path(sys.argv[3])
prior_plist_exists = sys.argv[4] == "1"

try:
    if prior_plist_exists:
        shutil.copy2(destination_path, backup_path)
    os.replace(candidate_path, destination_path)
except Exception:
    backup_path.unlink(missing_ok=True)
    candidate_path.unlink(missing_ok=True)
    raise
PY
then
  echo "Error: unable to install rendered LaunchAgent '$LABEL'" >&2
  if [ "$prior_job_loaded" -eq 1 ] && ! launchctl load "$PLIST_PATH" >/dev/null 2>&1; then
    echo "Error: failed to restore the previous LaunchAgent" >&2
  fi
  exit 1
fi

rollback() {
  rollback_status=0
  if ! launchctl unload "$PLIST_PATH" >/dev/null 2>&1; then
    :
  fi
  if ! "$PYTHON_PATH" - "$PLIST_PATH" "$BACKUP_PATH" "$CANDIDATE_PATH" "$prior_plist_exists" <<'PY'
from pathlib import Path
import os
import sys

destination_path = Path(sys.argv[1])
backup_path = Path(sys.argv[2])
candidate_path = Path(sys.argv[3])
prior_plist_exists = sys.argv[4] == "1"

if prior_plist_exists:
    os.replace(backup_path, destination_path)
else:
    destination_path.unlink(missing_ok=True)
candidate_path.unlink(missing_ok=True)
PY
  then
    rollback_status=1
  fi
  if [ "$prior_job_loaded" -eq 1 ]; then
    if ! launchctl load "$PLIST_PATH" >/dev/null 2>&1; then
      rollback_status=1
    fi
  fi
  if [ "$rollback_status" -ne 0 ]; then
    echo "Error: unable to load LaunchAgent '$LABEL'; failed to restore the previous LaunchAgent" >&2
  else
    echo "Error: unable to load LaunchAgent '$LABEL'; restored the previous LaunchAgent" >&2
  fi
  return "$rollback_status"
}

if ! launchctl load "$PLIST_PATH" >/dev/null 2>&1; then
  rollback || true
  exit 1
fi

"$PYTHON_PATH" -c 'import pathlib, sys; pathlib.Path(sys.argv[1]).unlink(missing_ok=True)' "$BACKUP_PATH"

launch_state=loaded
if launch_state_output=$(launchctl list "$LABEL" 2>/dev/null); then
  launch_state=$(echo "$launch_state_output" | tr '\n' ' ' | sed 's/[[:space:]]*$//')
fi
echo "LaunchAgent '$LABEL' loaded"
echo "LaunchAgent state: ${launch_state:-loaded}"
echo "Root watchdog provider: $PROVIDER"
echo "Root watchdog interval: ${INTERVAL}s (grace: ${GRACE_PERIOD}s, cooldown: ${COOLDOWN}s, max backoff: ${MAX_BACKOFF}s)"
echo "Root watchdog state directory: $STATE_DIR"
echo "Standard output log: $STDOUT_PATH"
echo "Standard error log: $STDERR_PATH"
printf '%s\n' "$preflight_output" | "$PYTHON_PATH" -c '
import json
import sys

try:
    disabled = bool(json.loads(sys.stdin.read()).get("disabled"))
except (ValueError, AttributeError):
    disabled = False
if disabled:
    print("The root watchdog is disabled: periodic checks will skip restarts until you run "
          "scripts/ccdm root-watchdog enable.")
else:
    print("Run scripts/ccdm root-watchdog status to inspect Router, root connection, and backoff state.")
'
