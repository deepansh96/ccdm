# CCDM

CCDM manages Discord-connected coding-agent sessions through one root bot and a local **Router** that scopes each session to its project channel, and starting or stopping their local runtimes.

## Language

**Project Conversation**:
An ongoing exchange with a project's coding agent, whether served by Claude or Codex: either the project channel's **Channel Conversation** or one of its **Thread Conversations**. Root channels are excluded.
_Avoid_: message thread, agent session when referring to the conversation

**Channel Conversation**:
The **Project Conversation** held directly in a registered project channel. Each project channel has at most one.
_Avoid_: main thread, project session

**Thread Conversation**:
A **Project Conversation** held in one public Discord thread under a registered project channel, with its own agent conversation and optional provider, account, model, and effort overrides. It is independent of its channel's **Channel Conversation** and of sibling threads.
_Avoid_: sub-session, child channel, Codex thread

**Thread Supervisor**:
The single CCDM service, separate from the **Router**, that turns thread events from the Router into **Thread Conversation** lifecycle: start, stop, resume, close, and the live-session cap. It holds no Discord credential.
_Avoid_: thread hub, thread listener, thread host

**Conversation Reminder**:
A standalone emoji message that draws attention to an open **Project Conversation** awaiting the CCDM owner's reply, recurring without an @mention after one hour, then 2, 4, 6 … up to 24 hours between ignored reminders. Reading the channel does not acknowledge the reminder or reset its timing.
_Avoid_: mark unread, read receipt

**Conversation Reply**:
An acknowledgment by the CCDM owner in an open **Project Conversation**, including text, voice messages, attachments, emoji reactions, and management commands. It clears the current reminder and pauses reminders until the agent next finishes its turn or asks for input; guest activity does not count.
_Avoid_: read receipt, channel view

**Closed Conversation**:
A **Project Conversation** whose reminders the CCDM owner has ended with `/close`, independently of whether its coding agent is running. A **Thread Conversation** is closed only when the owner sends `/close` in it or root closes it, which also archives its thread and stops its session; any other archive, including Discord's inactivity auto-archive and an archive made by hand, is reverted and leaves the conversation open. Only a new normal message from the owner reopens it; bot or guest activity does not.
_Avoid_: stopped session, archived channel

**End-to-End Test Suite**:
Tests that execute CCDM's real command and bridge surfaces across realistic workflows, while replacing external services with local fakes by default.
_Avoid_: unit coverage, atomic tests, coverage target

**Live Smoke Suite**:
An opt-in set of E2E tests that touches real Discord, Claude, Codex, tmux, and user credentials.
_Avoid_: default CI tests, required tests

**Local Fake**:
A test-controlled substitute for an external service such as Discord, Claude, Codex, or Anthropic OAuth APIs.
_Avoid_: mock when referring to the whole service boundary

**Executable Surface**:
A CCDM command, script, or bridge process that exists as runnable code in this repository.
_Avoid_: root-agent intent, conversational command

**Root-Agent Conversation**:
The Discord interaction where a language-model operator interprets CCDM instructions and performs management actions.
_Avoid_: command handler, deterministic API

**Instruction-Only Workflow**:
A CCDM behavior documented for the root agent but not yet implemented as reusable executable code.
_Avoid_: tested command, script behavior

**Phase-One Workflow Matrix**:
The first comprehensive E2E scope covering CCDM's existing executable setup, session lifecycle, Codex bridge, Discord MCP, usage, nickname, and restart surfaces.
_Avoid_: full product coverage, root-agent instruction coverage

**Harness**:
The Node-based E2E test system that runs CCDM executable surfaces in controlled temporary workspaces.
_Avoid_: unit test framework, coverage tool

**Fixture Binary**:
A test-controlled executable placed earlier on `PATH` to simulate a system tool such as `tmux`, `claude`, `codex`, `security`, or `curl`.
_Avoid_: service fake

**Contract-Checking Fake**:
A stateful local fake that validates requests and records observable side effects at an external service boundary.
_Avoid_: canned stub, happy-path mock

**Test Workspace**:
A temporary isolated repo and home directory used by an E2E run.
_Avoid_: developer checkout, real home directory

**Live Gate**:
An explicit opt-in environment setting that allows tests to use real credentials or external services.
_Avoid_: default test switch, CI default

**Default CI Suite**:
The local-fake E2E suite that must run automatically for ordinary pushes and pull requests.
_Avoid_: live smoke, manual validation

