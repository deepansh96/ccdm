---
name: setup-peer-machines
description: Set up Peer Machine labels, Peer Channel, and peer bot IDs on both machines with `scripts/ccdm peer`.
triggers:
  - "setup peer"
  - "peer machine"
  - "peer channel"
  - "scripts/ccdm peer"
  - "peer label"
  - "peer add"
  - "peer remove"
edges:
  - target: patterns/root-commands.md
    condition: for root's full everyday command list
  - target: patterns/manage-agent-message-grants.md
    condition: for managing Agent Message Grants once peer setup is in place
  - target: context/discord-security.md
    condition: before changing Peer Channel trust or Session Scope rules
last_updated: 2026-12-01
---

# Setup Peer Machines

## Context
Each Peer Machine runs its own CCDM stack (its own root bot, Router, `registry.json`, and ledger) in the same Discord server (ADR 0006, ADR 0010). The two Routers exchange cross-machine Agent Messages through one shared private **Peer Channel** that no session, observer, or Thread Supervisor reads.

Only root manages Peer Machine settings (`machine.label`, `peer_channel_id`, `peers`), using `scripts/ccdm peer` from the CCDM checkout (the same commands work on macOS and Windows). Never hand-edit `registry.json`, and project sessions never edit peer settings. Every write holds the shared registry lock and hot-reloads in the running Router without restarting the Router or any session.

The Peer Channel is created and permissioned once by hand in Discord; never create it or PATCH its permissions from a script.

## Steps

### 1. Create and permission the Peer Channel by hand (once)
1. In Discord, create one private text channel for the Peer Channel (separate from every root channel and project channel).
2. Deny `@everyone` **View Channel**.
3. Grant both machines' root bots **View Channel**, **Send Messages**, **Read Message History**, and **Add Reactions** on that channel.
4. Copy the Peer Channel's Discord channel ID and each machine's root bot Discord user ID (Discord Developer Mode → Copy ID).

### 2. Configure machine A (for example `mac`)
Run the three setup commands in order (`label`, `channel`, `add`):

```sh
scripts/ccdm peer label mac
scripts/ccdm peer channel <peer_channel_id>
scripts/ccdm peer add win <win_bot_user_id>
```

Confirm with `scripts/ccdm peer list` (or `scripts/ccdm peer list --json`) and `node scripts/router.js status` that the Router hot-reloaded the label, channel, and peer with no `registry_error`.

### 3. Configure machine B (for example `win`)
Run the same three commands on the other machine with its own label, the same Peer Channel ID, and machine A's root bot user ID:

```sh
scripts/ccdm peer label win
scripts/ccdm peer channel <peer_channel_id>
scripts/ccdm peer add mac <mac_bot_user_id>
```

Confirm on machine B with `scripts/ccdm peer list` and `node scripts/router.js status`. Both machines are now configured to recognize each other's root bot in the Peer Channel.

### Removing a peer
1. Run `scripts/ccdm peer remove <label>`.
2. If any project still has Agent Message Grants (`agent_message_targets`) or Agent Message Accepts (`agent_message_accepts`) naming `<label>:`, the command prints every stale entry while leaving `registry.json`'s grants/accepts untouched so you can clean them up deliberately.
3. Removing a label that is not recorded exits 0 and says there is nothing to remove.

## Gotchas
- An existing Windows install whose `registry.json` still holds a legacy `machine.label` (such as `"Windows"` or `"Studio PC"`) keeps running normally with no peer settings (`router status` and `scripts/ccdm peer list` show no peer label with a hint to run `scripts/ccdm peer label <label>` before setting up a peer). `scripts/ccdm peer channel`, `scripts/ccdm peer add`, and peer `scripts/ccdm agent-messages allow`/`accept` refuse until `scripts/ccdm peer label <label>` updates it in place (preserving `machine.id`).
- `scripts/ccdm peer add` requires both `machine.label` and `peer_channel_id` to be set first; running `add` before `label` or `channel` exits 1, names what is missing, and leaves `registry.json` unchanged.
- Labels must match `^[a-z0-9][a-z0-9-]{0,31}$`. A peer label cannot equal this machine's own label, and `scripts/ccdm peer label` refuses a label already used by a peer.
- Bot user IDs and channel IDs must be Discord IDs (digits only). A Peer Channel cannot reuse a project channel or a root channel, and two peers cannot share the same `bot_user_id`.
- Repeating `label`, `channel`, or `add` with the same values is a no-op and exits 0.
- Extra keys inside `machine` or a peer entry (reserved for future peer-link fields) are preserved across updates.

## Verify
- [ ] `scripts/ccdm peer list` on both machines shows each machine's own label, the shared Peer Channel ID, and the other machine's label and root bot user ID.
- [ ] `node scripts/router.js status` on both machines shows the `peer:` block with `registry_error` absent, no `ignored (own bot)` warning, no missing Peer Channel permission (`ViewChannel`, `SendMessages`, `ReadMessageHistory`, `AddReactions`), and no `@everyone` visibility warning.
- [ ] No Router or session restart was required.

## Debug
- If `peer add` fails naming a missing label or Peer Channel, run `scripts/ccdm peer label <label>` and `scripts/ccdm peer channel <channel_id>` first.
- If `router status` marks a peer as `ignored (own bot)`, you recorded this machine's own root bot user ID instead of the other machine's; fix it with `scripts/ccdm peer add <label> <other_bot_user_id>`.
- If a write reports `registry.json is locked (held by pid …)`, wait for the concurrent registry writer to finish and retry.

## Update Scaffold
- [ ] Update `.mex/ROUTER.md`, `.mex/patterns/root-commands.md`, `AGENTS.md`, and `CLAUDE.md.example` if `scripts/ccdm peer` verbs or rules change.
