import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import { replaceFile } from "./support/platform.js";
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

function holdDiscordPath(workspace, { method = "POST", apiPath, retryAfter = 10, count = 1, skip = 0 }) {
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

test("A killed after accepting a peer send and before posting the sender-side record recovers with one record, one Peer Channel set, and one delivery on B", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  let routerA = await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const alphaWebhookPath = webhookExecutePath(workspaceA, "alpha-channel");
  holdDiscordPath(workspaceA, { method: "POST", apiPath: alphaWebhookPath });

  const sent = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Recover before sender-side record",
    idempotency_key: "peer-crash-a-before-sender-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  await waitForHoldHit(workspaceA, alphaWebhookPath);
  assert.equal((discordState(workspaceA).messages ?? []).length, 0);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message").length, 0);

  await alpha1.close();
  routerA = await crashAndRestartRouter(workspaceA, routerA);
  await assertLedgerOk(workspaceA);

  const delivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win recovered request: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(delivered.text, "Recover before sender-side record");
  assert.equal(delivered.from.machine, "mac");
  assert.equal(delivered.from.project, "alpha");

  const peerPart1 = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId),
    );
    return msgs.length === 1 ? msgs[0] : null;
  }, () => `one Peer Channel part: ${JSON.stringify(discordState(workspaceA).messages)}`);

  const senderRecord = await waitFor(() => {
    const msgs = (discordState(workspaceA).messages ?? []).filter(
      (m) => m.channelId === "alpha-channel" && m.content.includes(requestId),
    );
    return msgs.length === 1 && msgs[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerPart1.id})`)
      ? msgs[0]
      : null;
  }, () => `linked sender record: ${JSON.stringify(discordState(workspaceA).messages)}`);
  assert.ok(senderRecord);

  await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "fence-a-before-sender");
  const allMsgs = discordState(workspaceA).messages ?? [];
  assert.equal(allMsgs.filter((m) => m.channelId === "alpha-channel" && m.content.includes(requestId)).length, 1);
  assert.equal(allMsgs.filter((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId)).length, 1);
  assert.equal(allMsgs.filter((m) => m.channelId === "beta-win-channel" && m.content.includes(requestId)).length, 1);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);
  await assertLedgerOk(workspaceB);
});

test("A killed between two parts of a multi-part peer request posts each part once in order after restart and B delivers exact literal input", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  let routerA = await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  holdDiscordPath(workspaceA, { method: "POST", apiPath: peerPostPath, skip: 1 });

  const literalText = `START-MULTIPART\n${"a".repeat(1700)}\nMIDDLE-MARKER\n${"b".repeat(1200)}\nEND-MULTIPART`;
  const sent = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: literalText,
    idempotency_key: "peer-crash-a-between-parts-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  await waitForHoldHit(workspaceA, peerPostPath);

  const peerBeforeKill = (discordState(workspaceA).messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId),
  );
  assert.equal(peerBeforeKill.length, 1, `expected only part 1 before kill: ${JSON.stringify(peerBeforeKill)}`);
  const part1Id = peerBeforeKill[0].id;
  const senderBeforeKill = (discordState(workspaceA).messages ?? []).filter(
    (m) => m.channelId === "alpha-channel" && m.content.includes(requestId),
  );
  assert.equal(senderBeforeKill.length, 2, `expected 2 sender record chunks before kill: ${JSON.stringify(senderBeforeKill)}`);
  const senderChunk1Id = senderBeforeKill[0].id;
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message").length, 0);

  await alpha1.close();
  routerA = await crashAndRestartRouter(workspaceA, routerA);
  await assertLedgerOk(workspaceA);

  const delivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win multi-part delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(delivered.text, literalText);

  await waitFor(() => {
    const senderChunk1 = (discordState(workspaceA).messages ?? []).find((m) => m.id === senderChunk1Id);
    return senderChunk1?.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${part1Id})`);
  }, () => `sender chunk 1 linked to ${part1Id}`);

  await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "fence-a-multipart");

  const peerAfter = (discordState(workspaceA).messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId),
  );
  assert.equal(peerAfter.length, 2, `expected 2 parts in order: ${JSON.stringify(peerAfter.map((m) => m.id))}`);
  assert.equal(peerAfter[0].id, part1Id);
  assert.ok(peerAfter[1].content.startsWith(`-# ⇄ Agent Request · ${requestId} · part 2/2\n`));

  const senderAfter = (discordState(workspaceA).messages ?? []).filter(
    (m) => m.channelId === "alpha-channel" && m.content.includes(requestId),
  );
  assert.equal(senderAfter.length, 2);
  assert.equal(senderAfter[0].id, senderChunk1Id);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);
  await assertLedgerOk(workspaceB);
});

