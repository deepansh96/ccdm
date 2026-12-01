import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import {
  OWNER_ID,
  createPeerWorkspace,
  createRouterWorkspace,
  killRouter,
  routerSocketPath,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
} from "./support/router.js";
import { readState, updateState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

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
  winAccepts = ["mac:alpha"],
} = {}) {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { win: { bot_user_id: WIN_BOT_ID } },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: macTargets,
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
    peers: { mac: { bot_user_id: MAC_BOT_ID } },
    projects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: winAccepts,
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

async function rawClient(workspace, hello) {
  const socket = net.connect(routerSocketPath(workspace));
  registerTeardownCallback(() => socket.destroy());
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const frames = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  const closed = new Promise((resolve) => socket.once("close", resolve));
  const send = (frame) => socket.write(typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`);
  send({ type: "hello", v: 1, ...hello });
  const answer = await waitFor(
    () => frames.find((frame) => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `${hello.role} hello: ${JSON.stringify(frames)}`,
  );
  let requests = 0;
  return {
    frames,
    closed,
    send,
    close() {
      socket.destroy();
      return closed;
    },
    hello: answer,
    get events() {
      return frames.filter((frame) => frame.type === "event");
    },
    async request(op, args = {}, timeoutMs = 5000) {
      const id = `request-${++requests}`;
      send({ type: "request", id, op, args });
      return waitFor(
        () => frames.find((frame) => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(frames)}`,
        timeoutMs,
      );
    },
  };
}

function connectAgentProject(workspace, project, key, { capabilities = ["agent_messages"] } = {}) {
  return rawClient(workspace, {
    role: "project",
    project,
    key,
    ...(capabilities ? { capabilities } : {}),
  });
}

function discordState(workspace) {
  return readState(workspace.discordStateDir ?? workspace.stateDir).fixtures.discord;
}

function webhookExecutePath(workspace, channelId) {
  const webhook = (discordState(workspace).webhooks ?? [])
    .find((entry) => entry.channel_id === channelId);
  assert.ok(webhook, `missing webhook for ${channelId}`);
  return `/api/v10/webhooks/${webhook.id}/${webhook.token}`;
}

function webhookEditPath(workspace, channelId, messageId) {
  return `${webhookExecutePath(workspace, channelId)}/messages/${messageId}`;
}

function holdDiscordPath(workspace, { method = "POST", apiPath, retryAfter = 10, count = null, skip = 0 }) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    state.fixtures.discord.rateLimits = [
      { method, path: apiPath, count, retryAfter, ...(skip > 0 ? { skip } : {}) },
    ];
    state.fixtures.discord.rateLimitHits = [];
  });
}

function clearDiscordHolds(workspace) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    state.fixtures.discord.rateLimits = [];
    state.fixtures.discord.rateLimitHits = [];
  });
}

async function waitForHoldHit(workspace, apiPath) {
  await waitFor(
    () => (discordState(workspace).rateLimitHits ?? []).some((hit) => hit.path === apiPath),
    () => `rateLimitHit for ${apiPath}: ${JSON.stringify(discordState(workspace).rateLimitHits)}`,
  );
}

async function crashAndRestartRouter(workspace, router, { env = {} } = {}) {
  killRouter(router);
  await router.closed;
  clearDiscordHolds(workspace);
  return startRouter(workspace, { env });
}

async function assertLedgerOk(workspace) {
  const res = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(res.exitCode, 0, res.stderr || res.stdout);
  const status = JSON.parse(res.stdout);
  assert.equal(status.agent_messages?.ledger?.ok, true, JSON.stringify(status.agent_messages));
  assert.equal(status.agent_messages?.ledger?.error, null, JSON.stringify(status.agent_messages));
  return status;
}

function reactionsByTokenOn(discord, channelId, messageId, token) {
  return (discord.reactions ?? [])
    .filter((r) => r.channelId === channelId && r.messageId === messageId && r.authorization === `Bot ${token}`)
    .map((r) => decodeURIComponent(r.emoji));
}

function holdGatewayDown(workspace, botUserId) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    state.fixtures.discord.gatewayDown ||= {};
    state.fixtures.discord.gatewayDown[botUserId] = true;
  });
}

function clearGatewayDown(workspace, botUserId) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    if (state.fixtures.discord.gatewayDown) delete state.fixtures.discord.gatewayDown[botUserId];
  });
}

function wakeGateway(workspace, botUserId, event = "shardResume") {
  let deliveredCountBefore = 0;
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    const discord = state.fixtures.discord;
    deliveredCountBefore = (discord.deliveredGatewayEvents ?? [])
      .filter((entry) => entry.clientUserId === botUserId && entry.event === event).length;
    if (discord.gatewayDown) delete discord.gatewayDown[botUserId];
    const currentSeq = Number(discord.eventSeq) || 0;
    discord.clientCursors ||= {};
    discord.clientCursors[botUserId] = {
      injectedSinceSeq: currentSeq,
      botSinceSeq: currentSeq,
    };
    const nextSeq = currentSeq + 1;
    discord.eventSeq = nextSeq;
    discord.injectedGatewayEvents ||= [];
    discord.injectedGatewayEvents.push({
      event,
      targetUserId: botUserId,
      deliveredTo: [],
      seq: nextSeq,
    });
  });
  return waitFor(
    () => {
      const delivered = (readState(workspace.discordStateDir ?? workspace.stateDir).fixtures.discord.deliveredGatewayEvents ?? [])
        .filter((entry) => entry.clientUserId === botUserId && entry.event === event);
      return delivered.length > deliveredCountBefore;
    },
    () => `gateway ${event} delivered to ${botUserId}`,
  );
}