**Feature Regression**:
E2E coverage for behavior that is already implemented and intended to remain stable.
_Avoid_: speculative feature test, future behavior

**Extraction Follow-Up**:
A separate issue to turn an instruction-only root-agent workflow into executable code that deterministic E2E can cover later.
_Avoid_: phase-one requirement

**Black-Box Harness**:
An E2E harness that tests current executable behavior without requiring production-code changes.
_Avoid_: testability refactor, code extraction

**Process-Level Interception**:
Testing current executables by controlling environment, `PATH`, `HOME`, working directories, and child-process dependencies from outside the production code.
_Avoid_: production test hook, source patch

**E2E Deliverable**:
A runnable test harness, scenario suite, CI integration, and contributor documentation for CCDM's executable workflows.
_Avoid_: tests only, undocumented harness

**Default Acceptance Bar**:
The minimum pass/fail standard for the local-fake E2E suite to be considered complete.
_Avoid_: coverage percentage, unit-test count

**Codex Account**:
An authenticated Codex identity that CCDM can use to start Codex sessions.
_Avoid_: Codex Home, `CODEX_HOME`, profile directory

**Codex Account Alias**:
A stable, human-readable name for a **Codex Account**, mapped to one **Codex Home**.
_Avoid_: home path, account folder

**Codex Home**:
The local directory that contains one Codex configuration, credentials, cache, and sessions.
_Avoid_: Codex Account, Codex Account Alias

**Default Codex Account**:
The **Codex Account Alias** used by root and project Codex sessions that do not select another account.
_Avoid_: default Codex Home, shared home

**Legacy Codex Home Override**:
A raw Codex home path retained for compatibility with configurations that predate **Codex Account Aliases**.
_Avoid_: Codex Account Alias, named account

**Usage Stats Poster**:
The scheduled CCDM executable that reports configured Claude and Codex account usage, and the local Antigravity CLI (`agy`) subscription quota when agy is installed, to one Discord channel.
_Avoid_: local poster script, usage daemon

**Router**:
The single local service that holds CCDM's only Discord bot credential, receives every Discord event, delivers each **Project Conversation** message to the session serving that channel, and performs Discord actions on a session's behalf.
_Avoid_: root agent, bot, gateway (when meaning the service)

**Session Scope**:
The one Discord channel or thread a session may read from and act in through the **Router**; the Router rejects any action outside it. A **Thread Conversation**'s scope is its thread only, never the parent channel or sibling threads.
_Avoid_: bot isolation, channel permissions (when meaning router enforcement)

**Project Identity**:
The per-project name under which a project session's messages appear in Discord, distinct from the root bot's own name.
_Avoid_: project bot, bot nickname

**Agent Message**:
A message one **Project Conversation**'s agent sends to another **Project Conversation**, on the same machine or on a **Peer Machine**, through the **Router**. It is either an **Agent Request** or an **Agent Reply**, and it is never an instruction from the CCDM owner.
_Avoid_: relay, cross-channel message, DM

**Agent Request**:
The **Agent Message** that opens an exchange and asks the target **Project Conversation** for one answer.
_Avoid_: owner instruction, command

**Agent Reply**:
The single **Agent Message** that answers an **Agent Request** and ends the exchange.
_Avoid_: Conversation Reply, response

**Agent Message Grant**:
The CCDM owner's one-way permission for every **Project Conversation** of one project to send **Agent Requests** to every **Project Conversation** of a named project, which may be the same project or a project on a **Peer Machine**.
_Avoid_: allowlist entry, link, channel permission

**Agent Message Accept**:
The CCDM owner's one-way permission, held on the receiving machine, for one named project on a **Peer Machine** to send **Agent Requests** to every **Project Conversation** of a named local project.
_Avoid_: inbound grant, trust entry, allowlist entry

**Peer Machine**:
Another machine's complete CCDM stack in the same Discord server, known to this machine by a label and by its root bot's Discord identity.
_Avoid_: remote project, remote machine, node, host

**Peer Channel**:
The private Discord channel through which the **Routers** of **Peer Machines** pass **Agent Messages** to each other. No session reads it.
_Avoid_: relay channel, shared root channel, bridge

**Bot Pool**:
The legacy set of separate Discord bot applications, one assigned per project channel, that the **Router** replaces.
_Avoid_: router, project identity

## Relationships

