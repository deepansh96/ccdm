---
name: manage-agent-message-grants
description: Allow, accept, revoke, or list one-way Agent Message Grants and peer Agent Message Accepts.
triggers:
  - "agent message grant"
  - "agent message accept"
  - "allow agent messages"
  - "accept agent messages"
  - "revoke agent messages"
  - "list agent message grants"
  - "agent_message_targets"
  - "agent_message_accepts"
edges:
  - target: context/discord-security.md
    condition: before changing Agent Message Grants, Accepts, or Session Scope rules
  - target: patterns/setup-peer-machines.md
    condition: when setting up or removing a Peer Machine label referenced by grants or accepts
  - target: patterns/register-project.md
    condition: when registering or deregistering a project that may have stale grants
  - target: patterns/root-commands.md
    condition: for root's full everyday command list
last_updated: 2026-12-06
---

# Manage Agent Message Grants And Accepts

## Context
An Agent Message Grant (`projects.<from>.agent_message_targets` in `registry.json`) is the owner's one-way permission for every Project Conversation of `<from>` (its Channel Conversation and Thread Conversations) to send Agent Requests to every Project Conversation of `<to>` (local `<project>` or Peer Machine `<label>:<project>`). Same-project messaging needs a self-grant (`<from>` and `<to>` equal).

An Agent Message Accept (`projects.<local_project>.agent_message_accepts` in `registry.json`) is the owner's one-way permission, held on the receiving machine, for a named project on a recorded Peer Machine (`<label>:<project>`) to send Agent Requests to `<local_project>`. Cross-machine requests require both a Grant on the sending machine and an Accept on the receiving machine; replies need neither. Grants and Accepts never expand Session Scope and never apply to `root` or `remote:` projects.

Project sessions never edit Grants or Accepts, and root never hand-edits `agent_message_targets` or `agent_message_accepts` in `registry.json`. Run `scripts/ccdm agent-messages` with the Bash tool from the CCDM checkout; the command is the same on macOS and Windows and writes through the shared registry lock.

## Steps

### Allow a local or peer direction (Grant)
1. Local target: run `scripts/ccdm agent-messages allow <from> <to>`.
   Peer target: run `scripts/ccdm agent-messages allow <from> <label>:<project>`.
