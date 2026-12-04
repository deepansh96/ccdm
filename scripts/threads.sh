#!/bin/sh
# Usage: ./scripts/threads.sh create <project> <name> [--provider claude|codex|gemini]
#          [--account <alias>] [--model <model>] [--effort <effort>] [message…]
# Creates a Thread Conversation through the running Thread Supervisor's
# private control socket, as `/thread` does in a project channel, with
# requester `root`. With a message the session starts at once, the message
# as its starter. Prints the created thread as JSON.
#        ./scripts/threads.sh list [<project>]
# Prints each bound thread's project, name, id, provider/model, state (with
# its stop or close reason) and idle time.
#        ./scripts/threads.sh stop|park|restart|close [<project>] <name|link|id>
# Finds the thread through scripts/conversation-resolver.js, then stops its
# session as `stopped/operator`, or runs its `/park`, `/restart` or `/close` as the
# owner would in the thread.
# Exits 2 when nothing was done for bad usage, a bad flag or setting, or a
# thread the resolver cannot name, and 1 when no supervisor answers.
# `create` also reads its message from stdin (--message-stdin) or from a
# UTF-8 file (--message-file <path>), given among the flags.
# The commands themselves are scripts/thread_supervisor/threads_cli.py.
exec "$(cd "$(dirname "$0")" && pwd)/ccdm" threads "$@"