- The **Router** is the only CCDM component that holds a Discord bot credential; sessions reach Discord only through it within their **Session Scope**.
- A project session posts under its **Project Identity**; root management messages post as the root bot.
- A message that mentions the bot in a project channel belongs to the **Root-Agent Conversation**; every other owner or guest message there belongs to the **Project Conversation**.
- A thread message reaches only its **Thread Conversation**, never the **Channel Conversation** or sibling threads.
- A **Thread Conversation** posts under its project's **Project Identity**, named for the thread's own provider.
- The **Thread Supervisor** reaches Discord only through the **Router**, like every session.
- An **Agent Message** leaves **Session Scope** unchanged: neither side may read from or act in the other's **Project Conversation**.
- An exchange is one **Agent Request** and at most one **Agent Reply**; an **Agent Reply** never opens another exchange.
- Both a Channel Conversation and a Thread Conversation may send and receive **Agent Messages**; the **Root-Agent Conversation** does neither.
- An **Agent Message** appears in the sending conversation under the sender's **Project Identity** and in the receiving conversation as a root-bot post that names the sender.
- An **Agent Request** needs an **Agent Message Grant** from the sender's project to the target's project; an **Agent Reply** needs none, because the open **Agent Request** is its permission.
- An **Agent Message Grant** is the only thing that lets an **Agent Request** through on one machine; no approval by the CCDM owner is asked per request.
- An **Agent Request** to a project on a **Peer Machine** needs both an **Agent Message Grant** on the sending machine and an **Agent Message Accept** on the receiving machine; an **Agent Reply** still needs neither.
- **Agent Messages** between **Peer Machines** travel only through the **Peer Channel**, and each **Router** acts only on what the other machine's root bot posted there.
- **Session Scope** stops at the machine: no session reads the **Peer Channel**, and neither machine's bot gains access to the other machine's **Project Conversations**.
- An **Agent Request** reaches only a **Project Conversation** whose session is live; it never starts a session and never reopens a **Closed Conversation**.
- An **Agent Request** for a **Peer Machine** that is asleep or off waits for that machine until the request expires; once the machine is reachable, the live-session rule applies.
- An **Agent Message** is never a **Conversation Reply** and never triggers a **Conversation Reminder**.
- The **Bot Pool** exists only until every project has migrated to the **Router**.
- The **End-to-End Test Suite** uses **Local Fakes** by default.
- The **Live Smoke Suite** verifies a narrow subset of workflows against real external services.
- The **End-to-End Test Suite** drives **Executable Surfaces** directly by default.
- A **Root-Agent Conversation** is covered by the **Live Smoke Suite**, not the default deterministic E2E suite.
- **Instruction-Only Workflows** are outside the first E2E phase until they are extracted into **Executable Surfaces**.
- The **Phase-One Workflow Matrix** defines comprehensive coverage for current **Executable Surfaces**.
- The **Harness** uses `node:test` and **Fixture Binaries** to run executable workflows without depending on host tools or credentials.
- **Local Fakes** should be **Contract-Checking Fakes** when the external boundary has meaningful protocol or state.
- Default E2E runs use a **Test Workspace** and never read or write real CCDM state, Claude/Codex state, tmux sessions, keychain entries, or Discord credentials.
- A **Live Gate** is required before any **Live Smoke Suite** test may use real external services.
- The **Default CI Suite** runs the full local-fake E2E suite without real external services.
- A **Codex Account Alias** maps one stable name to one **Codex Home**.
- The **Default Codex Account** supplies the account for Codex sessions without a project override.
- A **Legacy Codex Home Override** selects a raw path and is mutually exclusive with a named selector at the same configuration scope.
- The **Usage Stats Poster** discovers Codex usage from configured **Codex Account Aliases** and deduplicates aliases that share one **Codex Home**.
- The **Live Smoke Suite** stays narrow and checks only real-boundary drift such as Discord visibility, one session round trip, attachments, and cleanup.
- A **Feature Regression** belongs in the suite only after the feature exists.
- **Instruction-Only Workflows** should become **Extraction Follow-Ups**, not hidden scope inside the E2E suite issue.
- The initial E2E suite is a **Black-Box Harness** and must not require production-code refactors.
- A **Black-Box Harness** uses **Process-Level Interception** to replace host tools and isolate state.
- The E2E initiative must produce an **E2E Deliverable**, not only test files.
- The **Default Acceptance Bar** requires isolated execution, phase-one workflow coverage, readable diagnostics, CI execution, and live-smoke skipping unless gated.

## Example Dialogue

