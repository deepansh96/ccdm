import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

import { injectDiscordInteraction, injectDiscordMessage, injectDiscordReaction } from "./support/bridge.js";
import {
  PEER_CHANNEL_ID,
  WIN_BOT_ID,
  connectAgentProject,
  createMacAndWinWorkspaces,
  ensureWebhooks,
} from "./support/peer.js";
import {
  OWNER_ID,
  agentMinuteMs,
  createRouterWorkspace,
  killRouter,
  rawRouterSocket,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
  seedThreads,
  startRouter,
  waitFor,
  writeProjectKey,
  writeThreadKey,
} from "./support/router.js";
import { runScript } from "./support/runner.js";
import { readState, updateState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

const require = createRequire(import.meta.url);
const {
  ACCENT_FAILED,
  ACCENT_PENDING,
  ACCENT_REQUEST,
  EPHEMERAL_FLAG,
  IS_COMPONENTS_V2,
  extractMessageText,
} = require("../../scripts/router/agent-messages/record-format.js");
const { formatAgentRequestResult, formatAgentTargets } = require("../../scripts/agent-messages-session.js");

test.afterEach(cleanup);

function runCcdm(workspace, args, extraEnv = {}) {
  return runScript(workspace, "scripts/ccdm", {
    args,
    timeoutMs: 20_000,
    env: extraEnv,
  });
}

function writeRegistry(workspace, updater) {
  const file = path.join(workspace.repoDir, "registry.json");
  const current = JSON.parse(fs.readFileSync(file, "utf8"));
  const next = updater(current) ?? current;
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

async function rawClient(workspace, hello) {
  const socket = await rawRouterSocket(workspace);
  socket.send({ type: "hello", v: 1, ...hello });
  const answer = await waitFor(
    () => socket.frames.find((frame) => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `${hello.role} hello: ${JSON.stringify(socket.frames)}`,
  );
  let requests = 0;
  return {
    ...socket,
    hello: answer,
    get events() { return socket.frames.filter((frame) => frame.type === "event"); },
    async request(op, args = {}, timeoutMs = 5000) {
      const id = `request-${++requests}`;
      socket.send({ type: "request", id, op, args });
      return waitFor(
        () => socket.frames.find((frame) => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(socket.frames)}`,
        timeoutMs,
      );
    },
  };
}

function connectThread(workspace, project, threadId, key, provider = "claude") {
  return rawClient(workspace, {
    role: "thread",
    project,
    thread_id: threadId,
    provider,
    key,
    capabilities: ["agent_messages"],
  });
}

function findMessageById(stateDir, messageId) {
  return (readState(stateDir).fixtures.discord.messages ?? []).find((msg) => msg.id === messageId);
}

function findApprovalCard(stateDir, channelId, requestId) {
  return (readState(stateDir).fixtures.discord.messages ?? []).find(
    (msg) => msg.channelId === channelId
      && !msg.webhookId
      && msg.flags === IS_COMPONENTS_V2
      && extractMessageText(msg).includes(requestId)
      && extractMessageText(msg).includes("Approval"),
  );
}

function approvalButtons(card) {
  const container = card.components?.[0];
  assert.equal(container?.type, 17, `expected Container on approval card ${card.id}`);
  const row = container.components.find((child) => child.type === 1);
  return row ? row.components : [];
}

test("agent-messages policy CLI updates registry cleanly, prints notes, hot-reloads into Router, and invalid policy keeps last good table", async () => {
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    root_channels: ["root-channel"],
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-alpha"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  await routerWithWebhooks(workspace, ["alpha", "beta"]);

  // Default policy is off/off.
  const initialJson = await runCcdm(workspace, ["agent-messages", "policy", "--json"]);
  assert.equal(initialJson.exitCode, 0, initialJson.stderr);
  assert.deepEqual(JSON.parse(initialJson.stdout), { allow_all_local: false, allow_all_peers: false });

  // Combining --all with --local fails cleanly.
  const badFlags = await runCcdm(workspace, ["agent-messages", "policy", "--all", "on", "--local", "off"]);
  assert.notEqual(badFlags.exitCode, 0);
  assert.match(badFlags.stderr, /--all cannot be combined/);

  // Turn --all on: updates registry, prints guest & peer setup notes, shows in list & router status.
  const enableAll = await runCcdm(workspace, ["agent-messages", "policy", "--all", "on"]);
  assert.equal(enableAll.exitCode, 0, enableAll.stderr);
  assert.match(enableAll.stdout, /Updated Agent Message policy: allow_all_local=on, allow_all_peers=on/);
  assert.match(enableAll.stderr, /alpha/);
  assert.match(enableAll.stderr, /owner approval/i);
  assert.match(enableAll.stderr, /Peer Channel/);

  // Idempotent repeat reports unchanged.
  const repeat = await runCcdm(workspace, ["agent-messages", "policy", "--all", "on", "--json"]);
  assert.equal(repeat.exitCode, 0, repeat.stderr);
  assert.deepEqual(JSON.parse(repeat.stdout), { changed: false, allow_all_local: true, allow_all_peers: true });

  // `agent-messages list` prints policy banner in text mode, keeps --json strictly an array.
  const listText = await runCcdm(workspace, ["agent-messages", "list"]);
  assert.equal(listText.exitCode, 0, listText.stderr);
  assert.match(listText.stdout, /policy: allow_all_local=on, allow_all_peers=on/);
  const listJson = await runCcdm(workspace, ["agent-messages", "list", "--json"]);
  assert.equal(listJson.exitCode, 0, listJson.stderr);
  assert.deepEqual(JSON.parse(listJson.stdout), []);

  // Router hot-reloads policy and surfaces it in `router status` (JSON & text).
  const statusAfterOn = await waitFor(async () => {
    const res = await runRouterCli(workspace, ["status", "--json"]);
    if (res.exitCode !== 0) return null;
    const parsed = JSON.parse(res.stdout);
    return parsed.agent_messages?.policy?.allow_all_local ? parsed : null;
  }, () => "router status policy hot-reload");
  assert.deepEqual(statusAfterOn.agent_messages.policy, { allow_all_local: true, allow_all_peers: true });

  const statusText = await runRouterCli(workspace, ["status"]);
  assert.equal(statusText.exitCode, 0, statusText.stderr);
  assert.match(statusText.stdout, /agent message policy: local=on peers=on/);

  // Invalid `agent_message_policy` in registry.json keeps the last good routing table.
  writeRegistry(workspace, (reg) => {
    reg.agent_message_policy = { allow_all_local: "yes", bogus: true };
  });
  // Give the watcher time to process the invalid edit, then verify last good table stays active.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const statusAfterInvalid = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(statusAfterInvalid.exitCode, 0, statusAfterInvalid.stderr);
  assert.deepEqual(JSON.parse(statusAfterInvalid.stdout).agent_messages.policy, {
    allow_all_local: true,
    allow_all_peers: true,
  });

  // Restore valid registry and turn both off: removes agent_message_policy key cleanly.
  writeRegistry(workspace, (reg) => {
    reg.agent_message_policy = { allow_all_local: true, allow_all_peers: true };
  });
  const disableAll = await runCcdm(workspace, ["agent-messages", "policy", "--all", "off"]);
  assert.equal(disableAll.exitCode, 0, disableAll.stderr);
  const savedReg = JSON.parse(fs.readFileSync(path.join(workspace.repoDir, "registry.json"), "utf8"));
  assert.equal("agent_message_policy" in savedReg, false);
});

test("allow_all_local lets every local channel and thread message any other local channel/thread (including thread links) while excluding root and remote", async () => {
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    root_channels: ["root-channel"],
    agent_message_policy: { allow_all_local: true, allow_all_peers: false },
    projects: {
      alpha: { channel_id: "alpha-channel", type: "claude", transport: "router" },
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
      remotebox: { channel_id: "remote-channel", path: "remote:box", type: "claude", transport: "router" },
    },
  });
  seedThreads(workspace, {
    "alpha-thread-1": { type: 11, parentId: "alpha-channel", name: "alpha-work" },
    "beta-thread-1": { type: 11, parentId: "beta-channel", name: "beta-work" },
  });
  writeThreadKey(workspace, "alpha-thread-1", "alpha-thread-key");
  writeThreadKey(workspace, "beta-thread-1", "beta-thread-key");
  await routerWithWebhooks(workspace, ["alpha", "beta"]);

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const beta = await connectAgentProject(workspace, "beta", "beta-key");
  const alphaThread = await connectThread(workspace, "alpha", "alpha-thread-1", "alpha-thread-key", "claude");
  const betaThread = await connectThread(workspace, "beta", "beta-thread-1", "beta-thread-key", "codex");

  // list_agent_targets lists all local non-remote projects with their live threads, never remote or root.
  const targetsRes = await alpha.request("agent_targets");
  assert.equal(targetsRes.ok, true, JSON.stringify(targetsRes));
  const targetNames = targetsRes.result.targets.map((entry) => entry.project);
  assert.deepEqual(targetNames, ["alpha", "beta"]);
  const betaTarget = targetsRes.result.targets.find((entry) => entry.project === "beta");
  assert.equal(betaTarget.channel_live, true);
  assert.deepEqual(betaTarget.threads, [{ id: "beta-thread-1", name: "beta-work" }]);

  // Channel -> other project's thread via Discord link works with zero explicit grants.
  const linkReq = await alpha.request("agent_request", {
    target: "https://discord.com/channels/guild-id/beta-thread-1",
    text: "Ping from alpha channel to beta thread",
    idempotency_key: "mesh-local-1",
  });
  assert.equal(linkReq.ok, true, JSON.stringify(linkReq));
  const deliveredToBetaThread = await waitFor(
    () => betaThread.events.find((event) => event.event === "agent_message" && event.request_id === linkReq.result.request_id),
    () => `beta-thread delivery: ${JSON.stringify(betaThread.events)}`,
  );
  assert.equal(deliveredToBetaThread.text, "Ping from alpha channel to beta thread");

  // Same-project channel -> thread works without self-grant.
  const selfReq = await alpha.request("agent_request", {
    target: "alpha/alpha-thread-1",
    text: "Self-project thread ping",
    idempotency_key: "mesh-local-self",
  });
  assert.equal(selfReq.ok, true, JSON.stringify(selfReq));
  await waitFor(
    () => alphaThread.events.find((event) => event.event === "agent_message" && event.request_id === selfReq.result.request_id),
    () => `alpha-thread delivery: ${JSON.stringify(alphaThread.events)}`,
  );

  // Thread -> other project's channel works.
  const threadToChan = await alphaThread.request("agent_request", {
    target: "beta",
    text: "Ping from alpha thread to beta channel",
    idempotency_key: "mesh-local-2",
  });
  assert.equal(threadToChan.ok, true, JSON.stringify(threadToChan));
  await waitFor(
    () => beta.events.find((event) => event.event === "agent_message" && event.request_id === threadToChan.result.request_id),
    () => `beta channel delivery: ${JSON.stringify(beta.events)}`,
  );

  // root and remote: projects are still refused with not_granted.
  const toRoot = await alpha.request("agent_request", {
    target: "root",
    text: "Should be denied",
    idempotency_key: "mesh-local-root",
  });
  assert.equal(toRoot.ok, false);
  assert.equal(toRoot.error.code, "not_granted");

  const toRemote = await alpha.request("agent_request", {
    target: "remotebox",
    text: "Should be denied",
    idempotency_key: "mesh-local-remote",
  });
  assert.equal(toRemote.ok, false);
  assert.equal(toRemote.error.code, "not_granted");

  // Turning allow_all_local off restores default-deny immediately via hot-reload.
  const off = await runCcdm(workspace, ["agent-messages", "policy", "--local", "off"]);
  assert.equal(off.exitCode, 0, off.stderr);
  await waitFor(async () => {
    const t = await alpha.request("agent_targets");
    return t.ok && t.result.targets.length === 0;
  }, () => "targets empty after policy off");
  const deniedAfterOff = await alpha.request("agent_request", {
    target: "beta",
    text: "Blocked now",
    idempotency_key: "mesh-local-after-off",
  });
  assert.equal(deniedAfterOff.ok, false);
  assert.equal(deniedAfterOff.error.code, "not_granted");
});

test("allow_all_peers enables two-sided cross-machine channel and thread messaging with simple wildcard targets", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: null,
    winAccepts: null,
    macExtra: {
      agent_message_policy: { allow_all_local: true, allow_all_peers: true },
    },
    winExtra: {
      agent_message_policy: { allow_all_local: true, allow_all_peers: true },
    },
  });
  seedThreads(workspaceB, {
    "beta-win-thread": { type: 11, parentId: "beta-win-channel", name: "win-worker" },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  writeThreadKey(workspaceB, "beta-win-thread", "beta-win-thread-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWinThread = await connectThread(workspaceB, "beta-win", "beta-win-thread", "beta-win-thread-key", "codex");

  // list_agent_targets shows local project + win:* wildcard, and formatAgentTargets prints the simple hint.
  const targetsRes = await alpha.request("agent_targets");
  assert.equal(targetsRes.ok, true, JSON.stringify(targetsRes));
  const peerWildcard = targetsRes.result.targets.find((entry) => entry.project === "win:*");
  assert.deepEqual(peerWildcard, { project: "win:*", peer: true, machine: "win", wildcard: true });
  const formatted = formatAgentTargets(targetsRes.result);
  assert.match(formatted, /win:\* \(Peer Machine — any project; specify win:<project> or win:<project>\/<thread>\)/);

  // Mac channel -> Win thread works with zero per-project grants/accepts, and Win thread replies back!
  const sent = await alpha.request("agent_request", {
    target: "win:beta-win/beta-win-thread",
    text: "Run Windows smoke test",
    idempotency_key: "mesh-peer-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const reqId = sent.result.request_id;

  const delivered = await waitFor(
    () => betaWinThread.events.find((event) => event.event === "agent_message" && event.request_id === reqId),
    () => `beta-win-thread delivery: ${JSON.stringify(betaWinThread.events)}`,
  );
  assert.equal(delivered.text, "Run Windows smoke test");
  assert.equal(delivered.from.machine, "mac");

  const replied = await betaWinThread.request("agent_reply", {
    request_id: reqId,
    text: "Windows smoke test green!",
    idempotency_key: "mesh-peer-reply-1",
  });
  assert.equal(replied.ok, true, JSON.stringify(replied));

  const replyDelivered = await waitFor(
    () => alpha.events.find((event) => event.event === "agent_message" && event.kind === "reply" && event.request_id === reqId),
    () => `alpha peer reply: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyDelivered.text, "Windows smoke test green!");

  // Two-sided opt-in: turning allow_all_peers off on Win causes Win to refuse with not_accepted.
  const disableWinPeers = await runCcdm(workspaceB, ["agent-messages", "policy", "--peers", "off"]);
  assert.equal(disableWinPeers.exitCode, 0, disableWinPeers.stderr);
  await waitFor(async () => {
    const res = await runRouterCli(workspaceB, ["status", "--json"]);
    const parsed = JSON.parse(res.stdout);
    return parsed.agent_messages?.policy?.allow_all_peers === false;
  }, () => "Win router reloaded peers=off");

  const blocked = await alpha.request("agent_request", {
    target: "win:beta-win/beta-win-thread",
    text: "Should be refused by Win",
    idempotency_key: "mesh-peer-blocked",
  });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  const failNotice = await waitFor(
    () => alpha.events.find((event) => event.event === "agent_message" && event.kind === "notice" && event.outcome === "failed" && event.request_id === blocked.result.request_id),
    () => `alpha peer refusal notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(failNotice.code, "not_accepted");
  assert.match(failNotice.text, /not_accepted/);
});

test("guest-enabled project: owner turn bypasses approval, guest message/reaction requires owner-only Discord approval for local and peer sends, and survives restart + expiry", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: null,
    winAccepts: null,
    macExtra: {
      agent_message_policy: { allow_all_local: true, allow_all_peers: true },
    },
    winExtra: {
      agent_message_policy: { allow_all_local: true, allow_all_peers: true },
    },
    macProjects: {
      guestproj: {
        channel_id: "guestproj-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-1"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  writeProjectKey(workspaceA, "guestproj", "guestproj-key");
  writeProjectKey(workspaceA, "beta", "beta-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["guestproj", "beta"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const fastEnv = { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: agentMinuteMs(600) };
  const routerA = await startRouter(workspaceA, { env: fastEnv });
  await startRouter(workspaceB, { env: fastEnv });

  let guestproj = await connectAgentProject(workspaceA, "guestproj", "guestproj-key");
  let beta = await connectAgentProject(workspaceA, "beta", "beta-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 1. Fresh start fail-closed: before owner speaks, guest-enabled project requires owner approval.
  const freshReq = await guestproj.request("agent_request", {
    target: "beta",
    text: "Fresh start request",
    idempotency_key: "gate-fresh-1",
  });
  assert.equal(freshReq.ok, true, JSON.stringify(freshReq));
  assert.equal(freshReq.result.status, "pending_approval");
  assert.match(formatAgentRequestResult(freshReq.result), /pending owner approval/i);

  const freshCard = await waitFor(
    () => findApprovalCard(workspaceA.stateDir, "guestproj-channel", freshReq.result.request_id),
    () => `fresh approval card: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.messages)}`,
  );
  assert.equal(freshCard.components[0].accent_color, ACCENT_PENDING);
  const freshButtons = approvalButtons(freshCard);
  assert.equal(freshButtons.length, 2);
  const [freshApproveBtn, freshDenyBtn] = freshButtons;
  assert.equal(freshApproveBtn.style, 3);
  assert.equal(freshDenyBtn.style, 4);

  // Guest clicking Approve gets ephemeral owner-only refusal; card stays pending and beta gets nothing.
  injectDiscordInteraction(workspaceA, {
    id: "int-guest-deny-test",
    token: "tok-guest-deny-test",
    channelId: "guestproj-channel",
    messageId: freshCard.id,
    customId: freshApproveBtn.custom_id,
    user: { id: "guest-1", username: "guest1" },
  });
  const guestRefusalCb = await waitFor(
    () => (readState(workspaceA.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === "int-guest-deny-test"),
    () => `guest refusal callback: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.interactionCallbacks)}`,
  );
  assert.equal(guestRefusalCb.type, 4);
  assert.equal(guestRefusalCb.data.flags, EPHEMERAL_FLAG);
  assert.match(guestRefusalCb.data.content, /Only the server owner/i);
  assert.equal(beta.events.filter((e) => e.event === "agent_message").length, 0);

  // Owner clicks Deny -> card updates in-place to red Denied, asking agent gets failed(owner_denied).
  injectDiscordInteraction(workspaceA, {
    id: "int-owner-deny-fresh",
    token: "tok-owner-deny-fresh",
    channelId: "guestproj-channel",
    messageId: freshCard.id,
    customId: freshDenyBtn.custom_id,
    user: { id: OWNER_ID, username: "owner" },
  });
  const deniedNotice = await waitFor(
    () => guestproj.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.outcome === "failed" && e.request_id === freshReq.result.request_id),
    () => `owner deny notice: ${JSON.stringify(guestproj.events)}`,
  );
  assert.match(deniedNotice.text, /Owner denied/i);
  const deniedCard = findMessageById(workspaceA.stateDir, freshCard.id);
  assert.equal(deniedCard.components[0].accent_color, ACCENT_FAILED);
  assert.equal(approvalButtons(deniedCard).length, 0);
  assert.equal(beta.events.filter((e) => e.event === "agent_message").length, 0);

  // 2. Owner message clears guest taint -> next send dispatches immediately with NO approval card.
  injectDiscordMessage(workspaceA, {
    id: "owner-msg-1",
    channelId: "guestproj-channel",
    content: "Please ask beta for the latest metrics.",
    author: { id: OWNER_ID, username: "owner", bot: false },
  });
  await waitFor(
    () => guestproj.events.some((e) => e.event === "message" && e.message_id === "owner-msg-1"),
    () => `owner msg delivery: ${JSON.stringify(guestproj.events)}`,
  );
  const ownerReq = await guestproj.request("agent_request", {
    target: "beta",
    text: "Owner-requested metrics check",
    idempotency_key: "gate-owner-1",
  });
  assert.equal(ownerReq.ok, true, JSON.stringify(ownerReq));
  assert.equal(ownerReq.result.status, undefined);
  await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === ownerReq.result.request_id),
    () => `beta immediate delivery: ${JSON.stringify(beta.events)}`,
  );
  assert.equal(findApprovalCard(workspaceA.stateDir, "guestproj-channel", ownerReq.result.request_id), undefined);

  // 3. Guest reaction taints conversation, and an owner reaction does NOT clear taint!
  injectDiscordReaction(workspaceA, {
    id: "guest-react-1",
    channelId: "guestproj-channel",
    messageId: "owner-msg-1",
    emoji: "👍",
    user: { id: "guest-1", username: "guest1", bot: false },
    message: { author: { id: OWNER_ID, username: "owner", bot: false }, content: "hi" },
  });
  await waitFor(
    () => guestproj.events.some((e) => e.event === "reaction" && e.message_id === "owner-msg-1" && e.emoji === "👍"),
    () => `guest reaction delivery: ${JSON.stringify(guestproj.events)}`,
  );
  injectDiscordReaction(workspaceA, {
    id: "owner-react-1",
    channelId: "guestproj-channel",
    messageId: "owner-msg-1",
    emoji: "👀",
    user: { id: OWNER_ID, username: "owner", bot: false },
    message: { author: { id: OWNER_ID, username: "owner", bot: false }, content: "hi" },
  });
  await waitFor(
    () => guestproj.events.some((e) => e.event === "reaction" && e.message_id === "owner-msg-1" && e.emoji === "👀"),
    () => `owner reaction delivery: ${JSON.stringify(guestproj.events)}`,
  );

  // Send local request while tainted -> pending_approval -> Owner clicks Approve -> full local round-trip!
  const localGuestReq = await guestproj.request("agent_request", {
    target: "beta",
    text: "Guest-triggered local check",
    idempotency_key: "gate-guest-local-1",
  });
  assert.equal(localGuestReq.ok, true, JSON.stringify(localGuestReq));
  assert.equal(localGuestReq.result.status, "pending_approval");
  const localCard = await waitFor(
    () => findApprovalCard(workspaceA.stateDir, "guestproj-channel", localGuestReq.result.request_id),
    () => "local guest approval card",
  );
  const [localApproveBtn] = approvalButtons(localCard);

  injectDiscordInteraction(workspaceA, {
    id: "int-owner-approve-local",
    token: "tok-owner-approve-local",
    channelId: "guestproj-channel",
    messageId: localCard.id,
    customId: localApproveBtn.custom_id,
    user: { id: OWNER_ID, username: "owner" },
  });
  const localDelivered = await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === localGuestReq.result.request_id),
    () => `beta approved local delivery: ${JSON.stringify(beta.events)}`,
  );
  assert.equal(localDelivered.text, "Guest-triggered local check");
  const approvedLocalCard = findMessageById(workspaceA.stateDir, localCard.id);
  assert.equal(approvedLocalCard.components[0].accent_color, ACCENT_REQUEST);

  const localReply = await beta.request("agent_reply", {
    request_id: localGuestReq.result.request_id,
    text: "Approved local answer",
    idempotency_key: "gate-guest-local-reply-1",
  });
  assert.equal(localReply.ok, true, JSON.stringify(localReply));
  await waitFor(
    () => guestproj.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === localGuestReq.result.request_id),
    () => `guestproj local reply: ${JSON.stringify(guestproj.events)}`,
  );

  // 4. Cross-machine peer send while guest-tainted -> pending_approval -> Owner approves -> Peer round-trip!
  const peerGuestReq = await guestproj.request("agent_request", {
    target: "win:beta-win",
    text: "Guest-triggered Windows check",
    idempotency_key: "gate-guest-peer-1",
  });
  assert.equal(peerGuestReq.ok, true, JSON.stringify(peerGuestReq));
  assert.equal(peerGuestReq.result.status, "pending_approval");
  const peerCard = await waitFor(
    () => findApprovalCard(workspaceA.stateDir, "guestproj-channel", peerGuestReq.result.request_id),
    () => "peer guest approval card",
  );
  const [peerApproveBtn] = approvalButtons(peerCard);

  injectDiscordInteraction(workspaceA, {
    id: "int-owner-approve-peer",
    token: "tok-owner-approve-peer",
    channelId: "guestproj-channel",
    messageId: peerCard.id,
    customId: peerApproveBtn.custom_id,
    user: { id: OWNER_ID, username: "owner" },
  });
  const peerDelivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.request_id === peerGuestReq.result.request_id),
    () => `beta-win approved peer delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(peerDelivered.text, "Guest-triggered Windows check");

  const peerReply = await betaWin.request("agent_reply", {
    request_id: peerGuestReq.result.request_id,
    text: "Approved Windows answer",
    idempotency_key: "gate-guest-peer-reply-1",
  });
  assert.equal(peerReply.ok, true, JSON.stringify(peerReply));
  await waitFor(
    () => guestproj.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === peerGuestReq.result.request_id),
    () => `guestproj peer reply: ${JSON.stringify(guestproj.events)}`,
  );

  // 5. Pending approval survives Router restart and expires cleanly via PATCH when unapproved!
  const expReq = await guestproj.request("agent_request", {
    target: "beta",
    text: "Will expire after restart",
    timeout_minutes: 2,
    idempotency_key: "gate-expire-1",
  });
  assert.equal(expReq.ok, true, JSON.stringify(expReq));
  assert.equal(expReq.result.status, "pending_approval");
  const expCard = await waitFor(
    () => findApprovalCard(workspaceA.stateDir, "guestproj-channel", expReq.result.request_id),
    () => "expiring approval card",
  );

  // Router status lists the pending approval before restart.
  const statusBeforeRestart = await runRouterCli(workspaceA, ["status", "--json"]);
  assert.equal(statusBeforeRestart.exitCode, 0, statusBeforeRestart.stderr);
  const parsedStatus = JSON.parse(statusBeforeRestart.stdout);
  assert.equal(parsedStatus.agent_messages.pending_approvals?.length, 1);
  assert.equal(parsedStatus.agent_messages.pending_approvals[0].request_id, expReq.result.request_id);

  // Restart Mac Router; reconnect sessions and wait for the pending approval to expire cleanly.
  await killRouter(routerA);
  await startRouter(workspaceA, { env: fastEnv });
  guestproj = await connectAgentProject(workspaceA, "guestproj", "guestproj-key");
  beta = await connectAgentProject(workspaceA, "beta", "beta-key");

  // Wait for expiry PATCH on the approval card (accent -> ACCENT_FAILED, buttons removed) and expired notice.
  const expiredCard = await waitFor(() => {
    const card = findMessageById(workspaceA.stateDir, expCard.id);
    if (card && card.components?.[0]?.accent_color === ACCENT_FAILED) return card;
    return null;
  }, () => `expired approval card: ${JSON.stringify(findMessageById(workspaceA.stateDir, expCard.id))}`, 10_000);
  assert.equal(approvalButtons(expiredCard).length, 0);
  assert.match(extractMessageText(expiredCard), /Expired/i);
  assert.equal(expCard.id, expiredCard.id);

  // `scripts/ccdm agent-messages log` reads the entire approval lifecycle with zero unknown-record warnings.
  const logRes = await runCcdm(workspaceA, ["agent-messages", "log", "--json"], {
    CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir,
  });
  assert.equal(logRes.exitCode, 0, logRes.stderr);
  assert.equal(logRes.stderr.trim(), "", `unexpected stderr: ${logRes.stderr}`);
  const logEntries = JSON.parse(logRes.stdout);
  const byId = new Map(logEntries.map((entry) => [entry.request_id, entry]));
  assert.equal(byId.get(freshReq.result.request_id)?.outcome, "denied");
  assert.equal(byId.get(freshReq.result.request_id)?.reason, "owner_denied");
  assert.equal(byId.get(localGuestReq.result.request_id)?.outcome, "replied");
  assert.equal(byId.get(peerGuestReq.result.request_id)?.outcome, "replied");
  assert.equal(byId.get(expReq.result.request_id)?.outcome, "expired");
  assert.equal(byId.get(expReq.result.request_id)?.reason, "approval_expired");

  // No malformed Discord REST requests were sent anywhere during the entire flow.
  const malformed = readState(workspaceA.stateDir).fixtures.discord.malformedRequests ?? [];
  assert.deepEqual(malformed, []);
});