async function fenceOwnerMessage(workspace, client, channelId, id) {
  injectDiscordMessage(workspace, {
    id,
    channelId,
    content: `fence ${id}`,
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => client.events.some((event) => event.event === "message" && event.message_id === id),
    () => `fence ${id}: ${JSON.stringify(client.events)}`,
  );
}

async function sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin, {
  text = "Peer request awaiting reply",
  idempotencyKey = "req-key-1",
  timeoutMinutes,
} = {}) {
  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text,
    idempotency_key: idempotencyKey,
    ...(timeoutMinutes !== undefined ? { timeout_minutes: timeoutMinutes } : {}),
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const deliveredOnB = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win request delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredOnB.delivery_id })).ok, true);

  const peerReqPart1 = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId) && m.content.includes('"kind":"request"'),
    );
    return msgs[0] ?? null;
  }, () => `peer request part 1 for ${requestId}`);

  const senderReqMsg = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId),
    );
    return msgs[0] && msgs[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerReqPart1.id})`)
      ? msgs[0]
      : null;
  }, () => `linked sender request record for ${requestId}`);

  const receiverReqMsg = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
    );
    return msgs[0] ?? null;
  }, () => `receiver request record for ${requestId}`);

  return { requestId, peerReqPart1, senderReqMsg, receiverReqMsg };
}

test("B killed after journalling a reply before replier-side record, between multi-part reply parts, and before ✅/link edit recovers each step once, delivers exact literal text on A, and replays retried agent_reply with same idempotency key", async () => {
  // Stage 1: B killed after journalling reply and BEFORE posting the replier-side record.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      idempotencyKey: "stage1-req",
    });

    const betaWebhookPath = webhookExecutePath(workspaceB, "beta-win-channel");
    holdDiscordPath(workspaceB, { method: "POST", apiPath: betaWebhookPath });

    const replyLiteral = "Reply recovered before replier-side record";
    // Fire agent_reply without awaiting response since B will be killed while held on the webhook post.
    betaWin1.send({
      type: "request",
      id: "reply-stage-1",
      op: "agent_reply",
      args: {
        request_id: requestId,
        text: replyLiteral,
        idempotency_key: "stage1-reply-idem",
      },
    });

    await waitForHoldHit(workspaceB, betaWebhookPath);
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
      ).length,
      0,
    );
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId) && m.content.includes('"kind":"reply"'),
      ).length,
      0,
    );

    await betaWin1.close();
    routerB = await crashAndRestartRouter(workspaceB, routerB);
    const statusB = await assertLedgerOk(workspaceB);
    assert.equal(statusB.agent_messages.open_requests.some((r) => r.request_id === requestId), false);

    // A delivers the reply once with exact literal input.
    const replyOnA = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply event: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(replyOnA.text, replyLiteral);
    assert.equal(replyOnA.from.machine, "win");
    assert.equal(replyOnA.from.project, "beta-win");

    const peerReplyPart1 = await waitFor(() => {
      const msgs = (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId) && m.content.includes('"kind":"reply"'),
      );
      return msgs.length === 1 ? msgs[0] : null;
    }, () => `one peer reply part: ${JSON.stringify(discordState(workspaceA).messages)}`);

    // B has one replier-side record linked to Peer Channel reply part 1, and one ✅ on B's request record.
    await waitFor(() => {
      const discord = discordState(workspaceA);
      const replierRecs = (discord.messages ?? []).filter(
        (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
      );
      const bMarks = reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN);
      return replierRecs.length === 1
        && replierRecs[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerReplyPart1.id})`)
        && bMarks.includes("✅");
    }, () => `B replier record linked and ✅ placed`);

    // Retried agent_reply with the same idempotency key after B's restart returns the original result and posts nothing new.
    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const msgCountBeforeRetry = (discordState(workspaceA).messages ?? []).length;
    const retried = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "stage1-reply-idem",
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.result.request_id, requestId);
    assert.equal(retried.result.peer, true);
    assert.equal(retried.result.machine, "mac");
    assert.equal(retried.result.delivered_to_live_session, null);

    // Calling with a different idempotency key sees closed exchange (`already_replied`).
    const secondReply = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: "duplicate attempt",
      idempotency_key: "stage1-reply-other-key",
    });
    assert.equal(secondReply.ok, false);
    assert.equal(secondReply.error.code, "already_replied");

    await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-stage1-a");
    assert.equal((discordState(workspaceA).messages ?? []).length, msgCountBeforeRetry);
    assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);
    assert.equal(reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).filter((e) => e === "✅").length, 1);
    await assertLedgerOk(workspaceA);
    await assertLedgerOk(workspaceB);
  }

  // Stage 2: B killed BETWEEN two parts of a multi-part Peer Channel reply.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      idempotencyKey: "stage2-req",
    });

    const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
    // Skip reply part 1, hold reply part 2.
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath, skip: 1 });

    const replyLiteral = `REPLY-START\n${"x".repeat(1700)}\nREPLY-MIDDLE\n${"y".repeat(1200)}\nREPLY-END`;
    betaWin1.send({
      type: "request",
      id: "reply-stage-2",
      op: "agent_reply",
      args: {
        request_id: requestId,
        text: replyLiteral,
        idempotency_key: "stage2-reply-idem",
      },
    });

    await waitForHoldHit(workspaceB, peerPostPath);

    const peerReplyBeforeKill = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
    );
    assert.equal(peerReplyBeforeKill.length, 1, `expected only reply part 1 before kill: ${JSON.stringify(peerReplyBeforeKill)}`);
    const replyPart1Id = peerReplyBeforeKill[0].id;
    const replierRecsBeforeKill = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
    );
    assert.equal(replierRecsBeforeKill.length, 2, `expected 2 replier record chunks before kill`);
    assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply").length, 0);

    await betaWin1.close();
    routerB = await crashAndRestartRouter(workspaceB, routerB);
    await assertLedgerOk(workspaceB);

    const replyOnA = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha multi-part reply: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(replyOnA.text, replyLiteral);

    await waitFor(() => {
      const discord = discordState(workspaceA);
      const replierChunk1 = (discord.messages ?? []).find((m) => m.id === replierRecsBeforeKill[0].id);
      const bMarks = reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN);
      return replierChunk1?.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${replyPart1Id})`)
        && bMarks.includes("✅");
    }, () => `B replier chunk 1 linked and ✅ placed after multi-part recovery`);

    await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-stage2-a");
    const peerReplyAfter = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
    );
    assert.equal(peerReplyAfter.length, 2);
    assert.equal(peerReplyAfter[0].id, replyPart1Id);
    assert.ok(peerReplyAfter[1].content.startsWith(`-# ⇄ Agent Reply · ${requestId} · part 2/2\n`));

    const replierRecsAfter = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
    );
    assert.equal(replierRecsAfter.length, 2);
    assert.equal(replierRecsAfter[0].id, replierRecsBeforeKill[0].id);
    assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);

    // Retried agent_reply with same idempotency key after B's restart returns original result and posts nothing new.
    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const retried = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "stage2-reply-idem",
    });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.result.request_id, requestId);
    assert.equal(retried.result.peer, true);
    assert.equal(retried.result.machine, "mac");
    await assertLedgerOk(workspaceB);
  }

  // Stage 3: B killed AFTER Peer Channel reply parts landed and BEFORE link edit and ✅.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      idempotencyKey: "stage3-req",
    });

    // First hold Peer Channel POST briefly (short retryAfter) so we can read the replier record's message ID, then switch hold to PATCH.
    const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath, retryAfter: 0.1, count: 1 });

    const replyLiteral = "Reply recovered before link edit and ✅";
    betaWin1.send({
      type: "request",
      id: "reply-stage-3",
      op: "agent_reply",
      args: {
        request_id: requestId,
        text: replyLiteral,
        idempotency_key: "stage3-reply-idem",
      },
    });

    await waitForHoldHit(workspaceB, peerPostPath);
    const replierRec = (discordState(workspaceA).messages ?? []).find(
      (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
    );
    assert.ok(replierRec, "replier record should exist before peer post");

    // Switch hold from Peer Channel POST to webhook PATCH on replierRec (and keep retryAfter short on first release).
    const patchPath = webhookEditPath(workspaceB, "beta-win-channel", replierRec.id);
    holdDiscordPath(workspaceB, { method: "PATCH", apiPath: patchPath });

    // Wait for B to post Peer Channel reply and hit the PATCH hold (before link edit and before ✅).
    await waitForHoldHit(workspaceB, patchPath);

    const peerReplyBeforeKill = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
    );
    assert.equal(peerReplyBeforeKill.length, 1);
    const replyPart1Id = peerReplyBeforeKill[0].id;
    assert.equal(reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("✅"), false);

    await betaWin1.close();
    routerB = await crashAndRestartRouter(workspaceB, routerB);
    await assertLedgerOk(workspaceB);

    await waitFor(() => {
      const discord = discordState(workspaceA);
      const updated = (discord.messages ?? []).find((m) => m.id === replierRec.id);
      const bMarks = reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN);
      return updated?.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${replyPart1Id})`)
        && bMarks.includes("✅");
    }, () => `B completed link edit and ✅ after restart`);

    const replyOnA = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply event: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(replyOnA.text, replyLiteral);

    await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-stage3-a");
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      ).length,
      1,
    );
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
      ).length,
      1,
    );
    assert.equal(reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).filter((e) => e === "✅").length, 1);
    assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);
    await assertLedgerOk(workspaceA);
    await assertLedgerOk(workspaceB);
  }
});

test("reply whose last part lands after the expiry instant because of B's restart ends as late: request_expired for the caller, ⚠️ on B's two records, and nothing delivered on A", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const baseMs = Date.now();
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "2000",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "100",
  };
  await startRouter(workspaceA, { env });
  let routerB = await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const { requestId, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
    text: "Request whose reply becomes late after B restart",
    idempotencyKey: "late-restart-req",
    timeoutMinutes: 1,
  });

  // Part 1 of the multi-part reply lands before expiry (baseMs + 500 <= baseMs + 2000); hold part 2.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 500;
  });
  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath, skip: 1 });

  const replyLiteral = `LATE-START\n${"m".repeat(1700)}\nLATE-MIDDLE\n${"n".repeat(1200)}\nLATE-END`;
  betaWin1.send({
    type: "request",
    id: "reply-late-1",
    op: "agent_reply",
    args: {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "late-restart-reply-idem",
    },
  });

  await waitForHoldHit(workspaceB, peerPostPath);

  const replierRecsBeforeKill = (discordState(workspaceA).messages ?? []).filter(
    (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
  );
  assert.equal(replierRecsBeforeKill.length, 2);
  const replierChunk1Id = replierRecsBeforeKill[0].id;
  const peerReplyPart1 = (discordState(workspaceA).messages ?? []).find(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
  );
  assert.ok(peerReplyPart1);

  // Kill B, advance Discord's clock PAST the expiry instant (baseMs + 2000), then restart B.
  await betaWin1.close();
  killRouter(routerB);
  await routerB.closed;
  clearDiscordHolds(workspaceB);
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 3000;
  });

  routerB = await startRouter(workspaceB, { env });
  const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Caller retries with the SAME idempotency key -> gets request_expired (never ok: true).
  const retried = await betaWin2.request("agent_reply", {
    request_id: requestId,
    text: replyLiteral,
    idempotency_key: "late-restart-reply-idem",
  });
  assert.equal(retried.ok, false, JSON.stringify(retried));
  assert.equal(retried.error.code, "request_expired");

  // Both of B's records (request record and replier-side record) get ⚠️, and no ✅.
  await waitFor(() => {
    const discord = discordState(workspaceA);
    const reqMarks = reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN);
    const repMarks = reactionsByTokenOn(discord, "beta-win-channel", replierChunk1Id, WIN_TOKEN);
    return reqMarks.includes("⚠️") && repMarks.includes("⚠️");
  }, () => `⚠️ on B's two records`);

  const discordAfterB = discordState(workspaceA);
  assert.deepEqual(
    reactionsByTokenOn(discordAfterB, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN),
    ["⚠️"],
  );
  assert.deepEqual(
    reactionsByTokenOn(discordAfterB, "beta-win-channel", replierChunk1Id, WIN_TOKEN),
    ["⚠️"],
  );

  // On A: the late reply is ignored (nothing delivered as reply, no 📥, no reply record in alpha-channel),
  // and A expires the request instead.
  const expiredNoticeOnA = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha expired notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(expiredNoticeOnA.outcome, "expired");

  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-late-reply-a");
  assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 0);
  const discordFinal = discordState(workspaceA);
  assert.equal(
    (discordFinal.messages ?? []).filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId)).length,
    0,
  );
  assert.equal(reactionsByTokenOn(discordFinal, PEER_CHANNEL_ID, peerReplyPart1.id, MAC_TOKEN).includes("📥"), false);

  // Restart B once more: ledger ok, closed exchange stays closed, no duplicate marks or posts.
  const totalMsgsBefore = (discordFinal.messages ?? []).length;
  await betaWin2.close();
  await routerB.stop();
  routerB = await startRouter(workspaceB, { env });
  const statusB = await assertLedgerOk(workspaceB);
  assert.equal(statusB.agent_messages.open_requests.length, 0);
  const betaWin3 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const retriedAgain = await betaWin3.request("agent_reply", {
    request_id: requestId,
    text: replyLiteral,
    idempotency_key: "late-restart-reply-idem",
  });
  assert.equal(retriedAgain.ok, false);
  assert.equal(retriedAgain.error.code, "request_expired");
  assert.equal((discordState(workspaceA).messages ?? []).length, totalMsgsBefore);
  await assertLedgerOk(workspaceA);
});

