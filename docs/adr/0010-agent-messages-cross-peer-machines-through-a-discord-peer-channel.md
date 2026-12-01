# Agent Messages Cross Peer Machines through a Discord Peer Channel

Agent Messages between two machines' CCDM stacks are carried through one private Discord channel, the Peer Channel, which both machines' root bots can use and only the two Routers read. This amends ADR 0006: the machines stay separate stacks with their own bot, Router, registry and ledger, and the Peer Channel is the one thing they share. We chose Discord as the carrier because both bots are already in the same server, so the link needs no new network path, no extra service and no software installed by an administrator, and every cross-machine message stays readable by the owner in one place.

Each Router acts on a Peer Channel message only when the other machine's root bot wrote it, identified by the Discord user ID recorded in the registry. Both machines must permit each direction: an Agent Message Grant on the sending machine and an Agent Message Accept on the receiving one. A target on another machine is always named with that machine's label, so a local send can never become a cross-machine one by accident.

## Considered Options

- **A peer service on each machine over a private network (the peer link of #261):** not chosen for Agent Messages. It needs Tailscale installed on both machines, pinned certificates and a new daemon, and it is deferred behind the shared root channel (#260). It remains the plan for cross-machine status and lifecycle, which the Peer Channel does not provide.
- **Reusing the shared root channel of #260:** rejected. That channel is not built, and Router-to-Router messages would sit between the owner's own commands to the two roots.
- **Letting each bot into the other machine's project channels and posting straight into the target conversation:** rejected. It ends the rule from ADR 0006 that each bot is scoped to its own category.
- **A shared secret on top of the bot identity:** rejected. Anything on a machine that could read the secret can already read that machine's bot token, so it adds a second thing to keep in step and no protection.
- **Permission on the sending machine only:** rejected. One grant made on a compromised or misled machine would open every project on the other. With both sides opting in, each machine keeps the last word over what runs on it, which is also the rule set for the peer link in #261.
- **Failing at once when the other machine is asleep, as local Agent Messages do for a stopped session:** rejected. A sleeping laptop is the normal case, and the sender has already said how long it will wait.

## Consequences

- The ingress rule that bot messages never reach a session stays. The Router gains one narrow path: messages from a recorded Peer Machine's root bot in the Peer Channel, handled inside the Router only.
- A request for a machine that is asleep stays open until its own expiry. A Router that comes back reads the Peer Channel for what has not expired, so the Peer Channel's history is part of delivery, not only an audit record.
- Expiry across machines is judged by Discord's message timestamps, because the two machines' clocks can differ.
- The full text of every cross-machine Agent Message is posted in the Peer Channel. The channel must stay private to the owner and the two bots.
- Each Router keeps its own ledger for its half of an exchange; there is no shared record.
- Neither machine learns which sessions are live on the other. A refusal from the receiving machine reaches the sender later as a failure notice, after the send has already returned its request ID.
- A file path in an Agent Message means nothing on the other machine. Cross-machine Agent Messages are text only in practice as well as in rule.
- The registry gains the machine's own label and the Peer Machines it knows, which the peer link of #261 would also need.
- Windows `scripts/ccdm setup` changes its default `machine.label` from `Windows` to `win` and accepts only valid Peer Machine labels (`^[a-z0-9][a-z0-9-]{0,31}$`). The old free-text label clashes with `machine.label`, which is now this machine's Peer Machine label and must match that rule once any peer setting exists. A Windows install set up before this change still loads and routes normally without rewriting `registry.json` while no peer settings are configured (`router status` and `scripts/ccdm peer list` report no peer label with a hint); `scripts/ccdm peer channel`, `scripts/ccdm peer add`, and peer `scripts/ccdm agent-messages allow`/`accept` refuse and name `scripts/ccdm peer label <label>`, which upgrades `machine.label` in place while keeping `machine.id`.
