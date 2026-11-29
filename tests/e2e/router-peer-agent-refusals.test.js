import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage, injectDiscordReaction } from "./support/bridge.js";
import {
  OWNER_ID,
  createPeerWorkspace,
  createRouterWorkspace,
  rawRouterSocket,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
} from "./support/router.js";
import { readState, updateState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

test.afterEach(cleanup);

const PEER_CHANNEL_ID = "peer-channel-1";
const MAC_TOKEN = "mac-bot-token";
const WIN_TOKEN = "win-bot-token";
const MAC_BOT_ID = "111222333444555666";
const WIN_BOT_ID = "999888777666555444";

function createMacAndWinWorkspaces({
  macProjects = {},
  winProjects = {},
  macExtra = {},
  winExtra = {},
  macTargets = ["win:beta-win"],
  macAccepts = undefined,
  winTargets = undefined,
  winAccepts = ["mac:alpha"],
  extraMacPeers = {},
  extraWinPeers = {},
} = {}) {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { win: { bot_user_id: WIN_BOT_ID }, ...extraMacPeers },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        ...(macTargets ? { agent_message_targets: macTargets } : {}),
        ...(macAccepts ? { agent_message_accepts: macAccepts } : {}),
      },
      ...macProjects,
    },
    ...macExtra,
  }, { token: MAC_TOKEN, botUser: { id: MAC_BOT_ID, username: "mac-bot" } });

  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "win" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { mac: { bot_user_id: MAC_BOT_ID }, ...extraWinPeers },
    projects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        ...(winTargets ? { agent_message_targets: winTargets } : {}),
        ...(winAccepts ? { agent_message_accepts: winAccepts } : {}),
      },
      ...winProjects,
    },
    ...winExtra,
  }, { token: WIN_TOKEN, botUser: { id: WIN_BOT_ID, username: "win-bot" } });

  return { workspaceA, workspaceB };
}