2. For a peer target, `<label>` must be a recorded peer (not this machine's own label) and the pair must be well-formed; the command reminds you that `<label>` must also run `accept`.
3. If `<from>` has guests (`guest_user_ids`), the command prints a warning naming the guest count on stderr and still records the grant. Tell the owner so they know guests in `<from>` can trigger Agent Requests to the target.
4. If a local project is unknown or `remote:`, or the peer label is unknown, equals this machine's label, or the pair is malformed, the command prints `ccdm: …`, exits 1, and leaves `registry.json` unchanged.
5. No Router or session restart is needed: the Router hot-reloads the registry and applies the grant on the next send and `list_agent_targets`.

### Accept a peer direction (Accept)
1. Run `scripts/ccdm agent-messages accept <label>:<project> <local_project>`.
2. `<local_project>` must be registered and not `remote:`, and `<label>` must be a recorded peer (not this machine's own label) with a well-formed pair; otherwise the command prints `ccdm: …`, exits 1, and leaves `registry.json` unchanged.
3. The command states that this machine cannot see the other machine's guests. Tell the owner so they know guests on `<label>` may trigger requests from `<label>:<project>`.
4. An Accept alone gives `<local_project>` no outbound target in `list_agent_targets`.
5. No Router or session restart is needed: the Router hot-reloads the change.

### Revoke a Grant or Accept
1. Remove a local or peer Grant: `scripts/ccdm agent-messages revoke <from> <to>` or `scripts/ccdm agent-messages revoke <from> <label>:<project>`.
2. Remove a peer Accept: `scripts/ccdm agent-messages revoke <label>:<project> <local_project>`.
3. Passing a peer label on both sides (`<label>:<project> <label>:<project>`) prints `ccdm: …`, exits 1, and changes nothing.
4. Revoking one direction leaves the opposite Grant or Accept untouched. Stale entries (deregistered local targets or removed peer labels) can be removed cleanly, and removing an absent entry exits 0 saying there was nothing to remove.
5. No Router or session restart is needed: the Router hot-reloads the change immediately.

### List Grants and Accepts and clean up stale entries
1. Run `scripts/ccdm agent-messages list` (or `scripts/ccdm agent-messages list <project>` to filter both Grants and Accepts involving one project, and add `--json` to include Grants and Accepts in JSON).
2. Grants print as `from -> to`; Accepts print as `from => to (accept)`. When global allow-all policy is enabled, text output starts with a `policy:` summary line. Any entry naming an unregistered local target or an unknown peer label is flagged `(stale)`.
3. Revoke stale entries with `scripts/ccdm agent-messages revoke <from> <stale_target>` (Grant) or `scripts/ccdm agent-messages revoke <stale_peer_source> <local_project>` (Accept).

### Global allow-all policy (`agent_message_policy`)
1. Show current policy: `scripts/ccdm agent-messages policy [--json]`.
2. Toggle local allow-all, peer allow-all, or both:
   - `scripts/ccdm agent-messages policy --local on|off`
   - `scripts/ccdm agent-messages policy --peers on|off`
   - `scripts/ccdm agent-messages policy --all on|off`
3. Local allow-all lets every local non-`remote:` channel and thread message any other local non-`remote:` channel or thread (including same-project channel ↔ thread). Peer allow-all lets local projects send to and accept from any configured Peer Machine (two-sided: each receiving Peer Machine also needs `--peers on` or explicit accepts). Root and `remote:` projects remain excluded.
4. Projects with `guest_user_ids` are not blocked from global allow-all policies: owner turns send immediately, while guest-triggered policy sends pause for owner-only click-to-approve (**✓ Approve** / **✕ Deny**) in Discord.
5. No Router or session restart is needed: the Router hot-reloads `agent_message_policy` immediately.

## Gotchas
- Grants and Accepts are one-way: allowing `alpha` to message `win:beta-win` does not let `win:beta-win` send requests to `alpha`, and accepting `win:beta-win` on `alpha` does not grant `alpha` to send to `win:beta-win` (replies to an open request need neither).
- Deregistering a project or removing a peer does not automatically remove Grants or Accepts naming it. A project or peer later registered under that old name inherits any stale entry left in `registry.json`, so run `scripts/ccdm agent-messages list` and revoke stale entries during cleanup.
- Never hand-edit `agent_message_targets` or `agent_message_accepts` in `registry.json`: concurrent writers (Router webhook updates, session starts/stops, guest updates, peer commands) share the registry lock with `scripts/ccdm agent-messages`.

## Verify
- [ ] `scripts/ccdm agent-messages list` reflects only the intended `from -> to` Grants and `from => to (accept)` Accepts, with no unintended `(stale)` entries.
- [ ] When a sender has guests, or when adding an Accept on a peer, the guest visibility warning/note was relayed to the owner.
- [ ] No Router or session restart was needed for the Router to enforce the updated Grants and Accepts.

## Debug
- If `allow` or `accept` fails with `ccdm: unknown project: …`, check `scripts/ccdm list` for the exact registered project name.
- If `allow` or `accept` fails with `ccdm: unknown peer: …`, check `scripts/ccdm peer list` and record the peer first (`patterns/setup-peer-machines.md`).
- If `allow` or `accept` fails mentioning a `remote:` project, explain that `remote:` projects do not take part in Agent Messages.
- If a newly allowed send still returns `not_granted` or does not appear in `list_agent_targets`, check `node scripts/router.js status` for a registry load error.
- Router refusal codes for `agent_request`, `agent_reply`, and `agent_targets` (see `README.md` under Agent Messages → Refusal codes for when each happens and whether anything is posted): `invalid_args`, `forbidden`, `ledger_unavailable`, `not_granted`, `not_accepted`, `unknown_target`, `ambiguous_target`, `text_too_long`, `request_rate_exceeded`, `open_requests_exceeded`, `depth_exceeded`, `target_closed`, `target_offline`, `unknown_request`, `request_expired`, `already_replied`, `request_failed`.

## Update Scaffold
- [ ] Update `.mex/ROUTER.md`, `.mex/patterns/root-commands.md`, `AGENTS.md`, and `CLAUDE.md.example` if `scripts/ccdm agent-messages` verbs change.