test("A killed after posting Peer Channel parts and before the link edit completes the link edit after restart without reposting", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  let routerA = await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Briefly delay Peer Channel POST so we can learn senderMsg.id and arm the PATCH hold before the link edit runs.
  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  holdDiscordPath(workspaceA, { method: "POST", apiPath: peerPostPath, retryAfter: 0.25, count: 1 });

  const sent = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Recover link edit after Peer Channel parts",
    idempotency_key: "peer-crash-a-before-link-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const senderMsg = await waitFor(
    () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === "alpha-channel" && m.content.includes(requestId)),
    () => `sender record for ${requestId}`,
  );
  const patchPath = `${webhookExecutePath(workspaceA, "alpha-channel")}/messages/${senderMsg.id}`;
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.rateLimits.push({ method: "PATCH", path: patchPath, count: 1, retryAfter: 10 });
  });

  await waitForHoldHit(workspaceA, patchPath);

  const peerPart1 = (discordState(workspaceA).messages ?? []).find(
    (m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId),
  );
  assert.ok(peerPart1, "Peer Channel part 1 must already be posted before link edit");
  const senderBeforeKill = (discordState(workspaceA).messages ?? []).find((m) => m.id === senderMsg.id);
  assert.equal(senderBeforeKill.content.includes("[counterpart]("), false, senderBeforeKill.content);

  // Wait for B to receive the request so we can also confirm B never gets a second copy after A restarts.
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win request before A kill: ${JSON.stringify(betaWin.events)}`,
  );

  await alpha1.close();
  routerA = await crashAndRestartRouter(workspaceA, routerA);
  await assertLedgerOk(workspaceA);

  await waitFor(() => {
    const updated = (discordState(workspaceA).messages ?? []).find((m) => m.id === senderMsg.id);
    return updated?.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerPart1.id})`);
  }, () => `edited sender link after A restart: ${JSON.stringify(discordState(workspaceA).messages)}`);

  await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "fence-a-before-link");
  const allMsgs = discordState(workspaceA).messages ?? [];
  assert.equal(allMsgs.filter((m) => m.channelId === "alpha-channel" && m.content.includes(requestId)).length, 1);
  assert.equal(allMsgs.filter((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId)).length, 1);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);
});

