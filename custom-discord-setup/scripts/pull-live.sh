#!/bin/bash
# Copies the files as they are installed right now back into the repo (the theme is usually edited live).
# Refuses to copy if any candidate file contains personal paths, non-CCDM LaunchAgent labels, or unexpected @author headers.
# Review with `git diff`, then commit.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BD="${BD_DIR:-$HOME/Library/Application Support/BetterDiscord}"

SRCS=(
  "$BD/themes/FrostedGlass.theme.css"
  "$BD/plugins/UsagePanel.plugin.js"
  "$BD/plugins/HealthPanel.plugin.js"
  "$BD/plugins/ControlsPanel.plugin.js"
  "$BD/plugins/ChannelPanes.plugin.js"
  "$BD/plugins/PinnedChannels.plugin.js"
  "$BD/plugins/PromptPad.plugin.js"
  "$BD/plugins/AgentsPanel.plugin.js"
  "$BD/plugins/ReplyReader.plugin.js"
  "$BD/usage-panel/export.py"
  "$BD/usage-panel/health-export.py"
  "$BD/agents-panel/ccdm_state.py"
)
DSTS=(
  "$REPO/theme/"
  "$REPO/"
  "$REPO/health/"
  "$REPO/controls/"
  "$REPO/panes/"
  "$REPO/pins/"
  "$REPO/pad/"
  "$REPO/agents/"
  "$REPO/reader/"
  "$REPO/"
  "$REPO/health/"
  "$REPO/agents/"
)

# Pre-copy sanitization check across all existing candidate files before copying anything.
failed=0
for src in "${SRCS[@]}"; do
  [ -f "$src" ] || continue
  if grep -En '/Users/|/home/|/private/tmp/|Path\.home\(\)[[:space:]]*/[[:space:]]*["'\''][^"'\'']*usage-stats-poster\.py' "$src" >/dev/null 2>&1; then
    echo "Refusing to copy $src: contains hardcoded local path:" >&2
    grep -En '/Users/|/home/|/private/tmp/|Path\.home\(\)[[:space:]]*/[[:space:]]*["'\''][^"'\'']*usage-stats-poster\.py' "$src" >&2 || true
    failed=1
  fi
  if grep -En 'com\.[A-Za-z0-9_-]+\.bd-' "$src" | grep -Ev 'com\.ccdm\.bd-' >/dev/null 2>&1; then
    echo "Refusing to copy $src: contains non-com.ccdm LaunchAgent label:" >&2
    grep -En 'com\.[A-Za-z0-9_-]+\.bd-' "$src" | grep -Ev 'com\.ccdm\.bd-' >&2 || true
    failed=1
  fi
  if grep -En '@author[[:space:]]+' "$src" | grep -Ev '@author[[:space:]]+(CCDM([[:space:]]|$)|Gibbu(#|[[:space:]]|$))' >/dev/null 2>&1; then
    echo "Refusing to copy $src: unexpected @author header (expected CCDM or Gibbu):" >&2
    grep -En '@author[[:space:]]+' "$src" | grep -Ev '@author[[:space:]]+(CCDM([[:space:]]|$)|Gibbu(#|[[:space:]]|$))' >&2 || true
    failed=1
  fi
done

if [ "$failed" != 0 ]; then
  echo "Aborted pull-live.sh: sanitize the live files above before copying into the repo." >&2
  exit 1
fi

for i in "${!SRCS[@]}"; do
  src="${SRCS[$i]}"
  dst="${DSTS[$i]}"
  if [ -f "$src" ]; then
    cp "$src" "$dst"
  fi
done

git -C "$REPO" status --short -- "$REPO"