async function ensureWebhooks(workspace, projects) {
  for (const project of projects) {
    const result = await runRouterCli(workspace, ["ensure-webhook", project]);
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
}

async function connectAgentProject(workspace, project, key, { capabilities = ["agent_messages"] } = {}) {
  const socket = await rawRouterSocket(workspace);
  socket.send({
    type: "hello",
    v: 1,
    role: "project",
    project,
    key,
    ...(capabilities ? { capabilities } : {}),
  });
  const hello = await waitFor(
    () => socket.frames.find((frame) => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `${project} hello: ${JSON.stringify(socket.frames)}`,
  );
  let requests = 0;
  return {
    ...socket,
    hello,
    get events() {
      return socket.frames.filter((frame) => frame.type === "event");
    },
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

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function reactionsByTokenOn(discord, token, messageId) {
  return (discord.reactions ?? [])
    .filter((r) => r.messageId === messageId && r.authorization === `Bot ${token}`)
    .map((r) => decodeURIComponent(r.emoji));
}

function buildPeerReplyPart1({ requestId, fromMachine = "win", toMachine = "mac", project = "beta-win", text }) {
  const trimmed = text.trim();
  const envelope = {
    v: 1,
    kind: "reply",
    id: requestId,
    from_machine: fromMachine,
    to_machine: toMachine,
    from: { project, provider: "codex", conversation_id: `${project}-channel` },
    parts: 1,
    chars: trimmed.length,
    sha256: sha256(trimmed),
    request_post: null,
    reply_post: null,
  };
  return [
    `-# ⇄ Agent Reply from **${project}-codex @ ${fromMachine}** to **alpha-claude @ ${toMachine}** · ${requestId}`,
    JSON.stringify(envelope),
    trimmed,
  ].join("\n");
}

test("missing Accept on B and offline target on B deliver failed notices with codes to A, mark ⚠️ on A's sender record, close the exchange on A, and show in B's router status without posting on B", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win", "win:no-accept"],
    winProjects: {
      "no-accept": {
        channel_id: "no-accept-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "no-accept", "no-accept-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win", "no-accept"]);

  const shortMinuteEnv = { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "250" };
  await startRouter(workspaceA, { env: shortMinuteEnv });
  await startRouter(workspaceB, { env: shortMinuteEnv });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  // Connect a live listener on no-accept to confirm 🚫 comes before liveness; leave beta-win offline.
  const noAcceptSession = await connectAgentProject(workspaceB, "no-accept", "no-accept-key");
  assert.equal(alpha.hello.type, "hello_ok");
  assert.equal(noAcceptSession.hello.type, "hello_ok");

  // 1. Without Accept on B -> 🚫 -> A gets failed notice with code not_accepted and ⚠️ on sender record.
  const req1 = await alpha.request("agent_request", {
    target: "win:no-accept",
    text: "Please check no-accept",
    timeout_minutes: 1,
    idempotency_key: "refusal-no-accept-1",
  });
  assert.equal(req1.ok, true, JSON.stringify(req1));
  const req1Id = req1.result.request_id;

  const notice1 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === req1Id),
    () => `not_accepted notice on A: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(notice1.outcome, "failed");
  assert.equal(notice1.code, "not_accepted");
  assert.match(notice1.text, /\bwin\b/);
  assert.match(notice1.text, /\bnot_accepted\b/);
  assert.equal(notice1.target.machine, "win");
  assert.equal(notice1.target.project, "no-accept");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const senderRecord = (discord.messages ?? []).find(
      (m) => m.channelId === "alpha-channel" && m.content.includes(req1Id),
    );
    return senderRecord && reactionsByTokenOn(discord, MAC_TOKEN, senderRecord.id).includes("⚠️");
  }, () => `⚠️ on A sender record for ${req1Id}`);

  // 2. With Accept but no live session on B -> 💤 -> A gets failed notice with code target_offline and ⚠️ on sender record.
  const req2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Is beta-win awake?",
    timeout_minutes: 1,
    idempotency_key: "refusal-offline-1",
  });
  assert.equal(req2.ok, true, JSON.stringify(req2));
  const req2Id = req2.result.request_id;

  const notice2 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === req2Id),
    () => `target_offline notice on A: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(notice2.outcome, "failed");
  assert.equal(notice2.code, "target_offline");
  assert.match(notice2.text, /\bwin\b/);
  assert.match(notice2.text, /\btarget_offline\b/);

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const senderRecord = (discord.messages ?? []).find(
      (m) => m.channelId === "alpha-channel" && m.content.includes(req2Id),
    );
    return senderRecord && reactionsByTokenOn(discord, MAC_TOKEN, senderRecord.id).includes("⚠️");
  }, () => `⚠️ on A sender record for ${req2Id}`);

  // 3. After refusal the exchange is closed on A:
  //    - a second mark does nothing,
  //    - a later reply for that request is ignored,
  //    - no expiry notice follows even past timeout_minutes (250 ms).
  const discordBefore = readState(workspaceA.stateDir).fixtures.discord;
  const req1PeerPart1 = (discordBefore.messages ?? []).find(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(req1Id),
  );
  assert.ok(req1PeerPart1);

  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: req1PeerPart1.id,
    emoji: "💤",
    asBot: WIN_TOKEN,
  });
  injectDiscordMessage(workspaceA, {
    id: "late-reply-after-refusal",
    channelId: PEER_CHANNEL_ID,
    asBot: WIN_TOKEN,
    content: buildPeerReplyPart1({ requestId: req1Id, project: "no-accept", text: "ignored late reply" }),
  });

  // Wait past the 1-minute (250ms) timeout, then fence with a live request on A->B to prove nothing extra arrived.
  await new Promise((resolve) => setTimeout(resolve, 400));
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  assert.equal(betaWin.hello.type, "hello_ok");

  // 4. 📥 never fails a request: a live request gets 📥 on Peer Channel and completes with a reply, never a notice.
  const fenceReq = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence request after refusals",
    timeout_minutes: 5,
    idempotency_key: "refusal-fence-1",
  });
  assert.equal(fenceReq.ok, true, JSON.stringify(fenceReq));
  const fenceId = fenceReq.result.request_id;
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fenceId),
    () => `beta-win fence delivery: ${JSON.stringify(betaWin.events)}`,
  );
  const fenceReply = await betaWin.request("agent_reply", {
    request_id: fenceId,
    text: "fence answer",
    idempotency_key: "refusal-fence-reply-1",
  });
  assert.equal(fenceReply.ok, true, JSON.stringify(fenceReply));
  await waitFor(
    () => alpha.events.some((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === fenceId),
    () => `alpha fence reply: ${JSON.stringify(alpha.events)}`,
  );

  // Exactly one notice for req1Id and one for req2Id, no expiry notices, no reply for req1Id, no notice for fenceId.
  assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.request_id === req1Id).length, 1);
  assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.request_id === req2Id).length, 1);
  assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === fenceId).length, 0);

  // Each refusal on B appears in B's router status recent refusals and posts nothing in any conversation on B.
  const statusB = await runRouterCli(workspaceB, ["status", "--json"]);
  assert.equal(statusB.exitCode, 0, statusB.stderr || statusB.stdout);
  const parsedStatusB = JSON.parse(statusB.stdout);
  const refusalCodes = parsedStatusB.agent_messages.recent_refusals.map((r) => r.code);
  assert.ok(refusalCodes.includes("not_accepted"), JSON.stringify(parsedStatusB.agent_messages.recent_refusals));
  assert.ok(refusalCodes.includes("target_offline"), JSON.stringify(parsedStatusB.agent_messages.recent_refusals));

  const discordAfter = readState(workspaceA.stateDir).fixtures.discord;
  const refusedPostsOnB = (discordAfter.messages ?? []).filter(
    (m) => ["beta-win-channel", "no-accept-channel"].includes(m.channelId)
      && (m.content.includes(req1Id) || m.content.includes(req2Id)),
  );
  assert.deepEqual(refusedPostsOnB, []);
});