test("A killed after journalling a taken reply before 📥, before receiver-side record, before ✅, and before re-pointed link and delivery recovers each step once and delivers to the same launch on reconnect", async () => {
  const stages = [
    { name: "before 📥", holdKind: "taken-mark" },
    { name: "before receiver-side record", holdKind: "receiver-record" },
    { name: "before ✅", holdKind: "sender-check-mark" },
    { name: "before re-pointed link and delivery", holdKind: "repoint-link" },
  ];

  for (const stage of stages) {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    let routerA = await startRouter(workspaceA);
    await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, senderReqMsg, receiverReqMsg } = await sendAndDeliverPeerRequest(
      workspaceA,
      workspaceB,
      alpha1,
      betaWin,
      { idempotencyKey: `a-taken-reply-${stage.holdKind}` },
    );

    // Pause A's gateway while B replies so we can set the exact hold on A before A processes the reply.
    holdGatewayDown(workspaceA, MAC_BOT_ID);
    const replyLiteral = `Taken reply recovered (${stage.name})`;
    const replied = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: `b-reply-${stage.holdKind}`,
    });
    assert.equal(replied.ok, true, JSON.stringify(replied));

    const peerReplyPart1 = await waitFor(() => {
      const msgs = (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      );
      return msgs[0] ?? null;
    }, () => `peer reply part 1 for ${stage.name}`);

    const replierRec = (discordState(workspaceA).messages ?? []).find(
      (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
    );
    assert.ok(replierRec);

    let hold;
    if (stage.holdKind === "taken-mark") {
      hold = {
        method: "PUT",
        apiPath: `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${peerReplyPart1.id}/reactions/${encodeURIComponent("📥")}/@me`,
      };
    } else if (stage.holdKind === "receiver-record") {
      hold = {
        method: "POST",
        apiPath: "/api/v10/channels/alpha-channel/messages",
      };
    } else if (stage.holdKind === "sender-check-mark") {
      hold = {
        method: "PUT",
        apiPath: `/api/v10/channels/alpha-channel/messages/${senderReqMsg.id}/reactions/${encodeURIComponent("✅")}/@me`,
      };
    } else {
      hold = {
        method: "PATCH",
        apiPath: webhookEditPath(workspaceA, "alpha-channel", senderReqMsg.id),
      };
    }

    holdDiscordPath(workspaceA, hold);
    // Disconnect alpha before waking A so delivery cannot occur before the kill either.
    await alpha1.close();
    await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");
    await waitForHoldHit(workspaceA, hold.apiPath);

    if (stage.holdKind === "taken-mark") {
      assert.equal(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerReplyPart1.id, MAC_TOKEN).includes("📥"), false);
    } else if (stage.holdKind === "receiver-record") {
      assert.equal(
        (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId)).length,
        0,
      );
    } else if (stage.holdKind === "sender-check-mark") {
      assert.equal(reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("✅"), false);
    } else {
      const currentSender = (discordState(workspaceA).messages ?? []).find((m) => m.id === senderReqMsg.id);
      assert.equal(
        currentSender?.content.includes(`[counterpart](https://discord.com/channels/guild-id/beta-win-channel/${receiverReqMsg.id})`),
        false,
      );
    }

    routerA = await crashAndRestartRouter(workspaceA, routerA);
    const statusA = await assertLedgerOk(workspaceA);
    assert.equal(statusA.agent_messages.open_requests.length, 0);

    // A completes 📥, receiver-side reply record (linked to B's replier record), ✅ on A's request record,
    // and re-points A's request record link to B's request record — each once.
    await waitFor(() => {
      const discord = discordState(workspaceA);
      const taken = reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerReplyPart1.id, MAC_TOKEN);
      const replyRecs = (discord.messages ?? []).filter(
        (m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
      );
      const reqMarks = reactionsByTokenOn(discord, "alpha-channel", senderReqMsg.id, MAC_TOKEN);
      const repointed = (discord.messages ?? []).find((m) => m.id === senderReqMsg.id);
      return taken.includes("📥")
        && replyRecs.length === 1
        && replyRecs[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/beta-win-channel/${replierRec.id})`)
        && reqMarks.includes("✅")
        && repointed?.content.includes(`[counterpart](https://discord.com/channels/guild-id/beta-win-channel/${receiverReqMsg.id})`);
    }, () => `A recovered all reply steps for ${stage.name}`);

    // A different launch does not receive the reply.
    writeProjectKey(workspaceA, "alpha", "alpha-different-launch-key");
    const alphaOther = await connectAgentProject(workspaceA, "alpha", "alpha-different-launch-key");
    await fenceOwnerMessage(workspaceA, alphaOther, "alpha-channel", `fence-other-${stage.holdKind}`);
    assert.deepEqual(alphaOther.events.filter((e) => e.event === "agent_message"), []);
    await alphaOther.close();

    // Reconnecting the sender's same launch delivers the reply once with exact literal text.
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    const alphaSame = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const replyEv = await waitFor(
      () => alphaSame.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha same-launch reply (${stage.name}): ${JSON.stringify(alphaSame.events)}`,
    );
    assert.equal(replyEv.text, replyLiteral);
    assert.equal(replyEv.from.machine, "win");
    assert.equal(replyEv.from.project, "beta-win");
    assert.equal((await alphaSame.request("agent_message_ack", { delivery_id: replyEv.delivery_id })).ok, true);

    await fenceOwnerMessage(workspaceA, alphaSame, "alpha-channel", `fence-same-${stage.holdKind}`);
    const discordFinal = discordState(workspaceA);
    assert.equal(reactionsByTokenOn(discordFinal, PEER_CHANNEL_ID, peerReplyPart1.id, MAC_TOKEN).filter((e) => e === "📥").length, 1);
    assert.equal(
      (discordFinal.messages ?? []).filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId)).length,
      1,
    );
    assert.equal(reactionsByTokenOn(discordFinal, "alpha-channel", senderReqMsg.id, MAC_TOKEN).filter((e) => e === "✅").length, 1);
    assert.equal(alphaSame.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);

    await alphaSame.close();
    await betaWin.close();
    await assertLedgerOk(workspaceA);
    await assertLedgerOk(workspaceB);
  }
});

test("A killed after journalling a refusal mark and before ⚠️ and the notice recovers with one ⚠️ and one failed notice", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({ winAccepts: [] });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  let routerA = await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  holdGatewayDown(workspaceB, WIN_BOT_ID);

  const sent = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Refused by peer while A crashes before ⚠️ and notice",
    idempotency_key: "a-refusal-crash-req",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const peerReqPart1 = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId),
    );
    return msgs[0] ?? null;
  }, () => `peer request part 1 for ${requestId}`);

  const senderReqMsg = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId),
    );
    return msgs[0]?.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerReqPart1.id})`)
      ? msgs[0]
      : null;
  }, () => `linked sender request record for ${requestId}`);

  const warnPath = `/api/v10/channels/alpha-channel/messages/${senderReqMsg.id}/reactions/${encodeURIComponent("⚠️")}/@me`;
  holdDiscordPath(workspaceA, { method: "PUT", apiPath: warnPath });
  await alpha1.close();

  // Wake B -> B refuses with 🚫 -> A journals refusal mark & failed, then hits the hold before ⚠️ and notice.
  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");
  await waitForHoldHit(workspaceA, warnPath);

  assert.equal(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerReqPart1.id, WIN_TOKEN).includes("🚫"), true);
  assert.equal(reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("⚠️"), false);

  routerA = await crashAndRestartRouter(workspaceA, routerA);
  const statusA = await assertLedgerOk(workspaceA);
  assert.equal(statusA.agent_messages.open_requests.length, 0);

  await waitFor(
    () => reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("⚠️"),
    () => `⚠️ placed on A's sender record after restart`,
  );

  const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const notice = await waitFor(
    () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha failed notice after restart: ${JSON.stringify(alpha2.events)}`,
  );
  assert.equal(notice.outcome, "failed");
  assert.equal(notice.code, "not_accepted");
  assert.match(notice.text, /win/);
  assert.match(notice.text, /not_accepted/);
  assert.equal((await alpha2.request("agent_message_ack", { delivery_id: notice.delivery_id })).ok, true);

  await fenceOwnerMessage(workspaceA, alpha2, "alpha-channel", "fence-a-refusal-1");
  assert.equal(reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).filter((e) => e === "⚠️").length, 1);
  assert.equal(alpha2.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);

  // Restart A again: closed exchange stays closed with no second ⚠️ or notice.
  await alpha2.close();
  await routerA.stop();
  routerA = await startRouter(workspaceA);
  const statusA2 = await assertLedgerOk(workspaceA);
  assert.equal(statusA2.agent_messages.open_requests.length, 0);
  const alpha3 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  await fenceOwnerMessage(workspaceA, alpha3, "alpha-channel", "fence-a-refusal-2");
  assert.equal(reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).filter((e) => e === "⚠️").length, 1);
  assert.deepEqual(alpha3.events.filter((e) => e.event === "agent_message"), []);
  await assertLedgerOk(workspaceB);
});

test("A killed while expiring a peer request after the Peer Channel read and before the notice gets one ⚠️ and one expiry notice, or delivers a timely reply instead", async () => {
  // Part A: no timely reply — A reads Peer Channel, journals expired, and is killed before ⚠️ and expiry notice.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const baseMs = Date.now();
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs;
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "1500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "100",
    };
    let routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, senderReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha1, betaWin, {
      text: "Expiring peer request where A crashes before notice",
      idempotencyKey: "a-expire-crash-req",
      timeoutMinutes: 1,
    });

    const warnPath = `/api/v10/channels/alpha-channel/messages/${senderReqMsg.id}/reactions/${encodeURIComponent("⚠️")}/@me`;
    holdDiscordPath(workspaceA, { method: "PUT", apiPath: warnPath });
    await alpha1.close();

    // Advance Discord clock past expiry + guard; A reads Peer Channel, journals expired, and hits the hold on ⚠️.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs + 2500;
    });
    await waitForHoldHit(workspaceA, warnPath);
    assert.equal(reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("⚠️"), false);

    routerA = await crashAndRestartRouter(workspaceA, routerA, { env });
    const statusA = await assertLedgerOk(workspaceA);
    assert.equal(statusA.agent_messages.open_requests.length, 0);

    await waitFor(
      () => reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("⚠️"),
      () => `⚠️ placed on A's sender record after expiry restart`,
    );

    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const notice = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha expired notice after restart: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(notice.outcome, "expired");
    assert.equal((await alpha2.request("agent_message_ack", { delivery_id: notice.delivery_id })).ok, true);

    await fenceOwnerMessage(workspaceA, alpha2, "alpha-channel", "fence-a-expire-none");
    assert.equal(reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).filter((e) => e === "⚠️").length, 1);
    assert.equal(alpha2.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);
    await alpha2.close();
    await betaWin.close();
    await assertLedgerOk(workspaceA);
    await assertLedgerOk(workspaceB);
  }

  // Part B: a timely reply was in the Peer Channel when A was expiring and killed after reading Peer Channel —
  // after restart the timely reply is delivered instead of expiring.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const baseMs = Date.now();
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs;
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "1500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "100",
    };
    let routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, senderReqMsg, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha1, betaWin, {
      text: "Expiring peer request with a timely reply in Peer Channel",
      idempotencyKey: "a-expire-timely-req",
      timeoutMinutes: 1,
    });

    // Hold A's gateway down so A misses B's timely reply live; B replies before expiry (baseMs + 800 <= baseMs + 1500).
    holdGatewayDown(workspaceA, MAC_BOT_ID);
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs + 800;
    });

    const replyLiteral = "Timely reply recovered instead of expiry";
    const replied = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "a-expire-timely-reply",
    });
    assert.equal(replied.ok, true, JSON.stringify(replied));

    const peerReplyPart1 = await waitFor(() => {
      const msgs = (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      );
      return msgs[0] ?? null;
    }, () => `peer reply part 1 for timely expiry case`);

    // Hold A right after reading the Peer Channel (on 📥 reaction for the reply found by pre-expiry read).
    const takenPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${peerReplyPart1.id}/reactions/${encodeURIComponent("📥")}/@me`;
    holdDiscordPath(workspaceA, { method: "PUT", apiPath: takenPath });
    await alpha1.close();

    // Advance Discord clock past expiry + guard so A's expiry timer triggers pre-expiry read.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs + 2500;
    });
    await waitForHoldHit(workspaceA, takenPath);

    clearGatewayDown(workspaceA, MAC_BOT_ID);
    routerA = await crashAndRestartRouter(workspaceA, routerA, { env });
    const statusA = await assertLedgerOk(workspaceA);
    assert.equal(statusA.agent_messages.open_requests.length, 0);

    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const replyEv = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha timely reply after expiry-crash restart: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(replyEv.text, replyLiteral);
    assert.equal((await alpha2.request("agent_message_ack", { delivery_id: replyEv.delivery_id })).ok, true);

    await waitFor(() => {
      const discord = discordState(workspaceA);
      const reqMarks = reactionsByTokenOn(discord, "alpha-channel", senderReqMsg.id, MAC_TOKEN);
      const repointed = (discord.messages ?? []).find((m) => m.id === senderReqMsg.id);
      return reqMarks.includes("✅")
        && repointed?.content.includes(`[counterpart](https://discord.com/channels/guild-id/beta-win-channel/${receiverReqMsg.id})`);
    }, () => `A's request record got ✅ and re-pointed link instead of ⚠️`);

    await fenceOwnerMessage(workspaceA, alpha2, "alpha-channel", "fence-a-expire-timely");
    const discordFinal = discordState(workspaceA);
    assert.deepEqual(reactionsByTokenOn(discordFinal, "alpha-channel", senderReqMsg.id, MAC_TOKEN), ["✅"]);
    assert.equal(alpha2.events.filter((e) => e.event === "agent_message" && e.kind === "notice").length, 0);
    assert.equal(alpha2.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);
    await assertLedgerOk(workspaceA);
    await assertLedgerOk(workspaceB);
  }
});