test("B killed after journalling a taken request and before 📥, before the record, and before delivery recovers each step once for the same launch while a new launch gets nothing", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  let routerB = await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  let betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // --- (a) Kill B after journalling taken request and BEFORE 📥 ---
  holdGatewayDown(workspaceB, WIN_BOT_ID);
  const send1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "B crash before taken mark",
    idempotency_key: "peer-crash-b-before-mark-1",
  });
  assert.equal(send1.ok, true, JSON.stringify(send1));
  const req1Id = send1.result.request_id;

  const peer1 = await waitFor(
    () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(req1Id)),
    () => `peer1 for ${req1Id}`,
  );
  const sender1 = await waitFor(
    () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === "alpha-channel" && m.content.includes(req1Id)),
    () => `sender1 for ${req1Id}`,
  );
  const takenMarkPath1 = `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${peer1.id}/reactions/${encodeURIComponent("📥")}/@me`;
  holdDiscordPath(workspaceB, { method: "PUT", apiPath: takenMarkPath1 });

  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");
  await waitForHoldHit(workspaceB, takenMarkPath1);

  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peer1.id, WIN_TOKEN), []);
  assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req1Id)).length, 0);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === req1Id).length, 0);

  await betaWin.close();
  routerB = await crashAndRestartRouter(workspaceB, routerB);
  await assertLedgerOk(workspaceB);

  betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const ev1 = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req1Id),
    () => `beta-win recovered req1: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(ev1.text, "B crash before taken mark");
  assert.equal(ev1.from.machine, "mac");
  assert.equal(ev1.post?.channel_id, "beta-win-channel");
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: ev1.delivery_id })).ok, true);

  await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "fence-b-before-mark");
  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peer1.id, WIN_TOKEN), ["📥"]);
  const bRecs1 = (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req1Id));
  assert.equal(bRecs1.length, 1);
  assert.ok(bRecs1[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/alpha-channel/${sender1.id})`), bRecs1[0].content);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === req1Id).length, 1);

  // --- (b) Kill B after 📥 and BEFORE receiver record ---
  const bChannelPostPath = "/api/v10/channels/beta-win-channel/messages";
  holdDiscordPath(workspaceB, { method: "POST", apiPath: bChannelPostPath });

  const send2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "B crash before receiver record",
    idempotency_key: "peer-crash-b-before-record-1",
  });
  assert.equal(send2.ok, true, JSON.stringify(send2));
  const req2Id = send2.result.request_id;

  await waitForHoldHit(workspaceB, bChannelPostPath);
  const peer2 = (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(req2Id));
  const sender2 = (discordState(workspaceA).messages ?? []).find((m) => m.channelId === "alpha-channel" && m.content.includes(req2Id));
  assert.ok(peer2 && sender2);
  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peer2.id, WIN_TOKEN), ["📥"]);
  assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req2Id)).length, 0);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === req2Id).length, 0);

  await betaWin.close();
  routerB = await crashAndRestartRouter(workspaceB, routerB);
  await assertLedgerOk(workspaceB);

  betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const ev2 = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req2Id),
    () => `beta-win recovered req2: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(ev2.text, "B crash before receiver record");
  assert.equal(ev2.post?.channel_id, "beta-win-channel");
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: ev2.delivery_id })).ok, true);

  await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "fence-b-before-record");
  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peer2.id, WIN_TOKEN), ["📥"]);
  const bRecs2 = (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req2Id));
  assert.equal(bRecs2.length, 1);
  assert.ok(bRecs2[0].content.includes(`[counterpart](https://discord.com/channels/guild-id/alpha-channel/${sender2.id})`), bRecs2[0].content);
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === req2Id).length, 1);

  // --- (c) Kill B after posting receiver record chunk 1 and BEFORE delivery; new launch gets nothing, same launch gets one ---
  holdDiscordPath(workspaceB, { method: "POST", apiPath: bChannelPostPath, skip: 1 });
  const literal3 = `B-CRASH-BEFORE-DELIVERY\n${"x".repeat(1700)}\n${"y".repeat(900)}\nEND-3`;
  const send3 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: literal3,
    idempotency_key: "peer-crash-b-before-delivery-1",
  });
  assert.equal(send3.ok, true, JSON.stringify(send3));
  const req3Id = send3.result.request_id;

  await waitForHoldHit(workspaceB, bChannelPostPath);
  const peer3 = (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(req3Id));
  assert.ok(peer3);
  const bRecs3Before = (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req3Id));
  assert.equal(bRecs3Before.length, 1);
  const bChunk1Id = bRecs3Before[0].id;
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === req3Id).length, 0);

  await betaWin.close();
  writeProjectKey(workspaceB, "beta-win", "beta-win-new-launch-key");
  routerB = await crashAndRestartRouter(workspaceB, routerB);
  await assertLedgerOk(workspaceB);

  // New launch connects -> gets NOTHING from before its hello, even as the record finishes posting.
  const betaNewLaunch = await connectAgentProject(workspaceB, "beta-win", "beta-win-new-launch-key");
  await waitFor(
    () => (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req3Id)).length === 2,
    () => `req3 receiver record chunks after restart`,
  );
  await fenceOwnerMessage(workspaceB, betaNewLaunch, "beta-win-channel", "fence-b-new-launch-empty");
  assert.deepEqual(betaNewLaunch.events.filter((e) => e.event === "agent_message"), []);
  await betaNewLaunch.close();

  // Original launch reconnects -> receives req3 once, with original chunk 1 not reposted and one 📥.
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  const betaSameLaunch = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const ev3 = await waitFor(
    () => betaSameLaunch.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req3Id),
    () => `beta-win same launch recovered req3: ${JSON.stringify(betaSameLaunch.events)}`,
  );
  assert.equal(ev3.text, literal3);
  assert.equal(ev3.post?.message_id, bChunk1Id);
  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peer3.id, WIN_TOKEN), ["📥"]);
  const bRecs3After = (discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(req3Id));
  assert.equal(bRecs3After.length, 2);
  assert.equal(bRecs3After[0].id, bChunk1Id);
  await fenceOwnerMessage(workspaceB, betaSameLaunch, "beta-win-channel", "fence-b-same-launch-once");
  assert.equal(betaSameLaunch.events.filter((e) => e.event === "agent_message" && e.request_id === req3Id).length, 1);
});