test("every refusal mark in the wire table placed by the recorded peer bot on part 1 produces the matching failure notice on A", async () => {
  const { workspaceA } = createMacAndWinWorkspaces({
    macExtra: { agent_message_limits: { open_requests: 20 } },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await startRouter(workspaceA);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  assert.equal(alpha.hello.type, "hello_ok");

  // Literal wire contract from the PRD.
  const markTable = [
    ["🚫", "not_accepted"],
    ["❓", "unknown_target"],
    ["🔀", "ambiguous_target"],
    ["💤", "target_offline"],
    ["🔒", "target_closed"],
    ["📏", "text_too_long"],
    ["🪜", "depth_exceeded"],
    ["⚠️", "request_failed"],
    ["⚠", "request_failed"],
  ];

  for (const [index, [emoji, expectedCode]] of markTable.entries()) {
    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: `mark table check ${index} (${expectedCode})`,
      idempotency_key: `mark-table-${index}`,
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    const part1 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      return (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
      );
    }, () => `Peer Channel part 1 for ${requestId}`);

    injectDiscordReaction(workspaceA, {
      channelId: PEER_CHANNEL_ID,
      messageId: part1.id,
      emoji,
      asBot: WIN_TOKEN,
    });

    const notice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `notice for ${emoji} (${expectedCode}): ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(notice.outcome, "failed", `emoji=${emoji}`);
    assert.equal(notice.code, expectedCode, `emoji=${emoji}`);
    assert.match(notice.text, /\bwin\b/, `emoji=${emoji}`);
    assert.ok(notice.text.includes(expectedCode), `emoji=${emoji} text=${notice.text}`);

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const senderRecord = (discord.messages ?? []).find(
        (m) => m.channelId === "alpha-channel" && m.content.includes(requestId),
      );
      return senderRecord && reactionsByTokenOn(discord, MAC_TOKEN, senderRecord.id).includes("⚠️");
    }, () => `⚠️ on A sender record for ${requestId} (${emoji})`);
  }
});

test("A ignores refusal marks from owner, third bot, other peer bot, own bot, continuation parts, foreign messages, closed exchanges, and 📥", async () => {
  const LINUX_BOT_ID = "555444333222111000";
  const THIRD_BOT_ID = "777666555444333222";
  const { workspaceA } = createMacAndWinWorkspaces({
    macExtra: { agent_message_limits: { open_requests: 20 } },
    extraMacPeers: { linux: { bot_user_id: LINUX_BOT_ID } },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await startRouter(workspaceA);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  assert.equal(alpha.hello.type, "hello_ok");

  // Multi-part request (>2000 chars) so we have both part 1 and continuation part 2.
  const longText = `alpha-multipart-${"x".repeat(2200)}-end`;
  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: longText,
    idempotency_key: "ignored-marks-req-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const reqId = sendRes.result.request_id;

  const peerParts = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const parts = (discord.messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(reqId),
    );
    return parts.length >= 2 ? parts : null;
  }, () => `multi-part Peer Channel posts for ${reqId}`);

  const part1Id = peerParts[0].id;
  const part2Id = peerParts[1].id;

  // Inject every ignored mark on reqId before any valid reply arrives.
  // 1. Owner reaction on part 1
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part1Id,
    emoji: "🚫",
    user: { id: OWNER_ID, bot: false, username: "Owner" },
  });
  // 2. Unrecorded third bot on part 1
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part1Id,
    emoji: "🚫",
    user: { id: THIRD_BOT_ID, bot: true, username: "third-bot" },
  });
  // 3. Different recorded peer bot (linux, not win) on part 1
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part1Id,
    emoji: "🚫",
    user: { id: LINUX_BOT_ID, bot: true, username: "linux-bot" },
  });
  // 4. A's own bot on part 1
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part1Id,
    emoji: "🚫",
    asBot: MAC_TOKEN,
  });
  // 5. Recorded peer bot (win) on continuation part 2
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part2Id,
    emoji: "🚫",
    asBot: WIN_TOKEN,
  });
  // 6. Recorded peer bot (win) on a Peer Channel message that is not A's
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: "foreign-peer-message-999",
    emoji: "🚫",
    asBot: WIN_TOKEN,
  });
  // 7. Recorded peer bot (win) placing 📥 on part 1 (never fails a request)
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part1Id,
    emoji: "📥",
    asBot: WIN_TOKEN,
  });

  // Now inject a valid reply from win on reqId — it must still succeed, proving none of the 7 marks closed reqId!
  injectDiscordMessage(workspaceA, {
    id: "valid-reply-after-ignored-marks",
    channelId: PEER_CHANNEL_ID,
    asBot: WIN_TOKEN,
    content: buildPeerReplyPart1({ requestId: reqId, text: "Still open and answered!" }),
  });

  const replyDelivered = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId),
    () => `reply after ignored marks: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyDelivered.text, "Still open and answered!");

  // 8. Refusal mark from win on the now-closed (replied) exchange must be ignored.
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: part1Id,
    emoji: "⚠️",
    asBot: WIN_TOKEN,
  });

  // Fence with a second request that DOES get refused by win, to prove all earlier reactions drained.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence after closed mark",
    idempotency_key: "ignored-marks-fence",
  });
  assert.equal(fenceRes.ok, true, JSON.stringify(fenceRes));
  const fenceId = fenceRes.result.request_id;
  const fencePart1 = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return (discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(fenceId),
    );
  }, () => `fence part 1 for ${fenceId}`);
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: fencePart1.id,
    emoji: "🔒",
    asBot: WIN_TOKEN,
  });
  const fenceNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === fenceId),
    () => `fence notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(fenceNotice.code, "target_closed");

  // Confirm zero notices ever arrived for reqId, and reqId's sender record got ✅ (never ⚠️).
  assert.deepEqual(
    alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId),
    [],
  );
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const senderRecord = (discord.messages ?? []).find(
    (m) => m.channelId === "alpha-channel" && m.content.includes(reqId),
  );
  assert.ok(senderRecord);
  const senderMarks = reactionsByTokenOn(discord, MAC_TOKEN, senderRecord.id);
  assert.ok(senderMarks.includes("✅"), JSON.stringify(senderMarks));
  assert.ok(!senderMarks.includes("⚠️"), JSON.stringify(senderMarks));
});

function buildPeerRequestPart1({
  requestId,
  fromMachine = "mac",
  toMachine = "win",
  fromProject = "alpha",
  targetProject = "beta-win",
  depth = 1,
  timeoutMinutes = 30,
  parts = 1,
  chars = null,
  sha256Hex = null,
  body,
}) {
  const effectiveChars = chars ?? body.length;
  const effectiveSha = sha256Hex ?? sha256(body);
  const envelope = {
    v: 1,
    kind: "request",
    id: requestId,
    from_machine: fromMachine,
    to_machine: toMachine,
    from: { project: fromProject, provider: "claude", conversation_id: `${fromProject}-channel` },
    target: { project: targetProject },
    depth,
    timeout_minutes: timeoutMinutes,
    parts,
    chars: effectiveChars,
    sha256: effectiveSha,
    sender_post: null,
  };
  return [
    `-# ⇄ Agent Request from **${fromProject}-claude @ ${fromMachine}** to **${targetProject} @ ${toMachine}** · ${requestId}`,
    JSON.stringify(envelope),
    body,
  ].join("\n");
}