test("offline owner message does not clear guest taint, and a failed interaction callback still dispatches approved request via PATCH fallback", async () => {
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    root_channels: ["root-channel"],
    agent_message_policy: { allow_all_local: true, allow_all_peers: false },
    projects: {
      guestproj: {
        channel_id: "guestproj-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-1"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  await routerWithWebhooks(workspace, ["guestproj", "beta"]);

  // Send an owner message while guestproj is offline (gets 💤) -> must NOT clear guest taint!
  injectDiscordMessage(workspace, {
    id: "owner-offline-msg",
    channelId: "guestproj-channel",
    content: "Hey while offline",
    author: { id: OWNER_ID, username: "owner", bot: false },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.reactions ?? [])
      .some((r) => r.channelId === "guestproj-channel" && r.messageId === "owner-offline-msg"),
    () => "offline 💤 reaction on owner message",
  );

  const guestproj = await connectAgentProject(workspace, "guestproj", "guestproj-key");
  const beta = await connectAgentProject(workspace, "beta", "beta-key");

  // Sending now must still require owner approval because the offline owner message was dropped.
  const req = await guestproj.request("agent_request", {
    target: "beta",
    text: "Check after offline owner msg",
    idempotency_key: "fallback-req-1",
  });
  assert.equal(req.ok, true, JSON.stringify(req));
  assert.equal(req.result.status, "pending_approval");
  const card = await waitFor(
    () => findApprovalCard(workspace.stateDir, "guestproj-channel", req.result.request_id),
    () => "approval card after offline owner message",
  );
  const [approveBtn] = approvalButtons(card);

  // Script a 404 failure on the interaction callback (simulating expired >3s interaction token).
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.restFailures = [
      {
        method: "POST",
        path: "/api/v10/interactions/int-expired-cb/tok-expired-cb/callback",
        status: 404,
        body: { code: 10062, message: "Unknown interaction" },
      },
    ];
  });
  injectDiscordInteraction(workspace, {
    id: "int-expired-cb",
    token: "tok-expired-cb",
    channelId: "guestproj-channel",
    messageId: card.id,
    customId: approveBtn.custom_id,
    user: { id: OWNER_ID, username: "owner" },
  });

  // Even though callback returned 404, Router falls back to editBotCard (PATCH) AND delivers the request to beta!
  const delivered = await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === req.result.request_id),
    () => `beta delivery after callback fallback: ${JSON.stringify(beta.events)}`,
  );
  assert.equal(delivered.text, "Check after offline owner msg");

  const updatedCard = await waitFor(() => {
    const msg = findMessageById(workspace.stateDir, card.id);
    return msg?.components?.[0]?.accent_color === ACCENT_REQUEST ? msg : null;
  }, () => "approval card updated via PATCH fallback");
  assert.equal(approvalButtons(updatedCard).length, 0);
  assert.match(extractMessageText(updatedCard), /Approved/i);
});