> **Dev:** "Should the E2E tests create real Discord bots every run?"
> **Domain expert:** "No. The **End-to-End Test Suite** should run against **Local Fakes** by default; only the **Live Smoke Suite** may touch real Discord."

> **Dev:** "Should the default suite message the root bot and wait for the agent to decide what to do?"
> **Domain expert:** "No. It should drive the **Executable Surfaces** directly; **Root-Agent Conversation** belongs in the opt-in smoke path."

> **Dev:** "Should phase one test register and pool-add exactly as written in `CLAUDE.md`?"
> **Domain expert:** "Only where those behaviors exist as **Executable Surfaces**. **Instruction-Only Workflows** need extraction before deterministic E2E can cover them."

> **Dev:** "What does comprehensive mean before register and pool-add are extracted?"
> **Domain expert:** "It means the **Phase-One Workflow Matrix** fully exercises setup, session lifecycle, bridge, MCP, usage, nickname, and restart behavior that is already executable."

> **Dev:** "Do we need Jest or Vitest for this?"
> **Domain expert:** "No. The **Harness** can use `node:test`; the important pieces are temporary workspaces, fake services, and **Fixture Binaries**."

> **Dev:** "Can the fake Discord API just return 200 for everything?"
> **Domain expert:** "No. It should be a **Contract-Checking Fake** that records messages, uploads, reactions, permission changes, and rejects malformed requests."

> **Dev:** "Can default E2E tests use my real `~/.claude` and `registry.json`?"
> **Domain expert:** "No. They must run in a **Test Workspace**. Real credentials and state require a **Live Gate**."

> **Dev:** "Should GitHub Actions run the live Discord smoke tests on every PR?"
> **Domain expert:** "No. The **Default CI Suite** runs local-fake E2E. Live Discord checks require a **Live Gate**."

> **Dev:** "Should live smoke repeat every local-fake scenario?"
> **Domain expert:** "No. The **Live Smoke Suite** should stay narrow and catch integration drift at real boundaries."

> **Dev:** "Should issue #2 be an acceptance criterion for this E2E suite?"
> **Domain expert:** "No. That behavior is not built yet, so it is not a **Feature Regression** for this suite."

> **Dev:** "Should the E2E suite implement register, deregister, pool, polls, and context report command modules first?"
> **Domain expert:** "No. Those should be **Extraction Follow-Ups** where they are still **Instruction-Only Workflows**."

> **Dev:** "Can the E2E issue change `codex-bridge.js` or the shell scripts to add test hooks?"
> **Domain expert:** "No. The initial scope is a **Black-Box Harness** around current executable behavior."

> **Dev:** "How do tests handle hardcoded commands and endpoints without production hooks?"
> **Domain expert:** "Use **Process-Level Interception** where possible and explicitly document any hardcoded-boundary coverage that must wait for live smoke or future extraction."

> **Dev:** "Is it enough to add test files?"
> **Domain expert:** "No. The result should be an **E2E Deliverable** with run scripts, CI, and documentation for extending the harness."

> **Dev:** "How do we know the default E2E suite is done?"
> **Domain expert:** "It meets the **Default Acceptance Bar**: isolated local-fake execution, phase-one workflow coverage, diagnostics, CI, and gated live smoke."

## Flagged Ambiguities

- "End-to-end" could mean real third-party services for every run or real CCDM workflows with fake external boundaries. Resolved: default E2E uses real CCDM scripts and bridges with **Local Fakes**, while **Live Smoke Suite** is opt-in.
- "Command" could mean an executable script or a natural-language Discord request handled by the root agent. Resolved: default E2E targets **Executable Surfaces**; conversational behavior is smoke-tested.
- "Comprehensive" could imply covering every documented root-agent instruction immediately. Resolved: phase one comprehensively covers current **Executable Surfaces** and tracks **Instruction-Only Workflows** as future extraction work.
- "Black-box" does not mean every external boundary can be fully faked without source hooks. Resolved: use **Process-Level Interception** where possible and document hardcoded-boundary limitations explicitly.
- "Remote" could mean a project whose path is `remote:` (a VM session listed in this machine's registry) or the owner's other laptop. Resolved: the other laptop is a **Peer Machine** with its own registry and **Router**; a `remote:` project is not one and takes no part in **Agent Messages**.
- "Relay" could mean an **Agent Message** itself or the channel that carries it between machines. Resolved: the channel is the **Peer Channel**, and "relay" names neither.