test("B refuses over-long requests with 📏 from part 1 alone, over-depth requests with 🪜, and enforces check-order precedence (Accept before length before depth before liveness)", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win", "win:no-accept"],
    macProjects: {
      gamma: {
        channel_id: "gamma-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["alpha"],
      },
    },
    winExtra: {
      agent_message_limits: { max_characters: 50, depth: 1 },
    },
    winProjects: {
      "no-accept": {
        channel_id: "no-accept-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "gamma", "gamma-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win", "no-accept"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
  // Leave beta-win offline initially to confirm 📏 and 🪜 fire before liveness (💤).

  // 1. Multi-part request over B's max_characters (50): B puts 📏 from part 1 alone, before part 2 is ever posted.
  injectDiscordMessage(workspaceA, {
    id: "overlong-part1-only",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: buildPeerRequestPart1({
      requestId: "req-overlong-part1",
      parts: 2,
      chars: 80,
      sha256Hex: sha256("a".repeat(80)),
      body: "a".repeat(40),
    }),
  });
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByTokenOn(discord, WIN_TOKEN, "overlong-part1-only").includes("📏");
  }, () => `📏 on part 1 alone: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);
  assert.deepEqual(
    reactionsByTokenOn(readState(workspaceA.stateDir).fixtures.discord, WIN_TOKEN, "overlong-part1-only"),
    ["📏"],
  );

  // 2. Check order: not accepted AND over-long (even part 1 alone of 2 parts) gets 🚫, never 📏.
  injectDiscordMessage(workspaceA, {
    id: "not-accepted-and-overlong-part1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: buildPeerRequestPart1({
      requestId: "req-unaccepted-overlong-p1",
      targetProject: "no-accept",
      parts: 2,
      chars: 80,
      sha256Hex: sha256("b".repeat(80)),
      body: "b".repeat(40),
    }),
  });
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByTokenOn(discord, WIN_TOKEN, "not-accepted-and-overlong-part1").includes("🚫");
  }, () => `🚫 on not-accepted+overlong part 1: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);
  assert.deepEqual(
    reactionsByTokenOn(readState(workspaceA.stateDir).fixtures.discord, WIN_TOKEN, "not-accepted-and-overlong-part1"),
    ["🚫"],
  );

  // 3. Real A -> B: not accepted AND over-long gets 🚫 -> A gets not_accepted (not text_too_long).
  const overlongUnaccepted = await alpha.request("agent_request", {
    target: "win:no-accept",
    text: "x".repeat(60),
    idempotency_key: "overlong-unaccepted-1",
  });
  assert.equal(overlongUnaccepted.ok, true, JSON.stringify(overlongUnaccepted));
  const noticeUnaccepted = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === overlongUnaccepted.result.request_id),
    () => `not_accepted notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(noticeUnaccepted.outcome, "failed");
  assert.equal(noticeUnaccepted.code, "not_accepted");

  // 4. Real A -> B: accepted AND over-long gets 📏 -> A gets text_too_long and ⚠️.
  const overlongAccepted = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "y".repeat(60),
    idempotency_key: "overlong-accepted-1",
  });
  assert.equal(overlongAccepted.ok, true, JSON.stringify(overlongAccepted));
  const noticeLong = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === overlongAccepted.result.request_id),
    () => `text_too_long notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(noticeLong.outcome, "failed");
  assert.equal(noticeLong.code, "text_too_long");
  assert.match(noticeLong.text, /\bwin\b/);
  assert.match(noticeLong.text, /\btext_too_long\b/);

  // 5. Real A -> B: depth 2 > B's depth limit (1), with beta-win offline -> gets 🪜 (depth before liveness) -> A gets depth_exceeded.
  const openLocal = await gamma.request("agent_request", {
    target: "alpha",
    text: "open depth 1 request",
    idempotency_key: "depth-chain-1",
  });
  assert.equal(openLocal.ok, true, JSON.stringify(openLocal));
  await waitFor(
    () => alpha.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === openLocal.result.request_id),
    () => `alpha depth-1 delivery: ${JSON.stringify(alpha.events)}`,
  );

  const overDepth = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "short depth 2",
    idempotency_key: "depth-chain-2",
  });
  assert.equal(overDepth.ok, true, JSON.stringify(overDepth));
  assert.equal(overDepth.result.depth, 2);

  const noticeDepth = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === overDepth.result.request_id),
    () => `depth_exceeded notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(noticeDepth.outcome, "failed");
  assert.equal(noticeDepth.code, "depth_exceeded");
  assert.match(noticeDepth.text, /\bwin\b/);
  assert.match(noticeDepth.text, /\bdepth_exceeded\b/);

  // 6. Check order: over-long AND over-depth gets 📏 (length before depth).
  const overBoth = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "z".repeat(60),
    idempotency_key: "depth-and-length-1",
  });
  assert.equal(overBoth.ok, true, JSON.stringify(overBoth));
  const noticeBoth = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === overBoth.result.request_id),
    () => `text_too_long over depth notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(noticeBoth.code, "text_too_long");

  // Confirm all refusals appear in B's router status and nothing was posted in any conversation on B.
  const statusB = await runRouterCli(workspaceB, ["status", "--json"]);
  assert.equal(statusB.exitCode, 0, statusB.stderr || statusB.stdout);
  const codes = JSON.parse(statusB.stdout).agent_messages.recent_refusals.map((r) => r.code);
  assert.ok(codes.includes("not_accepted"), JSON.stringify(codes));
  assert.ok(codes.includes("text_too_long"), JSON.stringify(codes));
  assert.ok(codes.includes("depth_exceeded"), JSON.stringify(codes));

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const postsOnB = (discord.messages ?? []).filter(
    (m) => ["beta-win-channel", "no-accept-channel"].includes(m.channelId),
  );
  assert.deepEqual(postsOnB, []);
});