test("B killed after journalling a refusal and before placing the mark places the mark once after restart with nothing posted on B", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({ winAccepts: [] });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Refused before mark",
    idempotency_key: "peer-crash-b-refusal-mark-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const peerPart1 = await waitFor(
    () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId)),
    () => `Peer Channel part 1 for ${requestId}`,
  );
  const denyMarkPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${peerPart1.id}/reactions/${encodeURIComponent("🚫")}/@me`;
  holdDiscordPath(workspaceB, { method: "PUT", apiPath: denyMarkPath });

  let routerB = await startRouter(workspaceB);
  await waitForHoldHit(workspaceB, denyMarkPath);

  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN), []);
  assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel").length, 0);

  routerB = await crashAndRestartRouter(workspaceB, routerB);
  await assertLedgerOk(workspaceB);

  await waitFor(
    () => reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN).includes("🚫"),
    () => `B placed 🚫 after restart: ${JSON.stringify(discordState(workspaceA).reactions)}`,
  );

  const notice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha failed notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(notice.outcome, "failed");
  assert.equal(notice.code, "not_accepted");

  // Restart B a second time: no second 🚫 reaction and nothing posted on B.
  routerB = await crashAndRestartRouter(workspaceB, routerB);
  await assertLedgerOk(workspaceB);
  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-b-refusal-mark-once");
  assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN), ["🚫"]);
  assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel").length, 0);
});

test("settle delay holds catch-up liveness after B starts: delivers when session reconnects in time, marks 💤 if none connects, and never runs past expiry", async () => {
  // --- (a) Session reconnects inside settle delay -> delivered once, never marked 💤 meanwhile ---
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    const sent = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Wait for reconnecting session",
      idempotency_key: "peer-settle-reconnect-1",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const reqId = sent.result.request_id;

    const peerPart1 = await waitFor(
      () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId)),
      () => `peerPart1 for ${reqId}`,
    );

    await startRouter(workspaceB, { env: { CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS: "2000" } });

    // Wait for startup catch-up to finish on B.
    await waitFor(async () => {
      const status = await assertLedgerOk(workspaceB);
      return status.peer?.last_catch_up_at !== null;
    }, () => "B startup catch-up finished");

    // During the settle delay, B has NOT marked 💤 and A has received no failure notice.
    await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-settle-no-early-offline");
    assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN), []);
    assert.equal(alpha.events.filter((e) => e.event === "agent_message").length, 0);

    // Session reconnects inside the delay -> delivered once with 📥 and never marked 💤.
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    const delivered = await waitFor(
      () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId),
      () => `beta-win delivery during settle delay: ${JSON.stringify(betaWin.events)}`,
    );
    assert.equal(delivered.text, "Wait for reconnecting session");
    assert.equal(delivered.from.machine, "mac");

    await waitFor(
      () => reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN).includes("📥"),
      () => `B placed 📥 after session reconnected`,
    );
    assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN), ["📥"]);
    assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.content.includes(reqId)).length, 1);
  }

  // --- (b) No session reconnects by end of settle delay -> B marks 💤 and A gets target_offline notice ---
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    await startRouter(workspaceA);
    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    const sent = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Nobody reconnects after reboot",
      idempotency_key: "peer-settle-offline-1",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const reqId = sent.result.request_id;

    const peerPart1 = await waitFor(
      () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId)),
      () => `peerPart1 for ${reqId}`,
    );

    await startRouter(workspaceB, { env: { CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS: "500" } });

    await waitFor(
      () => reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN).includes("💤"),
      () => `B placed 💤 after settle delay: ${JSON.stringify(discordState(workspaceA).reactions)}`,
    );
    const notice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId),
      () => `alpha target_offline notice: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(notice.outcome, "failed");
    assert.equal(notice.code, "target_offline");
    assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel").length, 0);
    await assertLedgerOk(workspaceB);
  }

  // --- (c) Settle delay never runs past request expiry ---
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const fastEnv = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "150",
    };
    const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs;
    });
    await startRouter(workspaceA, { env: fastEnv });
    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    const sent = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Expires before long settle delay ends",
      timeout_minutes: 2, // 1000ms
      idempotency_key: "peer-settle-expiry-cap-1",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const reqId = sent.result.request_id;

    const peerPart1 = await waitFor(
      () => (discordState(workspaceA).messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId)),
      () => `peerPart1 for ${reqId}`,
    );

    // Settle delay is 30 s — far longer than the 1000ms expiry.
    await startRouter(workspaceB, {
      env: { ...fastEnv, CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS: "30000" },
    });

    await waitFor(async () => {
      const status = await assertLedgerOk(workspaceB);
      return status.peer?.last_catch_up_at !== null;
    }, () => "B startup catch-up finished before expiry");

    // Advance Discord clock past the 1000ms expiry + 150ms guard while well inside B's 30 s settle delay.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockNowMs = baseMs + 2000;
    });

    const expiredNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId),
      () => `alpha expired notice: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(expiredNotice.outcome, "expired");

    // B did not mark 💤 or 📥, and connecting beta-win now (still inside 30 s) delivers nothing.
    assert.deepEqual(reactionsByTokenOn(discordState(workspaceA), PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN), []);
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
    await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "fence-settle-past-expiry");
    assert.deepEqual(betaWin.events.filter((e) => e.event === "agent_message"), []);
    assert.equal((discordState(workspaceA).messages ?? []).filter((m) => m.channelId === "beta-win-channel").length, 0);
    await assertLedgerOk(workspaceB);
  }
});

test("retried send with the same idempotency key after A's restart returns the original request ID without reposting, and two restarts in a row leave an open peer request answerable", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  let routerA = await startRouter(workspaceA);
  let routerB = await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const sent = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Survive two restarts on both machines",
    idempotency_key: "peer-idem-two-restarts-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const reqId = sent.result.request_id;

  const reqEvent = await waitFor(
    () => betaWin1.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId),
    () => `beta-win initial delivery: ${JSON.stringify(betaWin1.events)}`,
  );
  assert.equal((await betaWin1.request("agent_message_ack", { delivery_id: reqEvent.delivery_id })).ok, true);

  await waitFor(() => {
    const msgs = discordState(workspaceA).messages ?? [];
    const sender = msgs.find((m) => m.channelId === "alpha-channel" && m.content.includes(reqId));
    const peer = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId));
    const receiver = msgs.find((m) => m.channelId === "beta-win-channel" && m.content.includes(reqId));
    return Boolean(sender && peer && receiver && sender.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peer.id})`));
  }, () => "all three initial request records linked");

  const msgCountBeforeRestarts = (discordState(workspaceA).messages ?? []).length;

  await alpha1.close();
  await betaWin1.close();

  // Restart A twice in a row (compaction must keep the open peer exchange).
  await routerA.stop();
  routerA = await startRouter(workspaceA);
  await assertLedgerOk(workspaceA);
  await routerA.stop();
  routerA = await startRouter(workspaceA);
  await assertLedgerOk(workspaceA);

  // Restart B twice in a row (compaction must keep the open peer exchange).
  await routerB.stop();
  routerB = await startRouter(workspaceB);
  await assertLedgerOk(workspaceB);
  await routerB.stop();
  routerB = await startRouter(workspaceB);
  await assertLedgerOk(workspaceB);

  const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Retry with the same idempotency key after A's restarts -> returns original request ID, posts nothing new.
  const retried = await alpha2.request("agent_request", {
    target: "win:beta-win",
    text: "Survive two restarts on both machines",
    idempotency_key: "peer-idem-two-restarts-1",
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.deepEqual(retried.result, sent.result);

  await fenceOwnerMessage(workspaceB, betaWin2, "beta-win-channel", "fence-idem-no-repost");
  assert.equal((discordState(workspaceA).messages ?? []).length, msgCountBeforeRestarts);
  assert.deepEqual(betaWin2.events.filter((e) => e.event === "agent_message"), []);

  // Open peer request is still answerable after two restarts on each machine.
  const replied = await betaWin2.request("agent_reply", {
    request_id: reqId,
    text: "Answered after two restarts",
    idempotency_key: "peer-reply-after-two-restarts-1",
  });
  assert.equal(replied.ok, true, JSON.stringify(replied));
  assert.equal(replied.result.request_id, reqId);
  assert.equal(replied.result.peer, true);
  assert.equal(replied.result.machine, "mac");

  const replyEvent = await waitFor(
    () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId),
    () => `alpha2 reply after two restarts: ${JSON.stringify(alpha2.events)}`,
  );
  assert.equal(replyEvent.text, "Answered after two restarts");
  assert.equal(replyEvent.from.machine, "win");
  assert.equal(replyEvent.from.project, "beta-win");

  const senderReqMsg = (discordState(workspaceA).messages ?? []).find((m) => m.channelId === "alpha-channel" && m.content.includes(reqId));
  const receiverReqMsg = (discordState(workspaceA).messages ?? []).find((m) => m.channelId === "beta-win-channel" && m.content.includes(reqId));
  await waitFor(() => {
    const discord = discordState(workspaceA);
    return reactionsByTokenOn(discord, "alpha-channel", senderReqMsg.id, MAC_TOKEN).includes("✅")
      && reactionsByTokenOn(discord, "beta-win-channel", receiverReqMsg.id, WIN_TOKEN).includes("✅");
  }, () => "both request records marked ✅");
});

