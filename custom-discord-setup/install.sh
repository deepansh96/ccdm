#!/bin/bash
# Installs the Discord setup (theme, eight plugins, three background jobs) on a Mac.
# Needs BetterDiscord already installed (https://betterdiscord.app) and Xcode Command Line Tools (/usr/bin/python3).
# Safe to re-run; it updates installed copies to match this repo without changing existing theme or plugin switches.
#   ./install.sh            install everything
#   ./install.sh --no-jobs  skip the background jobs (panels then show "no data")
#   ./install.sh --dry-run  copy files, render plists, and register missing plugins, without calling launchctl or deleting legacy plists
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
JOBS=1
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --no-jobs) JOBS=0 ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

[ "$(uname)" = "Darwin" ] || { echo "This script is for macOS. On Windows copy theme/ and the *.plugin.js files into %AppData%\\BetterDiscord by hand." >&2; exit 1; }

if [ -n "${BD_LEGACY_LABEL_PREFIX:-}" ]; then
  case "$BD_LEGACY_LABEL_PREFIX" in
    *..* | */* | com.ccdm)
      echo "Invalid BD_LEGACY_LABEL_PREFIX: '$BD_LEGACY_LABEL_PREFIX' (must not contain '..', '/', or equal 'com.ccdm')." >&2
      exit 2
      ;;
  esac
  if [[ ! "$BD_LEGACY_LABEL_PREFIX" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]]; then
    echo "Invalid BD_LEGACY_LABEL_PREFIX: '$BD_LEGACY_LABEL_PREFIX' (must match ^[A-Za-z0-9][A-Za-z0-9.-]*\$)." >&2
    exit 2
  fi
fi

if ! /usr/bin/xcrun --find python3 >/dev/null 2>&1 || ! /usr/bin/python3 -I -c '' >/dev/null 2>&1; then
  echo "Python 3 (/usr/bin/python3) is not available. Install Xcode Command Line Tools with: xcode-select --install" >&2
  exit 1
fi

abspath() {
  /usr/bin/python3 -I -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$1"
}

BD="$(abspath "${BD_DIR:-$HOME/Library/Application Support/BetterDiscord}")"
AGENTS="$(abspath "${LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}")"
BD_USAGE_DB_ABS=""
if [ -n "${BD_USAGE_DB:-}" ]; then
  BD_USAGE_DB_ABS="$(abspath "$BD_USAGE_DB")"
fi
CCDM_STATE_DIR_ABS=""
if [ -n "${CCDM_STATE_DIR:-}" ]; then
  CCDM_STATE_DIR_ABS="$(abspath "$CCDM_STATE_DIR")"
fi

[ -d "$BD/plugins" ] && [ -d "$BD/themes" ] || { echo "BetterDiscord is not installed (no $BD). Install it from https://betterdiscord.app, open Discord once, then re-run." >&2; exit 1; }

# BetterDiscord watches themes/ and plugins/ with fs.watch; replacing an addon via temp-file + mv replaces its inode
# (and briefly creates a temp file in the watched folder), which causes a running BetterDiscord to unload the addon
# and flip its switch to false. Overwrite watched addons in place so hot-reload preserves enabled switches.
copy_addon_if_changed() {
  local src="$1" dst="$2"
  [ -f "$dst" ] && cmp -s "$src" "$dst" && return 0
  cp "$src" "$dst"
}

# Collector scripts live outside BetterDiscord's watched folders and are invoked on a schedule by launchd,
# so replace them atomically via a sibling temp file.
copy_atomic_if_changed() {
  local src="$1" dst="$2" tmp
  [ -f "$dst" ] && cmp -s "$src" "$dst" && return 0
  tmp="$(mktemp "$(dirname "$dst")/.$(basename "$dst").tmp.XXXXXX")"
  if cp -p "$src" "$tmp" && mv -f "$tmp" "$dst"; then
    return 0
  fi
  rm -f "$tmp"
  return 1
}

mkdir -p "$BD/usage-panel" "$BD/agents-panel"
copy_addon_if_changed "$REPO/theme/FrostedGlass.theme.css" "$BD/themes/FrostedGlass.theme.css"
# ControlsPanel first: when it is already running it takes over UsagePanel 1.8's mute before UsagePanel 1.9 (no mute) reloads.
copy_addon_if_changed "$REPO/controls/ControlsPanel.plugin.js" "$BD/plugins/ControlsPanel.plugin.js"
copy_addon_if_changed "$REPO/UsagePanel.plugin.js" "$BD/plugins/UsagePanel.plugin.js"
copy_addon_if_changed "$REPO/health/HealthPanel.plugin.js" "$BD/plugins/HealthPanel.plugin.js"
copy_addon_if_changed "$REPO/panes/ChannelPanes.plugin.js" "$BD/plugins/ChannelPanes.plugin.js"
copy_addon_if_changed "$REPO/pins/PinnedChannels.plugin.js" "$BD/plugins/PinnedChannels.plugin.js"
copy_addon_if_changed "$REPO/pad/PromptPad.plugin.js" "$BD/plugins/PromptPad.plugin.js"
copy_addon_if_changed "$REPO/agents/AgentsPanel.plugin.js" "$BD/plugins/AgentsPanel.plugin.js"
copy_addon_if_changed "$REPO/reader/ReplyReader.plugin.js" "$BD/plugins/ReplyReader.plugin.js"
copy_atomic_if_changed "$REPO/export.py" "$BD/usage-panel/export.py"
copy_atomic_if_changed "$REPO/health/health-export.py" "$BD/usage-panel/health-export.py"
copy_atomic_if_changed "$REPO/agents/ccdm_state.py" "$BD/agents-panel/ccdm_state.py"
echo "Copied the theme, 8 plugins and 3 collector scripts."

# launchctl bootout returns before the old job is fully gone; a bootstrap right after it can fail ("Bootstrap failed:
# 5: Input/output error"), so retry a few times.
bootstrap_job() {
  local label="$1" plist_path="$2" try
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  for try in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$(id -u)" "$plist_path" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

retire_legacy_job() {
  local suffix="$1" old_label
  [ -n "${BD_LEGACY_LABEL_PREFIX:-}" ] || return 0
  old_label="${BD_LEGACY_LABEL_PREFIX}.${suffix}"
  if [ "$DRY_RUN" = 1 ]; then
    if [ -f "$AGENTS/$old_label.plist" ]; then
      echo "Dry run: would remove legacy LaunchAgent $old_label."
    fi
    return 0
  fi
  launchctl bootout "gui/$(id -u)/$old_label" 2>/dev/null || true
  if [ -f "$AGENTS/$old_label.plist" ]; then
    rm -f "$AGENTS/$old_label.plist"
    echo "Removed legacy LaunchAgent $old_label."
  fi
}

JOB_FAIL=0
if [ "$JOBS" = 1 ]; then
  mkdir -p "$AGENTS"

  CCDM_ROOT="$(cd "$REPO/.." && pwd)"
  POSTER_RAW="${BD_USAGE_POSTER:-$CCDM_ROOT/scripts/usage-stats-poster.py}"
  if [ -n "$POSTER_RAW" ]; then
    POSTER="$(abspath "$POSTER_RAW")"
    [ -f "$POSTER" ] || POSTER=""
  else
    POSTER=""
  fi

  USAGE_DB="${BD_USAGE_DB_ABS:-$HOME/Library/Application Support/CCDM/usage-stats/history.sqlite3}"
  STATE_DIR="${CCDM_STATE_DIR_ABS:-$HOME/.local/state/ccdm}"

  for suffix in bd-usage-panel bd-health-panel bd-agents-panel; do
    label="com.ccdm.${suffix}"
    if [ "$suffix" = bd-usage-panel ] && [ ! -f "$USAGE_DB" ]; then
      echo "Skipped the usage job: CCDM's usage history is not on this Mac, so the Usage panel will show no data."
      retire_legacy_job "$suffix"
      continue
    fi
    if [ "$suffix" = bd-agents-panel ] && [ ! -d "$STATE_DIR" ]; then
      echo "Skipped the agents job: CCDM's state folder is not on this Mac, so the Agents panel will show no data."
      retire_legacy_job "$suffix"
      continue
    fi

    tmp_plist="$(mktemp "$AGENTS/.${label}.plist.XXXXXX")"
    if ! /usr/bin/python3 -I - "$REPO/launchd/$label.plist" "$tmp_plist" "$BD" "$POSTER" "$label" "$BD_USAGE_DB_ABS" "$CCDM_STATE_DIR_ABS" <<'PY'
import plistlib
import re
import sys

src, dst, bd, poster, label, usage_db, state_dir = sys.argv[1:8]
token_re = re.compile(r"__BD__|__POSTER__")


def replace_tokens(obj):
    if isinstance(obj, str):
        return token_re.sub(lambda m: bd if m.group(0) == "__BD__" else poster, obj)
    if isinstance(obj, list):
        return [replace_tokens(item) for item in obj]
    if isinstance(obj, dict):
        return {k: replace_tokens(v) for k, v in obj.items()}
    return obj


with open(src, "rb") as f:
    data = plistlib.load(f)

data = replace_tokens(data)

if label == "com.ccdm.bd-usage-panel" and usage_db:
    env = data.setdefault("EnvironmentVariables", {})
    env["BD_USAGE_DB"] = usage_db
if label == "com.ccdm.bd-agents-panel" and state_dir:
    env = data.setdefault("EnvironmentVariables", {})
    env["CCDM_STATE_DIR"] = state_dir

with open(dst, "wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML, sort_keys=False)

with open(dst, "rb") as f:
    plistlib.load(f)
PY
    then
      rm -f "$tmp_plist"
      echo "Failed to render LaunchAgent plist for $label." >&2
      JOB_FAIL=1
      continue
    fi

    if ! /usr/bin/plutil -lint "$tmp_plist" >/dev/null 2>&1; then
      rm -f "$tmp_plist"
      echo "Rendered LaunchAgent plist failed validation for $label." >&2
      JOB_FAIL=1
      continue
    fi
    chmod 0644 "$tmp_plist"

    dst_plist="$AGENTS/$label.plist"
    unchanged=0
    if [ -f "$dst_plist" ] && cmp -s "$tmp_plist" "$dst_plist"; then
      unchanged=1
    fi

    if [ "$DRY_RUN" = 1 ]; then
      if [ "$unchanged" = 0 ]; then
        mv -f "$tmp_plist" "$dst_plist"
      else
        rm -f "$tmp_plist"
      fi
      echo "Dry run: skipped launchctl for $label."
      retire_legacy_job "$suffix"
    elif [ "$unchanged" = 1 ] && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
      rm -f "$tmp_plist"
      echo "Background job $label already up to date and running."
      retire_legacy_job "$suffix"
    else
      backup_plist=""
      if [ -f "$dst_plist" ]; then
        backup_plist="$(mktemp "$AGENTS/.${label}.bak.XXXXXX")"
        cp -p "$dst_plist" "$backup_plist"
      fi
      if [ "$unchanged" = 0 ]; then
        mv -f "$tmp_plist" "$dst_plist"
      else
        rm -f "$tmp_plist"
      fi
      if bootstrap_job "$label" "$dst_plist"; then
        echo "Started background job $label."
        [ -n "$backup_plist" ] && rm -f "$backup_plist"
        retire_legacy_job "$suffix"
      else
        if [ -n "$backup_plist" ]; then
          mv -f "$backup_plist" "$dst_plist"
          bootstrap_job "$label" "$dst_plist" || true
          echo "Could not start background job $label (launchctl bootstrap kept failing); restored previous plist." >&2
        else
          echo "Could not start background job $label (launchctl bootstrap kept failing). Re-run ./install.sh, or log out and in." >&2
        fi
        JOB_FAIL=1
      fi
    fi
  done
fi

# Registering new plugins: BetterDiscord only reads these files at startup, so edit them only while Discord is closed.
# Never change existing theme or plugin switches, and never touch themes.json once it exists.
if [ "${BD_ASSUME_DISCORD_CLOSED:-0}" != "1" ] && pgrep -xq Discord; then
  echo "Discord is running: enable any new plugins yourself in Settings > BetterDiscord > Plugins."
else
  /usr/bin/python3 -I - "$BD/data/stable" <<'PY'
import json
import os
import sys
import tempfile

d = sys.argv[1]
os.makedirs(d, exist_ok=True)


def write_json_atomic(path, payload):
    fd, tmp_path = tempfile.mkstemp(prefix=".bd-config-", suffix=".tmp", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=4)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


themes_path = os.path.join(d, "themes.json")
if not os.path.exists(themes_path):
    write_json_atomic(themes_path, {"Frosted Glass": True})

plugins_path = os.path.join(d, "plugins.json")
plugin_keys = [
    "ControlsPanel", "UsagePanel", "HealthPanel", "ChannelPanes",
    "PinnedChannels", "PromptPad", "AgentsPanel", "ReplyReader",
]
existed = os.path.exists(plugins_path)
try:
    with open(plugins_path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        data = {}
except (OSError, ValueError):
    data = {}

changed = not existed
for k in plugin_keys:
    if k not in data:
        data[k] = False
        changed = True

if changed:
    write_json_atomic(plugins_path, data)
    print("Registered missing plugins (switched off by default). Existing switches were left unchanged.")
else:
    print("Existing theme and plugin switches left unchanged.")
PY
fi

[ "$JOB_FAIL" = 0 ] || exit 1