test("B killed at the expiry instant of an unanswered request puts one ⚠️ on its record after restart", async () => {
  // Part A: B journals expired at the expiry instant and is killed right before placing ⚠️ on its record.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const baseMs = Date.now();
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs;
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "1500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "100",
    };
    await startRouter(workspaceA, { env });
    let routerB = await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      text: "Unanswered request where B dies right after journalling expired",
      idempotencyKey: "b-expire-crash-after-journal",
      timeoutMinutes: 1,
    });

    const bWarnPath = `/api/v10/channels/beta-win-channel/messages/${receiverReqMsg.id}/reactions/${encodeURIComponent("⚠️")}/@me`;
    holdDiscordPath(workspaceB, { method: "PUT", apiPath: bWarnPath });

    // Advance Discord clock to the expiry instant; B journals `expired` and hits the hold before ⚠️.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs + 2000;
    });
    await waitForHoldHit(workspaceB, bWarnPath);
    assert.equal(reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("⚠️"), false);

    await betaWin1.close();
    routerB = await crashAndRestartRouter(workspaceB, routerB, { env });
    const statusB = await assertLedgerOk(workspaceB);
    assert.equal(statusB.agent_messages.open_requests.length, 0);

    // B's record gets one ⚠️ after restart, with no notice on B.
    await waitFor(
      () => reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("⚠️"),
      () => `⚠️ placed on B's request record after restart`,
    );

    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const lateReply = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: "too late",
      idempotency_key: "b-expire-late-reply-1",
    });
    assert.equal(lateReply.ok, false);
    assert.equal(lateReply.error.code, "request_expired");

    await fenceOwnerMessage(workspaceB, betaWin2, "beta-win-channel", "fence-b-expire-a");
    assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN), ["⚠️"]);
    assert.equal(betaWin2.events.filter((e) => e.event === "agent_message" && e.kind === "notice").length, 0);
    await alpha.close();
    await betaWin2.close();
    await assertLedgerOk(workspaceB);
  }

  // Part B: B is down across the expiry instant and restarts after expiry — its record gets one ⚠️ after restart.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const baseMs = Date.now();
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs;
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "2000",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "100",
    };
    await startRouter(workspaceA, { env });
    let routerB = await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      text: "Unanswered request where B is down at expiry instant",
      idempotencyKey: "b-expire-crash-before-expiry",
      timeoutMinutes: 1,
    });

    await betaWin1.close();
    killRouter(routerB);
    await routerB.closed;
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs + 3000;
    });

    routerB = await startRouter(workspaceB, { env });
    await waitFor(
      () => reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("⚠️"),
      () => `⚠️ placed on B's record after restarting past expiry`,
    );

    const statusB = await assertLedgerOk(workspaceB);
    assert.equal(statusB.agent_messages.open_requests.length, 0);

    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const lateReply = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: "still too late",
      idempotency_key: "b-expire-late-reply-2",
    });
    assert.equal(lateReply.ok, false);
    assert.equal(lateReply.error.code, "request_expired");

    await fenceOwnerMessage(workspaceB, betaWin2, "beta-win-channel", "fence-b-expire-b");
    assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), "beta-win-channel", receiverReqMsg.id, WIN_TOKEN), ["⚠️"]);
    assert.equal(betaWin2.events.filter((e) => e.event === "agent_message" && e.kind === "notice").length, 0);
    await assertLedgerOk(workspaceA);
    await assertLedgerOk(workspaceB);
  }
});

