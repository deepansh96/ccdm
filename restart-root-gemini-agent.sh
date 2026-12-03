#!/bin/sh
# Restart the root agent as a Gemini bridge in root mode: ./restart-root-gemini-agent.sh [channel_id]
# The command is `ccdm restart-root --provider gemini`, in scripts/ccdmlib/cli/restart_root.py.
exec "$(cd "$(dirname "$0")" && pwd)/scripts/ccdm" restart-root --provider gemini "$@"
