---
name: agents
description: Always-loaded project anchor for CCDM.
last_updated: 2026-12-05
---

# CCDM - Claude Code Discord Manager

## What This Is
CCDM manages isolated Claude Code, Codex and Gemini (Antigravity CLI) Discord sessions for multiple local projects from one root bot.

## Non-Negotiables
- Read `.mex/ROUTER.md` before acting; load only the context and pattern files it routes to.
- Read `CLAUDE.local.md` when present for machine-specific setup and access rules; never copy its contents into tracked files.
- Never expose or commit Discord bot tokens, Codex credentials, Claude credentials, or `registry.json` secrets.
- The Router, Thread Supervisor and every session run from this checkout, so it stays clean on `main`. Change tracked code on a branch in a worktree and land it through a PR; never leave uncommitted edits here, and never restart a service to load them.
- Treat a channel-scoped Discord MCP restriction as the transport boundary for user-visible messages and message tools, not as a ban on explicitly requested root-management work. For authorized registration, deregistration, channel/category creation, webhook, role, permission, or invite tasks, use the documented CCDM scripts/workflow and the root bot's authenticated Discord REST API when required; never use another Discord MCP, broaden the requested targets, or expose credentials. A missing MCP administration tool is not by itself a blocker for these workflows.
- One session serves one project channel, enforced by the Router; stop existing listeners before starting replacements.
- Agent Message Grants (`agent_message_targets`) and Agent Message Accepts (`agent_message_accepts`) are never edited by project sessions and never hand-edited in `registry.json`; only root manages them with `scripts/ccdm agent-messages allow|accept|revoke|list`.
- Peer Machine settings (`machine.label`, `peers`, `peer_channel_id`) are never edited by project sessions and never hand-edited in `registry.json`; only root manages them with `scripts/ccdm peer label|channel|add|remove|list`. The Peer Channel is created and permissioned once by hand; never create it or PATCH its permissions from a script.
- When a restart request comes from or names a registered project channel, restart that project's isolated session; restart the root agent only when the user explicitly asks to restart root.
- Thread Conversations are independent of their channel: "restart <project>" and `scripts/ccdm stop-session <project>` act on the channel's session only, unless the request names its threads (`--threads` for threads only, `--all` for both). To restart one thread:
  - macOS: `scripts/threads.sh restart <name|link>`.
  - Windows: `scripts/ccdm threads restart <name|link>`.
- Root's thread permissions, Create Public Threads, Send Messages in Threads and Manage Threads (plus the optional guild View Audit Log, useful for logging who archived a thread), are granted once by hand; never PATCH them from a script. `router status` reports any that are missing.
- A Thread Conversation stays unarchived until `/close` or the operator's thread `close` command: the Thread Supervisor reverts every other archive. Its turn status is root's reaction on the latest input (⏳ working, then ✅ answered or ⚠️ failed), never a post; no ⏳ outlives a stop, crash or `/close`.
- Launch sessions only through `scripts/ccdm` (`start-session`, `start-codex-session`, `start-gemini-session`, `restart-session`, `session new`). It starts each session the right way for the OS: tmux on macOS, `ccdm-host` on Windows. Never start `claude`, the bridge, tmux or `ccdm-host` sessions by hand.
- macOS: tmux launches pass `DISABLE_AUTO_UPDATE=true DISABLE_UPDATE_PROMPT=true` to the interactive zsh, because an interactive prompt in `~/.zshrc` (oh-my-zsh's update check) blocks the launch until its boot timeout and no session ever starts.
- To restart yourself, run `scripts/ccdm restart-root`; it detaches itself, so never use `nohup` or a background `&`.
- Send free text (a login code, a message) to a session with `scripts/ccdm session send <name> --stdin` or `--file <path>`, never as a command argument.
- Project Codex conversations can resume across homes/accounts: copy the verified rollout into the target home's matching `sessions/` path, then start with `--resume <thread_uuid>`.
- Follow `.mex/context/session-management.md` for the stop/copy/account-switch sequence; retain the source rollout, never overwrite a target rollout, and never copy credentials.
- Whenever a new account home is created for any provider (Claude, Codex, or Gemini), symlink the user's machine-wide global `AGENTS.md` (outside any repo checkout — never this repository's `AGENTS.md`/`CLAUDE.md`; check `CLAUDE.local.md` or an existing default home's symlink target, and never overwrite an existing canonical file) into the new home: `<claude_home>/CLAUDE.md`, `<codex_home>/AGENTS.md` (after `scripts/setup-codex-*.py`, which refuses pre-existing homes), and `<gemini_home>/.gemini/AGENTS.md` (on Windows, use a symlink or hard link for extra Claude/Codex homes; Windows runs Gemini only under the user's own home). Never copy or expose credentials when linking instructions.

## Commands
- Test: `npm test`
- All commands: `scripts/ccdm --help` (run in the Bash tool on both macOS and Windows)
- List: `scripts/ccdm list`; one project: `scripts/ccdm status <project>`
- Start: `scripts/ccdm start-session <project>` (Claude), `scripts/ccdm start-codex-session <project>` (Codex) or `scripts/ccdm start-gemini-session <project>` (Gemini)
- Stop: `scripts/ccdm stop-session <project>`
- Restart: `scripts/ccdm restart-session <project>`
- Root's command list with triggers: `.mex/patterns/root-commands.md`
- Mex check: `npx mex-agent check`

## Navigation
Read `.mex/ROUTER.md` at the start of every session. After meaningful work, follow its GROW checklist. Update only scaffold files whose facts, state, or recurring workflow changed, then run `npx mex-agent check` after scaffold edits.