test("gateway resume during recovery and Router restart during catch-up add no second record, mark, notice, or delivery on either machine", async () => {
  // Part A: gateway resume during recovery on B (outbound peer reply) and on A (inbound peer reply).
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    let routerA = await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId, senderReqMsg, receiverReqMsg } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha1, betaWin1, {
      idempotencyKey: "resume-during-recovery-req",
    });

    // Kill B mid-reply (after replier record, before Peer Channel reply post).
    const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath });
    const replyLiteral = "Reply surviving gateway resume during recovery";
    betaWin1.send({
      type: "request",
      id: "reply-resume-recovery",
      op: "agent_reply",
      args: {
        request_id: requestId,
        text: replyLiteral,
        idempotency_key: "resume-during-recovery-reply",
      },
    });
    await waitForHoldHit(workspaceB, peerPostPath);

    await betaWin1.close();
    killRouter(routerB);
    await routerB.closed;

    // Hold A's gateway down while B recovers so we can also pause A mid-recovery next.
    holdGatewayDown(workspaceA, MAC_BOT_ID);

    // Restart B with a hold on Peer Channel POST so B pauses mid-recovery; fire shardResume during B's recovery.
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath, retryAfter: 0.2, count: 1 });
    routerB = await startRouter(workspaceB);
    await waitForHoldHit(workspaceB, peerPostPath);
    await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");

    const peerReplyPart1 = await waitFor(() => {
      const msgs = (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      );
      return msgs[0] ?? null;
    }, () => `peer reply posted by B after resume during recovery`);

    await waitFor(() => {
      const discord = discordState(workspaceA);
      const replierRecs = (discord.messages ?? []).filter(
        (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
      );
      return replierRecs.length === 1
        && replierRecs[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerReplyPart1.id})`)
        && reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("✅");
    }, () => `B completed reply recovery cleanly`);

    // Now wake A with a hold on A's receiver-side reply record, kill A mid-reply-publish, restart A with a brief hold,
    // and fire shardResume during A's recovery!
    const alphaBotPostPath = "/api/v10/channels/alpha-channel/messages";
    holdDiscordPath(workspaceA, { method: "POST", apiPath: alphaBotPostPath });
    await alpha1.close();
    await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");
    await waitForHoldHit(workspaceA, alphaBotPostPath);

    killRouter(routerA);
    await routerA.closed;

    holdDiscordPath(workspaceA, { method: "POST", apiPath: alphaBotPostPath, retryAfter: 0.2, count: 1 });
    routerA = await startRouter(workspaceA);
    await waitForHoldHit(workspaceA, alphaBotPostPath);
    await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");

    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const replyEv = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply after resume during recovery: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(replyEv.text, replyLiteral);
    assert.equal((await alpha2.request("agent_message_ack", { delivery_id: replyEv.delivery_id })).ok, true);

    await waitFor(() => {
      const discord = discordState(workspaceA);
      const senderUpdated = (discord.messages ?? []).find((m) => m.id === senderReqMsg.id);
      return reactionsByTokenOn(discord, "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("✅")
        && senderUpdated?.content.includes(`[counterpart](https://discord.com/channels/guild-id/beta-win-channel/${receiverReqMsg.id})`);
    }, () => `A completed reply recovery cleanly`);

    await fenceOwnerMessage(workspaceA, alpha2, "alpha-channel", "fence-resume-recovery-a");
    const discordFinal = discordState(workspaceA);
    assert.equal(
      (discordFinal.messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId)).length,
      1,
    );
    assert.equal(
      (discordFinal.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId)).length,
      1,
    );
    assert.equal(
      (discordFinal.messages ?? []).filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId)).length,
      1,
    );
    assert.deepEqual(reactionsByTokenOn(discordFinal, PEER_CHANNEL_ID, peerReplyPart1.id, MAC_TOKEN), ["📥"]);
    assert.deepEqual(reactionsByTokenOn(discordFinal, "alpha-channel", senderReqMsg.id, MAC_TOKEN), ["✅"]);
    assert.deepEqual(reactionsByTokenOn(discordFinal, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN), ["✅"]);
    assert.equal(alpha2.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);

    const statusA = await assertLedgerOk(workspaceA);
    const statusB = await assertLedgerOk(workspaceB);
    assert.equal(statusA.agent_messages.open_requests.length, 0);
    assert.equal(statusB.agent_messages.open_requests.length, 0);
    await alpha2.close();
  }

  // Part B: Router restart during catch-up on B (requests) and on A (replies).
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    let routerA = await startRouter(workspaceA);
    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    // B is stopped while A posts two peer requests into the Peer Channel.
    const send1 = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: "Catch-up request one",
      idempotency_key: "catchup-crash-req-1",
    });
    const send2 = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: "Catch-up request two",
      idempotency_key: "catchup-crash-req-2",
    });
    assert.equal(send1.ok, true);
    assert.equal(send2.ok, true);
    const req1Id = send1.result.request_id;
    const req2Id = send2.result.request_id;

    await waitFor(() => {
      const msgs = (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID);
      return msgs.some((m) => m.content.includes(req1Id)) && msgs.some((m) => m.content.includes(req2Id));
    }, () => `both peer requests posted before B starts`);

    // Start B with a hold on beta-win-channel bot POST so B journals req1 during startup catch-up and pauses mid-catch-up.
    const betaBotPostPath = "/api/v10/channels/beta-win-channel/messages";
    holdDiscordPath(workspaceB, { method: "POST", apiPath: betaBotPostPath });
    let routerB = await startRouter(workspaceB, { env: { CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS: "5000" } });
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    await waitForHoldHit(workspaceB, betaBotPostPath);

    // Kill B right during catch-up, clear hold, and restart B.
    await betaWin1.close();
    routerB = await crashAndRestartRouter(workspaceB, routerB, { env: { CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS: "5000" } });
    await assertLedgerOk(workspaceB);

    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const delivered1 = await waitFor(
      () => betaWin2.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req1Id),
      () => `beta-win req1 after catch-up restart: ${JSON.stringify(betaWin2.events)}`,
    );
    const delivered2 = await waitFor(
      () => betaWin2.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req2Id),
      () => `beta-win req2 after catch-up restart: ${JSON.stringify(betaWin2.events)}`,
    );
    assert.equal(delivered1.text, "Catch-up request one");
    assert.equal(delivered2.text, "Catch-up request two");
    assert.equal((await betaWin2.request("agent_message_ack", { delivery_id: delivered1.delivery_id })).ok, true);
    assert.equal((await betaWin2.request("agent_message_ack", { delivery_id: delivered2.delivery_id })).ok, true);

    await fenceOwnerMessage(workspaceB, betaWin2, "beta-win-channel", "fence-catchup-crash-b");
    assert.equal(betaWin2.events.filter((e) => e.event === "agent_message" && e.request_id === req1Id).length, 1);
    assert.equal(betaWin2.events.filter((e) => e.event === "agent_message" && e.request_id === req2Id).length, 1);
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(req1Id)).length,
      1,
    );
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(req2Id)).length,
      1,
    );

    // Now stop A while B replies to BOTH requests.
    await alpha1.close();
    await routerA.stop();

    const rep1 = await betaWin2.request("agent_reply", {
      request_id: req1Id,
      text: "Catch-up reply one",
      idempotency_key: "catchup-crash-rep-1",
    });
    const rep2 = await betaWin2.request("agent_reply", {
      request_id: req2Id,
      text: "Catch-up reply two",
      idempotency_key: "catchup-crash-rep-2",
    });
    assert.equal(rep1.ok, true, JSON.stringify(rep1));
    assert.equal(rep2.ok, true, JSON.stringify(rep2));

    // Start A with a hold on alpha-channel bot POST so A journals reply 1 during startup catch-up and pauses mid-catch-up.
    const alphaBotPostPath = "/api/v10/channels/alpha-channel/messages";
    holdDiscordPath(workspaceA, { method: "POST", apiPath: alphaBotPostPath });
    routerA = await startRouter(workspaceA);
    await waitForHoldHit(workspaceA, alphaBotPostPath);

    // Kill A right during catch-up, clear hold, and restart A.
    routerA = await crashAndRestartRouter(workspaceA, routerA);
    const statusA = await assertLedgerOk(workspaceA);
    assert.equal(statusA.agent_messages.open_requests.length, 0);

    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const replyEv1 = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === req1Id),
      () => `alpha reply 1 after catch-up restart: ${JSON.stringify(alpha2.events)}`,
    );
    const replyEv2 = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === req2Id),
      () => `alpha reply 2 after catch-up restart: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(replyEv1.text, "Catch-up reply one");
    assert.equal(replyEv2.text, "Catch-up reply two");
    assert.equal((await alpha2.request("agent_message_ack", { delivery_id: replyEv1.delivery_id })).ok, true);
    assert.equal((await alpha2.request("agent_message_ack", { delivery_id: replyEv2.delivery_id })).ok, true);

    await fenceOwnerMessage(workspaceA, alpha2, "alpha-channel", "fence-catchup-crash-a");
    const discordFinal = discordState(workspaceA);
    for (const reqId of [req1Id, req2Id]) {
      assert.equal(alpha2.events.filter((e) => e.event === "agent_message" && e.request_id === reqId).length, 1);
      assert.equal(
        (discordFinal.messages ?? []).filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(reqId)).length,
        1,
      );
      const senderReq = (discordFinal.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(reqId));
      const peerReply = (discordFinal.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(reqId));
      assert.deepEqual(reactionsByTokenOn(discordFinal, "alpha-channel", senderReq.id, MAC_TOKEN), ["✅"]);
      assert.deepEqual(reactionsByTokenOn(discordFinal, PEER_CHANNEL_ID, peerReply.id, MAC_TOKEN), ["📥"]);
    }
    const statusB = await assertLedgerOk(workspaceB);
    assert.equal(statusB.agent_messages.open_requests.length, 0);
  }
});

test("a same-key agent_reply retry after B restarts returns the original result even when recovery or gateway login exceeds the ready wait, while a different key gets already_replied", async () => {
  // Part A: recovery holds the exchange lock longer than CCDM_ROUTER_AGENT_MESSAGE_READY_WAIT_MS.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      idempotencyKey: "n4-slow-recovery-req",
    });

    const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath });
    const replyLiteral = "Reply whose recovery outlasts ready wait";
    betaWin1.send({
      type: "request",
      id: "reply-n4-a",
      op: "agent_reply",
      args: {
        request_id: requestId,
        text: replyLiteral,
        idempotency_key: "n4-slow-recovery-idem",
      },
    });
    await waitForHoldHit(workspaceB, peerPostPath);

    await betaWin1.close();
    killRouter(routerB);
    await routerB.closed;

    // Hold the Peer Channel POST for 350 ms on restart while ready wait is 50 ms so
    // waitForReplyReady times out while recovery still holds the exchange lock.
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath, retryAfter: 0.35, count: 1 });
    routerB = await startRouter(workspaceB, {
      env: { CCDM_ROUTER_AGENT_MESSAGE_READY_WAIT_MS: "50" },
    });
    await waitForHoldHit(workspaceB, peerPostPath);

    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const retried = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "n4-slow-recovery-idem",
    }, 10000);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.result.request_id, requestId);
    assert.equal(retried.result.peer, true);
    assert.equal(retried.result.machine, "mac");
    assert.equal(retried.result.delivered_to_live_session, null);

    // Repeating with the same key still returns the original success (no sticky already_replied).
    const retriedAgain = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "n4-slow-recovery-idem",
    });
    assert.equal(retriedAgain.ok, true, JSON.stringify(retriedAgain));
    assert.equal(retriedAgain.result.request_id, requestId);

    // A different key on the already-answered request still gets already_replied.
    const diffKey = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: "Different reply key",
      idempotency_key: "n4-slow-recovery-other-key",
    });
    assert.equal(diffKey.ok, false, JSON.stringify(diffKey));
    assert.equal(diffKey.error.code, "already_replied");

    // Restart B again and confirm no sticky already_replied refusal was journalled under the original key.
    await betaWin2.close();
    routerB = await crashAndRestartRouter(workspaceB, routerB);
    const betaWin3 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const retriedAfterSecondRestart = await betaWin3.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "n4-slow-recovery-idem",
    });
    assert.equal(retriedAfterSecondRestart.ok, true, JSON.stringify(retriedAfterSecondRestart));
    assert.equal(retriedAfterSecondRestart.result.request_id, requestId);

    const replyOnA = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply event: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(replyOnA.text, replyLiteral);
    await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-n4-a");
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      ).length,
      1,
    );
    assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);

    await alpha.close();
    await betaWin3.close();
    await assertLedgerOk(workspaceB);
  }

  // Part B: gateway login itself takes longer than CCDM_ROUTER_AGENT_MESSAGE_READY_WAIT_MS
  // and the same-key retry arrives before gateway login finishes.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const { requestId } = await sendAndDeliverPeerRequest(workspaceA, workspaceB, alpha, betaWin1, {
      idempotencyKey: "n4-slow-login-req",
    });

    const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
    holdDiscordPath(workspaceB, { method: "POST", apiPath: peerPostPath });
    const replyLiteral = "Reply while gateway login is slow";
    betaWin1.send({
      type: "request",
      id: "reply-n4-b",
      op: "agent_reply",
      args: {
        request_id: requestId,
        text: replyLiteral,
        idempotency_key: "n4-slow-login-idem",
      },
    });
    await waitForHoldHit(workspaceB, peerPostPath);

    await betaWin1.close();
    killRouter(routerB);
    await routerB.closed;
    clearDiscordHolds(workspaceB);

    // Delay gateway ready by 500 ms while ready wait is 50 ms, and start B without waiting for ready.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.readyDelayMs = 500;
    });
    routerB = await startRouter(workspaceB, {
      waitForReady: false,
      env: { CCDM_ROUTER_AGENT_MESSAGE_READY_WAIT_MS: "50" },
    });

    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const retried = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "n4-slow-login-idem",
    }, 10000);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.result.request_id, requestId);
    assert.equal(retried.result.peer, true);
    assert.equal(retried.result.machine, "mac");

    await routerB.waitForOutput(/router ready/);

    const diffKey = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: "Different reply key after slow login",
      idempotency_key: "n4-slow-login-other-key",
    });
    assert.equal(diffKey.ok, false, JSON.stringify(diffKey));
    assert.equal(diffKey.error.code, "already_replied");

    const replyOnA = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply event after slow login: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(replyOnA.text, replyLiteral);
    await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-n4-b");
    assert.equal(
      (discordState(workspaceA).messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      ).length,
      1,
    );
    assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId).length, 1);

    await alpha.close();
    await betaWin2.close();
    await assertLedgerOk(workspaceB);
  }
});

test("B stopped after journalling a peer reply failure and before placing ⚠️ on A's part 1 places ⚠️ once on restart and A fails immediately without waiting for expiry", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  let routerB = await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Default 30-minute timeout so A cannot expire during the test.
  const { requestId, peerReqPart1, senderReqMsg, receiverReqMsg } = await sendAndDeliverPeerRequest(
    workspaceA,
    workspaceB,
    alpha,
    betaWin,
    { idempotencyKey: "k1-restart-fail-req" },
  );

  // Refuse B's Peer Channel reply POST with a permanent 403 and hold B's peer ⚠️ reaction
  // on A's part 1 so B stops after journalling `failed` (and marking B's own records) but
  // strictly before placing ⚠️ on A's part 1.
  const peerWarnPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${peerReqPart1.id}/reactions/${encodeURIComponent("⚠️")}/@me`;
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restFailures = [
      {
        method: "POST",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 403,
        body: { code: 50013, message: "Missing Permissions" },
      },
    ];
  });
  holdDiscordPath(workspaceB, { method: "PUT", apiPath: peerWarnPath });

  betaWin.send({
    type: "request",
    id: "k1-restart-reply",
    op: "agent_reply",
    args: {
      request_id: requestId,
      text: "Reply whose Peer Channel post fails before B stops",
      idempotency_key: "k1-restart-fail-rep",
    },
  });
  await waitForHoldHit(workspaceB, peerWarnPath);

  // Confirm ⚠️ has not been placed on A's part 1 yet, then kill B.
  assert.equal(
    reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerReqPart1.id, WIN_TOKEN).includes("⚠️"),
    false,
  );
  await betaWin.close();
  routerB = await crashAndRestartRouter(workspaceB, routerB);

  // After restart, B must recover B's missing ⚠️ marks AND place ⚠️ on A's part 1.
  await waitFor(() => {
    const discord = discordState(workspaceA);
    const replyRecOnB = (discord.messages ?? []).find(
      (m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(requestId),
    );
    return (
      replyRecOnB
      && reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("⚠️")
      && reactionsByTokenOn(discord, "beta-win-channel", replyRecOnB.id, WIN_TOKEN).includes("⚠️")
      && reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerReqPart1.id, WIN_TOKEN).includes("⚠️")
    );
  }, () => `recovered B ⚠️ marks: ${JSON.stringify(discordState(workspaceA).reactions)}`);

  // A must immediately fail the request and notify alpha with outcome=failed, code=request_failed.
  const failedNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha failed notice after B restart: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(failedNotice.outcome, "failed");
  assert.equal(failedNotice.code, "request_failed");
  assert.match(failedNotice.text, /\bwin\b/);
  assert.match(failedNotice.text, /request_failed/);
  assert.equal((await alpha.request("agent_message_ack", { delivery_id: failedNotice.delivery_id })).ok, true);

  await waitFor(
    () => reactionsByTokenOn(discordState(workspaceA), "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("⚠️"),
    () => `A sender record ⚠️ mark: ${JSON.stringify(discordState(workspaceA).reactions)}`,
  );

  // Restart B a second time and fence A to verify ⚠️ is placed exactly once and no second notice arrives.
  routerB = await crashAndRestartRouter(workspaceB, routerB);
  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-k1-restart-a");

  const peerMarks = reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerReqPart1.id, WIN_TOKEN);
  assert.equal(peerMarks.filter((emoji) => emoji === "⚠️").length, 1, JSON.stringify(peerMarks));
  assert.equal(
    alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
    1,
  );

  await alpha.close();
  const statusA = await assertLedgerOk(workspaceA);
  const statusB = await assertLedgerOk(workspaceB);
  assert.deepEqual(statusA.agent_messages.open_requests, []);
  assert.deepEqual(statusB.agent_messages.open_requests, []);
});