test("rate, open-request, and depth limits count peer sends made before a Router restart", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      delta: {
        channel_id: "delta-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
    winProjects: {},
    macExtra: {
      agent_message_limits: {
        requests_per_hour: 2,
        open_requests: 2,
        depth: 2,
      },
    },
    winExtra: {
      agent_message_limits: {
        requests_per_hour: 10,
        open_requests: 10,
        depth: 2,
      },
    },
  });
  // Allow beta-win on B to send to mac:delta for cross-machine depth chaining.
  const regBPath = path.join(workspaceB.repoDir, "registry.json");
  const regB = JSON.parse(fs.readFileSync(regBPath, "utf8"));
  regB.projects["beta-win"].agent_message_targets = ["mac:delta"];
  replaceFile(regBPath, JSON.stringify(regB, null, 2));

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "delta", "delta-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "delta"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const envA = { CCDM_ROUTER_AGENT_MESSAGE_RATE_WINDOW_MS: "60000" };
  let routerA = await startRouter(workspaceA, { env: envA });
  let routerB = await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const delta1 = await connectAgentProject(workspaceA, "delta", "delta-key");
  const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Send 2 peer requests from alpha -> win:beta-win (fills both requests_per_hour=2 and open_requests=2).
  const r1 = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Peer limit send 1",
    idempotency_key: "peer-lim-1",
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.result.depth, 1);

  const r2 = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Peer limit send 2",
    idempotency_key: "peer-lim-2",
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.result.depth, 1);

  for (const reqId of [r1.result.request_id, r2.result.request_id]) {
    const ev = await waitFor(
      () => betaWin1.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId),
      () => `beta-win delivery ${reqId}`,
    );
    assert.equal((await betaWin1.request("agent_message_ack", { delivery_id: ev.delivery_id })).ok, true);
  }

  // 1. Restart A: rate limit counts the 2 peer sends made before restart.
  await alpha1.close();
  await delta1.close();
  await routerA.stop();
  routerA = await startRouter(workspaceA, { env: envA });
  await assertLedgerOk(workspaceA);

  let alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const overRate = await alpha2.request("agent_request", {
    target: "win:beta-win",
    text: "Should exceed rate after restart",
    idempotency_key: "peer-lim-over-rate",
  });
  assert.equal(overRate.ok, false);
  assert.equal(overRate.error.code, "request_rate_exceeded");
  assert.match(overRate.error.message, /requests_per_hour.*2/);

  // 2. Raise requests_per_hour on A and restart A again: open_requests limit counts the 2 open peer sends.
  await alpha2.close();
  await routerA.stop();
  const regAPath = path.join(workspaceA.repoDir, "registry.json");
  const regA = JSON.parse(fs.readFileSync(regAPath, "utf8"));
  regA.agent_message_limits = { requests_per_hour: 10, open_requests: 2, depth: 2 };
  replaceFile(regAPath, JSON.stringify(regA, null, 2));
  routerA = await startRouter(workspaceA, { env: envA });
  await assertLedgerOk(workspaceA);

  alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  let delta2 = await connectAgentProject(workspaceA, "delta", "delta-key");
  const overOpen = await alpha2.request("agent_request", {
    target: "win:beta-win",
    text: "Should exceed open_requests after restart",
    idempotency_key: "peer-lim-over-open",
  });
  assert.equal(overOpen.ok, false);
  assert.equal(overOpen.error.code, "open_requests_exceeded");
  assert.match(overOpen.error.message, /open_requests.*2/);

  // 3. Restart B: depth counts the open inbound peer request (depth 1), so beta-win -> mac:delta is depth 2.
  await betaWin1.close();
  await routerB.stop();
  routerB = await startRouter(workspaceB);
  await assertLedgerOk(workspaceB);

  const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const hop2 = await betaWin2.request("agent_request", {
    target: "mac:delta",
    text: "Cross-machine hop 2 after B restart",
    idempotency_key: "peer-lim-hop-2",
  });
  assert.equal(hop2.ok, true, JSON.stringify(hop2));
  assert.equal(hop2.result.depth, 2);

  const deltaEv = await waitFor(
    () => delta2.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === hop2.result.request_id),
    () => `delta2 hop 2 delivery: ${JSON.stringify(delta2.events)}`,
  );
  assert.equal(deltaEv.depth, 2);
  assert.equal((await delta2.request("agent_message_ack", { delivery_id: deltaEv.delivery_id })).ok, true);

  // Restart A: depth on delta counts hop 2 (depth 2), so delta -> win:beta-win is depth 3 > 2 -> depth_exceeded.
  await alpha2.close();
  await delta2.close();
  await routerA.stop();
  routerA = await startRouter(workspaceA, { env: envA });
  await assertLedgerOk(workspaceA);

  delta2 = await connectAgentProject(workspaceA, "delta", "delta-key");
  const overDepth = await delta2.request("agent_request", {
    target: "win:beta-win",
    text: "Should exceed depth after A restart",
    idempotency_key: "peer-lim-over-depth",
  });
  assert.equal(overDepth.ok, false);
  assert.equal(overDepth.error.code, "depth_exceeded");
  assert.match(overDepth.error.message, /depth.*2/);
});