test("a second request with a known request ID and a different sender or text gets ⚠️ on B, shows in B's recent refusals, and does not change the first exchange", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    winAccepts: ["mac:alpha", "mac:gamma"],
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  assert.equal(betaWin.hello.type, "hello_ok");

  // 1. Original valid request from mac:alpha to beta-win with request ID req-collide0001.
  injectDiscordMessage(workspaceA, {
    id: "collide-orig-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: buildPeerRequestPart1({
      requestId: "req-collide0001",
      fromProject: "alpha",
      targetProject: "beta-win",
      body: "original request body",
    }),
  });
  const firstDelivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === "req-collide0001"),
    () => `first delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(firstDelivered.text, "original request body");
  assert.equal(firstDelivered.from.project, "alpha");

  // 2. Second request with the SAME request ID and a DIFFERENT sender (mac:gamma, also accepted).
  injectDiscordMessage(workspaceA, {
    id: "collide-diff-sender-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: buildPeerRequestPart1({
      requestId: "req-collide0001",
      fromProject: "gamma",
      targetProject: "beta-win",
      body: "original request body",
    }),
  });
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByTokenOn(discord, WIN_TOKEN, "collide-diff-sender-msg").includes("⚠️");
  }, () => `⚠️ on different-sender collision: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // 3. Third request with the SAME request ID, SAME sender (mac:alpha), and DIFFERENT text.
  injectDiscordMessage(workspaceA, {
    id: "collide-diff-text-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: buildPeerRequestPart1({
      requestId: "req-collide0001",
      fromProject: "alpha",
      targetProject: "beta-win",
      body: "altered request body",
    }),
  });
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByTokenOn(discord, WIN_TOKEN, "collide-diff-text-msg").includes("⚠️");
  }, () => `⚠️ on different-text collision: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // The first exchange is unchanged: only one request delivery and one request record on B,
  // and beta-win can still reply to the original exchange cleanly.
  assert.equal(
    betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === "req-collide0001").length,
    1,
  );
  const discordBeforeReply = readState(workspaceA.stateDir).fixtures.discord;
  const betaRequestPosts = (discordBeforeReply.messages ?? []).filter(
    (m) => m.channelId === "beta-win-channel" && m.content.includes("req-collide0001"),
  );
  assert.equal(betaRequestPosts.length, 1, JSON.stringify(betaRequestPosts));
  assert.ok(betaRequestPosts[0].content.includes("original request body"));

  const replyRes = await betaWin.request("agent_reply", {
    request_id: "req-collide0001",
    text: "reply to original exchange",
    idempotency_key: "collide-reply-1",
  });
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));

  // Both collisions appear in B's router status recent refusals as request_failed.
  const statusB = await runRouterCli(workspaceB, ["status", "--json"]);
  assert.equal(statusB.exitCode, 0, statusB.stderr || statusB.stdout);
  const refusals = JSON.parse(statusB.stdout).agent_messages.recent_refusals;
  const collisionRefusals = refusals.filter((r) => r.code === "request_failed");
  assert.equal(collisionRefusals.length, 2, JSON.stringify(refusals));
});

test("when B takes a request and its record post fails, or its target project moves or is deregistered, B marks ⚠️ on the Peer Channel message, A gets a failed notice with request_failed, and B's agent_reply returns request_failed", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win", "win:gamma-win"],
    winProjects: {
      "gamma-win": {
        channel_id: "gamma-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  writeProjectKey(workspaceB, "gamma-win", "gamma-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win", "gamma-win"]);

  const fastReloadEnv = { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "50" };
  await startRouter(workspaceA);
  await startRouter(workspaceB, { env: fastReloadEnv });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const gammaWin = await connectAgentProject(workspaceB, "gamma-win", "gamma-win-key");
  assert.equal(alpha.hello.type, "hello_ok");
  assert.equal(betaWin.hello.type, "hello_ok");
  assert.equal(gammaWin.hello.type, "hello_ok");

  // --- Sub-case 1: B takes request, then B's receiver-side record post fails (500) ---
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restFailures = [
      { method: "POST", path: "/api/v10/channels/beta-win-channel/messages", status: 500 },
    ];
  });

  const postFailReq = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "record post will fail on B",
    idempotency_key: "post-take-record-fail-1",
  });
  assert.equal(postFailReq.ok, true, JSON.stringify(postFailReq));
  const postFailId = postFailReq.result.request_id;

  const postFailNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === postFailId),
    () => `A notice after B record post failure: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(postFailNotice.outcome, "failed");
  assert.equal(postFailNotice.code, "request_failed");
  assert.match(postFailNotice.text, /\bwin\b/);
  assert.match(postFailNotice.text, /\brequest_failed\b/);

  const discordAfterPostFail = readState(workspaceA.stateDir).fixtures.discord;
  const postFailPeerMsg = (discordAfterPostFail.messages ?? []).find(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(postFailId),
  );
  assert.ok(postFailPeerMsg);
  const postFailPeerMarks = reactionsByTokenOn(discordAfterPostFail, WIN_TOKEN, postFailPeerMsg.id);
  assert.ok(postFailPeerMarks.includes("📥"), JSON.stringify(postFailPeerMarks));
  assert.ok(postFailPeerMarks.includes("⚠️"), JSON.stringify(postFailPeerMarks));

  const replyAfterPostFail = await betaWin.request("agent_reply", {
    request_id: postFailId,
    text: "too late, record post failed",
    idempotency_key: "post-take-record-fail-reply",
  });
  assert.equal(replyAfterPostFail.ok, false);
  assert.equal(replyAfterPostFail.error.code, "request_failed");

  // Clear restFailures for the remaining sub-cases.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restFailures = [];
  });

  // --- Sub-case 2: B takes and delivers request, then target project beta-win MOVES to another channel ---
  const moveReq = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "target project will move on B",
    idempotency_key: "post-take-move-1",
  });
  assert.equal(moveReq.ok, true, JSON.stringify(moveReq));
  const moveReqId = moveReq.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === moveReqId),
    () => `beta-win delivery before move: ${JSON.stringify(betaWin.events)}`,
  );

  // --- Sub-case 3: B takes and delivers request, then target project gamma-win is DEREGISTERED ---
  const deregReq = await alpha.request("agent_request", {
    target: "win:gamma-win",
    text: "target project will be deregistered on B",
    idempotency_key: "post-take-dereg-1",
  });
  assert.equal(deregReq.ok, true, JSON.stringify(deregReq));
  const deregReqId = deregReq.result.request_id;

  await waitFor(
    () => gammaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === deregReqId),
    () => `gamma-win delivery before deregister: ${JSON.stringify(gammaWin.events)}`,
  );

  // Hot-reload B's registry: move beta-win to beta-win-channel-2 and deregister gamma-win.
  const registryFileB = path.join(workspaceB.repoDir, "registry.json");
  const regB = JSON.parse(fs.readFileSync(registryFileB, "utf8"));
  const savedGamma = { ...regB.projects["gamma-win"] };
  regB.projects["beta-win"].channel_id = "beta-win-channel-2";
  delete regB.projects["gamma-win"];
  fs.writeFileSync(registryFileB, `${JSON.stringify(regB, null, 2)}\n`);

  // Both A notices must arrive immediately (long before the 30-minute default timeout!).
  const moveNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === moveReqId),
    () => `A notice after B project move: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(moveNotice.outcome, "failed");
  assert.equal(moveNotice.code, "request_failed");
  assert.match(moveNotice.text, /\bwin\b/);
  assert.match(moveNotice.text, /\brequest_failed\b/);

  const deregNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === deregReqId),
    () => `A notice after B project deregister: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(deregNotice.outcome, "failed");
  assert.equal(deregNotice.code, "request_failed");
  assert.match(deregNotice.text, /\bwin\b/);
  assert.match(deregNotice.text, /\brequest_failed\b/);

  const discordAfterReload = readState(workspaceA.stateDir).fixtures.discord;
  for (const id of [moveReqId, deregReqId]) {
    const peerMsg = (discordAfterReload.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(id),
    );
    assert.ok(peerMsg, `peer message for ${id}`);
    const marks = reactionsByTokenOn(discordAfterReload, WIN_TOKEN, peerMsg.id);
    assert.ok(marks.includes("⚠️"), `expected ⚠️ on Peer Channel message for ${id}, got ${JSON.stringify(marks)}`);
  }

  // B's agent_reply for the moved project returns request_failed.
  const replyAfterMove = await betaWin.request("agent_reply", {
    request_id: moveReqId,
    text: "cannot reply after move",
    idempotency_key: "post-take-move-reply",
  });
  assert.equal(replyAfterMove.ok, false);
  assert.equal(replyAfterMove.error.code, "request_failed");

  // Re-register gamma-win and verify agent_reply for the deregistered exchange also returns request_failed.
  regB.projects["gamma-win"] = savedGamma;
  fs.writeFileSync(registryFileB, `${JSON.stringify(regB, null, 2)}\n`);
  await waitFor(async () => {
    const statusRes = await runRouterCli(workspaceB, ["status", "--json"]);
    return statusRes.exitCode === 0 && JSON.parse(statusRes.stdout).projects?.some((p) => p.project === "gamma-win");
  }, () => "gamma-win reloaded in B status");
  const gammaWinAgain = await connectAgentProject(workspaceB, "gamma-win", "gamma-win-key");
  assert.equal(gammaWinAgain.hello.type, "hello_ok");
  const replyAfterDereg = await gammaWinAgain.request("agent_reply", {
    request_id: deregReqId,
    text: "cannot reply after deregister",
    idempotency_key: "post-take-dereg-reply",
  });
  assert.equal(replyAfterDereg.ok, false);
  assert.equal(replyAfterDereg.error.code, "request_failed");
});
