import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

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

// Brings a held-down gateway back up by advancing its live delivery cursor past
// everything posted while it was down, then delivering a per-client gateway event.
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

function peerChannelFetches(discord, token) {
  const all = [...(discord.fetches ?? []), ...(discord.historyFetches ?? [])];
  return all.filter((f) => f.channelId === PEER_CHANNEL_ID && f.authorization === `Bot ${token}`);
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

test("sleeping receiver catches up on gateway resume before expiry with 📥, one record, and one delivery", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Put B's gateway to sleep before A sends.
  holdGatewayDown(workspaceB, WIN_BOT_ID);

  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Delivered after Windows wakes up",
    timeout_minutes: 30,
    idempotency_key: "sleep-rx-before-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  // Wait until A has posted the request in the Peer Channel.
  const peerPart1 = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId));
  }, () => `Peer Channel request ${requestId}`);

  // Confirm B has seen nothing while asleep.
  assert.equal(betaWin.events.length, 0);
  const fetchesBeforeWake = peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, WIN_TOKEN).length;

  // Advance Discord clock by 10 minutes (still well before 30-minute expiry) and wake B via shardResume.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 10 * 60_000;
  });
  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");

  // B catches up from Peer Channel history: marks 📥, posts one record, delivers once.
  const delivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win delivery after resume: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(delivered.text, "Delivered after Windows wakes up");
  assert.equal(delivered.from.machine, "mac");
  assert.equal(delivered.from.project, "alpha");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN).includes("📥");
  }, () => `B placed 📥 on ${peerPart1.id}`);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const winFetchesAfterWake = peerChannelFetches(discord, WIN_TOKEN).slice(fetchesBeforeWake);
  assert.ok(winFetchesAfterWake.length >= 1, "B must read Peer Channel history on resume");
  assert.ok(winFetchesAfterWake[0].after, `catch-up read must use an after cursor: ${JSON.stringify(winFetchesAfterWake[0])}`);

  const bRecords = (discord.messages ?? []).filter(
    (m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
  );
  assert.equal(bRecords.length, 1, `expected one record on B: ${JSON.stringify(bRecords)}`);
  const bDeliveries = betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === requestId);
  assert.equal(bDeliveries.length, 1);
});

test("sleeping receiver waking after expiry delivers and marks nothing on B while A gets the expiry notice", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
  };
  await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  holdGatewayDown(workspaceB, WIN_BOT_ID);

  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Expired while Windows slept",
    timeout_minutes: 1,
    idempotency_key: "sleep-rx-after-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  const peerPart1 = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(requestId));
  }, () => `Peer Channel request ${requestId}`);

  // Move Discord clock past the 1-minute (500ms) expiry and wake B.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 5_000;
  });
  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");

  // Send a fresh live request after waking as an observable fence that B finished catch-up.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Fence after catch-up",
    timeout_minutes: 10,
    idempotency_key: "sleep-rx-after-fence",
  });
  assert.equal(fenceRes.ok, true, JSON.stringify(fenceRes));
  const fenceId = fenceRes.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fenceId),
    () => `fence request delivered on B`,
  );

  // Expired request must not have been delivered, recorded, or marked on B.
  assert.equal(
    betaWin.events.some((e) => e.event === "agent_message" && e.request_id === requestId),
    false,
    `expired request must not be delivered on B: ${JSON.stringify(betaWin.events)}`,
  );
  const discordBeforeExpiry = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(reactionsByTokenOn(discordBeforeExpiry, PEER_CHANNEL_ID, peerPart1.id, WIN_TOKEN), []);
  assert.equal(
    (discordBeforeExpiry.messages ?? []).some((m) => m.channelId === "beta-win-channel" && m.content.includes(requestId)),
    false,
  );

  // A expires the unanswered request and delivers the expired notice to alpha.
  const expiredNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `A expiry notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(expiredNotice.outcome, "expired");
});

test("sleeping sender catches up on shardResume and shardReady when B replies in time, including when the open request is older than 120 minutes", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Part 1: shardResume after timely reply while A's gateway was down.
  const send1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Question 1 while Mac sleeps",
    timeout_minutes: 30,
    idempotency_key: "sleep-tx-1",
  });
  assert.equal(send1.ok, true, JSON.stringify(send1));
  const reqId1 = send1.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId1),
    () => `B received ${reqId1}`,
  );

  // Hold A's gateway down while B replies in time.
  holdGatewayDown(workspaceA, MAC_BOT_ID);
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 5 * 60_000;
  });

  const rep1 = await betaWin.request("agent_reply", {
    request_id: reqId1,
    text: "Timely answer 1",
    idempotency_key: "sleep-tx-rep-1",
  });
  assert.equal(rep1.ok, true, JSON.stringify(rep1));
  assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.request_id === reqId1).length, 0);

  await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");

  const deliveredRep1 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId1),
    () => `A delivered reply 1: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(deliveredRep1.text, "Timely answer 1");
  assert.equal(deliveredRep1.from.machine, "win");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(reqId1));
    const aRep = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(reqId1));
    return aReq && aRep && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("✅");
  }, () => `A posted receiver-side reply record and marked ✅ for ${reqId1}`);

  // Part 2: New gateway session (shardReady) AND window bound older than 120 minutes!
  // Request 2 has timeout 120 min sent at baseMs + 10m; B replies at baseMs + 12m (in time),
  // then A wakes at baseMs + 135m (> 120m after request 2's part 1!).
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 10 * 60_000;
  });
  const send2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Question 2 before long sleep",
    timeout_minutes: 120,
    idempotency_key: "sleep-tx-2",
  });
  assert.equal(send2.ok, true, JSON.stringify(send2));
  const reqId2 = send2.result.request_id;

  const peerReq2Part1 = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId2));
  }, () => `Peer Channel request ${reqId2}`);

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId2),
    () => `B received ${reqId2}`,
  );

  holdGatewayDown(workspaceA, MAC_BOT_ID);
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 12 * 60_000;
  });
  const rep2 = await betaWin.request("agent_reply", {
    request_id: reqId2,
    text: "Early reply caught via oldest-open window",
    idempotency_key: "sleep-tx-rep-2",
  });
  assert.equal(rep2.ok, true, JSON.stringify(rep2));

  // Advance Discord clock 125 minutes past req2 part 1 (so discordNow - 120m is AFTER B's reply!).
  const macFetchesBefore = peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, MAC_TOKEN).length;
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 135 * 60_000;
  });
  await wakeGateway(workspaceA, MAC_BOT_ID, "shardReady");

  const deliveredRep2 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId2),
    () => `A delivered reply 2 on shardReady: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(deliveredRep2.text, "Early reply caught via oldest-open window");

  // Confirm A used oldest open outbound request's Peer Channel message as its `after` cursor!
  const macFetchesAfter = peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, MAC_TOKEN).slice(macFetchesBefore);
  assert.ok(
    macFetchesAfter.some((f) => f.after === peerReq2Part1.id),
    `expected catch-up after=${peerReq2Part1.id}, got ${JSON.stringify(macFetchesAfter)}`,
  );

  // Confirm no expiry notice was sent for reqId2.
  assert.equal(
    alpha.events.some((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId2),
    false,
  );
});

test("stopped and restarted Router A catches up a waiting reply on startup and delivers it once when the same launch reconnects", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-launch-1");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  const routerA = await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-launch-1");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const sendRes = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Answer while Mac Router is stopped",
    timeout_minutes: 30,
    idempotency_key: "stop-start-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `B received ${requestId}`,
  );

  // Stop Router A completely (simulating Mac powered off).
  await routerA.stop();

  // B replies in time while Router A is off.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 5 * 60_000;
  });
  const replyRes = await betaWin.request("agent_reply", {
    request_id: requestId,
    text: "Reply while Router A was stopped",
    idempotency_key: "stop-start-rep-1",
  });
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));

  // Start Router A again (even past the original expiry — reply was in time!).
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs + 45 * 60_000;
  });
  await startRouter(workspaceA);

  // Router A catches up on startup, marks ✅ and posts the receiver-side record before alpha reconnects.
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    const aRep = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
    return aReq && aRep && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("✅");
  }, () => `Router A caught up reply on startup`);

  // A different launch key connecting first must NOT receive the waiting reply.
  writeProjectKey(workspaceA, "alpha", "alpha-launch-other");
  const otherLaunch = await connectAgentProject(workspaceA, "alpha", "alpha-launch-other");
  const otherTargets = await otherLaunch.request("agent_targets");
  assert.equal(otherTargets.ok, true);
  assert.equal(
    otherLaunch.events.some((e) => e.event === "agent_message" && e.request_id === requestId),
    false,
    `different launch must not receive waiting reply: ${JSON.stringify(otherLaunch.events)}`,
  );

  // Reconnecting with the SAME launch key receives the reply once.
  writeProjectKey(workspaceA, "alpha", "alpha-launch-1");
  const alphaReconnected = await connectAgentProject(workspaceA, "alpha", "alpha-launch-1");
  const delivered = await waitFor(
    () => alphaReconnected.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
    () => `reconnected alpha received waiting reply: ${JSON.stringify(alphaReconnected.events)}`,
  );
  assert.equal(delivered.text, "Reply while Router A was stopped");
  assert.equal(delivered.from.machine, "win");

  const ackRes = await alphaReconnected.request("agent_message_ack", { delivery_id: delivered.delivery_id });
  assert.equal(ackRes.ok, true, JSON.stringify(ackRes));

  // A subsequent resume must not deliver a second copy or post a second record.
  await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");
  const statusRes = await runRouterCli(workspaceA, ["status", "--json"]);
  assert.equal(statusRes.exitCode, 0);
  const replyEvents = alphaReconnected.events.filter((e) => e.event === "agent_message" && e.request_id === requestId);
  assert.equal(replyEvents.length, 1);
  const aReplyRecords = (readState(workspaceA.stateDir).fixtures.discord.messages ?? [])
    .filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
  assert.equal(aReplyRecords.length, 1);
});

test("sleeping sender finds peer refusal mark on resume while ignoring marks placed by non-peer actors", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    winAccepts: [], // B will refuse with 🚫 not_accepted
    winProjects: {
      "gamma-win": {
        channel_id: "gamma-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
    },
    macTargets: ["win:beta-win", "win:gamma-win"],
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  writeProjectKey(workspaceB, "gamma-win", "gamma-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win", "gamma-win"]);

  const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gammaWin = await connectAgentProject(workspaceB, "gamma-win", "gamma-win-key");

  // Put A's gateway to sleep before B refuses or anyone reacts.
  holdGatewayDown(workspaceA, MAC_BOT_ID);

  // Request 1: B refuses with 🚫 not_accepted while A is down.
  const send1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Will be refused while Mac sleeps",
    timeout_minutes: 30,
    idempotency_key: "sleep-refusal-1",
  });
  assert.equal(send1.ok, true, JSON.stringify(send1));
  const reqId1 = send1.result.request_id;

  const peerReq1 = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msg = (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId1));
    if (!msg) return null;
    return reactionsByTokenOn(discord, PEER_CHANNEL_ID, msg.id, WIN_TOKEN).includes("🚫") ? msg : null;
  }, () => `B placed 🚫 on ${reqId1}`);

  // Request 2: B takes it (does not refuse), while owner, third bot, and own bot place 🚫 on part 1.
  const send2 = await alpha.request("agent_request", {
    target: "win:gamma-win",
    text: "Non-peer marks must be ignored on catch-up",
    timeout_minutes: 30,
    idempotency_key: "sleep-refusal-2",
  });
  assert.equal(send2.ok, true, JSON.stringify(send2));
  const reqId2 = send2.result.request_id;

  await waitFor(
    () => gammaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId2),
    () => `gamma-win received ${reqId2}`,
  );
  const peerReq2 = (readState(workspaceA.stateDir).fixtures.discord.messages ?? [])
    .find((m) => m.channelId === PEER_CHANNEL_ID && m.content.includes(reqId2));
  assert.ok(peerReq2);

  // Seed bogus 🚫 marks from the owner, a third bot, and Mac's own bot on reqId2's part 1.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.reactionUsers ||= {};
    state.fixtures.discord.reactionUsers[`${peerReq2.id}|🚫`] = [
      { id: OWNER_ID, bot: false },
      { id: "777777777777777777", bot: true },
      { id: MAC_BOT_ID, bot: true },
    ];
  });

  // Wake A via shardResume.
  await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");

  // Request 1 receives failed notice with code `not_accepted` and ⚠️ on sender-side record.
  const failedNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId1),
    () => `failed notice for ${reqId1}: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(failedNotice.outcome, "failed");
  assert.equal(failedNotice.code, "not_accepted");
  assert.match(failedNotice.text, /win/);
  assert.match(failedNotice.text, /not_accepted/);

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const aReq1 = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(reqId1));
    return aReq1 && reactionsByTokenOn(discord, "alpha-channel", aReq1.id, MAC_TOKEN).includes("⚠️");
  }, () => `⚠️ placed on sender-side record for ${reqId1}`);

  // Request 2 must STILL be open (non-peer 🚫 marks ignored) — prove by having gamma-win reply!
  const rep2 = await gammaWin.request("agent_reply", {
    request_id: reqId2,
    text: "Still open after non-peer marks",
    idempotency_key: "sleep-refusal-2-rep",
  });
  assert.equal(rep2.ok, true, JSON.stringify(rep2));
  const deliveredRep2 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId2),
    () => `reply for ${reqId2}`,
  );
  assert.equal(deliveredRep2.text, "Still open after non-peer marks");
  assert.equal(
    alpha.events.some((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId2),
    false,
  );
  assert.ok(peerReq1);
});

test("a message seen live and again in catch-up, and two resumes in a row, deliver nothing twice and add no second mark or record", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const baseMs = Date.parse("2026-11-30T10:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = baseMs;
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Complete a live request + reply round trip while both Routers are awake.
  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Seen live before catch-up",
    timeout_minutes: 30,
    idempotency_key: "dedupe-live-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  const deliveredReq = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `live request delivered on B`,
  );
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredReq.delivery_id })).ok, true);

  const repRes = await betaWin.request("agent_reply", {
    request_id: requestId,
    text: "Live reply before catch-up",
    idempotency_key: "dedupe-live-rep-1",
  });
  assert.equal(repRes.ok, true, JSON.stringify(repRes));

  const deliveredRep = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
    () => `live reply delivered on A`,
  );
  assert.equal((await alpha.request("agent_message_ack", { delivery_id: deliveredRep.delivery_id })).ok, true);

  const peerReqMsg = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msg = (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
    return msg && reactionsByTokenOn(discord, PEER_CHANNEL_ID, msg.id, WIN_TOKEN).includes("📥") ? msg : null;
  }, () => `Peer Channel request ${requestId} marked 📥`);

  const peerRepMsg = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msg = (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId));
    return msg && reactionsByTokenOn(discord, PEER_CHANNEL_ID, msg.id, MAC_TOKEN).includes("📥") ? msg : null;
  }, () => `Peer Channel reply ${requestId} marked 📥`);

  // Trigger two resumes in a row on BOTH B and A so catch-up re-reads the live messages twice.
  const bFetchesBefore = peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, WIN_TOKEN).length;
  const aFetchesBefore = peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, MAC_TOKEN).length;

  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");
  await waitFor(
    () => peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, WIN_TOKEN).length >= bFetchesBefore + 1,
    () => `B first catch-up fetch`,
  );
  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");
  await waitFor(
    () => peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, WIN_TOKEN).length >= bFetchesBefore + 2,
    () => `B second catch-up fetch`,
  );

  await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");
  await waitFor(
    () => peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, MAC_TOKEN).length >= aFetchesBefore + 1,
    () => `A first catch-up fetch`,
  );
  await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");
  await waitFor(
    () => peerChannelFetches(readState(workspaceA.stateDir).fixtures.discord, MAC_TOKEN).length >= aFetchesBefore + 2,
    () => `A second catch-up fetch`,
  );

  // Fence with a new live request to ensure both inbound queues have completely drained.
  const fence = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Fence after double resume",
    timeout_minutes: 10,
    idempotency_key: "dedupe-fence-1",
  });
  assert.equal(fence.ok, true, JSON.stringify(fence));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fence.result.request_id),
    () => `fence delivered on B`,
  );

  // Zero duplicate deliveries, records, or marks on either side.
  assert.equal(betaWin.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);
  assert.equal(alpha.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length, 1);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.equal(
    (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(requestId)).length,
    1,
    "B must have exactly one request record",
  );
  assert.equal(
    (discord.messages ?? []).filter((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId)).length,
    1,
    "A must have exactly one reply record",
  );
  assert.equal(
    reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerReqMsg.id, WIN_TOKEN).filter((e) => e === "📥").length,
    1,
    "B must place 📥 once on Peer Channel request",
  );
  assert.equal(
    reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerRepMsg.id, MAC_TOKEN).filter((e) => e === "📥").length,
    1,
    "A must place 📥 once on Peer Channel reply",
  );
});

function buildPeerRequestPart1Content({ requestId, text, parts = 1, body = text, timeoutMinutes = 120 }) {
  const header = `-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · ${requestId}`;
  const envelope = {
    v: 1,
    kind: "request",
    id: requestId,
    from_machine: "mac",
    to_machine: "win",
    from: { project: "alpha", provider: "claude", conversation_id: "alpha-channel" },
    target: { project: "beta-win" },
    depth: 1,
    timeout_minutes: timeoutMinutes,
    parts,
    chars: text.length,
    sha256: sha256(text),
    sender_post: { channel_id: "alpha-channel", message_id: `sender-${requestId}` },
  };
  return `${header}\n${JSON.stringify(envelope)}\n${body}`;
}

test("multi-page window reads all pages in timestamp order while ignoring pre-window messages and untrusted authors", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = nowMs;
  });

  // Start B with empty history first so startup catch-up completes cleanly, then sleep B.
  await startRouter(workspaceB);
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return peerChannelFetches(discord, WIN_TOKEN).length >= 1;
  }, () => `initial startup catch-up on B`);

  holdGatewayDown(workspaceB, WIN_BOT_ID);

  // Build > 100 Peer Channel history messages (oldest -> newest, then reverse to newest-first as Discord stores them).
  const chronological = [];

  // 1) Message OLDER than the 120-minute window (125 minutes before nowMs): must never be acted on.
  chronological.push({
    id: "hist-old-1",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    timestamp: new Date(nowMs - 125 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-too-old",
      text: "Older than 120 minute window",
      timeoutMinutes: 120,
    }),
  });

  // 2) Valid peer request #1 at the start of page 1 (50 minutes ago).
  chronological.push({
    id: "hist-req-1",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    timestamp: new Date(nowMs - 50 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-page-1",
      text: "First request from page 1",
    }),
  });

  // 3) Untrusted messages in history (owner, third bot, webhook) carrying valid-looking envelopes.
  chronological.push({
    id: "hist-owner-spoof",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: OWNER_ID, username: "Owner", bot: false },
    timestamp: new Date(nowMs - 49 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-owner-spoof",
      text: "Owner spoof must be ignored",
    }),
  });
  chronological.push({
    id: "hist-third-bot-spoof",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: "777777777777777777", username: "third-bot", bot: true },
    timestamp: new Date(nowMs - 48 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-third-bot-spoof",
      text: "Third bot spoof must be ignored",
    }),
  });
  chronological.push({
    id: "hist-webhook-spoof",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    webhook_id: "webhook-peer-spoof",
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    timestamp: new Date(nowMs - 47 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-webhook-spoof",
      text: "Webhook spoof must be ignored",
    }),
  });

  // 4) 95 benign owner chatter messages to push message #100 onto the boundary of page 1.
  for (let i = 0; i < 95; i += 1) {
    chronological.push({
      id: `hist-chatter-${i + 1}`,
      channel_id: PEER_CHANNEL_ID,
      type: 0,
      author: { id: OWNER_ID, username: "Owner", bot: false },
      timestamp: new Date(nowMs - (46 * 60_000) + i * 1000).toISOString(),
      edited_timestamp: null,
      content: `owner note ${i + 1}`,
    });
  }

  // 5) 2-part peer request #2 straddling page 1 (message #100) and page 2 (message #101).
  const splitFullText = "First half on page 1 + second half on page 2";
  const splitPart1Body = "First half on page 1 + ";
  const splitPart2Body = "second half on page 2";
  chronological.push({
    id: "hist-req-split-p1",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    timestamp: new Date(nowMs - 5 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-page-split",
      text: splitFullText,
      parts: 2,
      body: splitPart1Body,
    }),
  });
  chronological.push({
    id: "hist-req-split-p2",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    timestamp: new Date(nowMs - 5 * 60_000 + 500).toISOString(),
    edited_timestamp: null,
    content: `-# ⇄ Agent Request · req-page-split · part 2/2\n${splitPart2Body}`,
  });

  // 6) Valid peer request #3 on page 2 (2 minutes ago).
  chronological.push({
    id: "hist-req-3",
    channel_id: PEER_CHANNEL_ID,
    type: 0,
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    timestamp: new Date(nowMs - 2 * 60_000).toISOString(),
    edited_timestamp: null,
    content: buildPeerRequestPart1Content({
      requestId: "req-page-2",
      text: "Third request from page 2",
    }),
  });

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.history ||= {};
    // Discord stores history newest-first.
    state.fixtures.discord.history[PEER_CHANNEL_ID] = [...chronological].reverse();
  });

  const historyFetchesBefore = (readState(workspaceA.stateDir).fixtures.discord.historyFetches ?? [])
    .filter((f) => f.channelId === PEER_CHANNEL_ID && f.authorization === `Bot ${WIN_TOKEN}`).length;

  await wakeGateway(workspaceB, WIN_BOT_ID, "shardResume");

  // Wait for all 3 valid requests to be delivered to beta-win.
  await waitFor(() => {
    const reqEvents = betaWin.events.filter((e) => e.event === "agent_message" && e.kind === "request");
    return reqEvents.length >= 3 ? reqEvents : null;
  }, () => `3 valid requests delivered on B: ${JSON.stringify(betaWin.events)}`);

  const deliveredIds = betaWin.events
    .filter((e) => e.event === "agent_message" && e.kind === "request")
    .map((e) => e.request_id);
  assert.deepEqual(deliveredIds, ["req-page-1", "req-page-split", "req-page-2"]);

  const splitDelivered = betaWin.events.find((e) => e.request_id === "req-page-split");
  assert.equal(splitDelivered.text, splitFullText);

  // Confirm multiple `after`-paged history fetches occurred, with page 2 continuing from page 1's last item.
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const catchUpPages = (discord.historyFetches ?? [])
    .filter((f) => f.channelId === PEER_CHANNEL_ID && f.authorization === `Bot ${WIN_TOKEN}`)
    .slice(historyFetchesBefore);
  assert.equal(catchUpPages.length, 2, `expected 2 history pages for 103 in-window messages: ${JSON.stringify(catchUpPages)}`);
  assert.match(catchUpPages[0].after, /^\d{15,22}$/, `page 1 cursor should be a Discord snowflake: ${JSON.stringify(catchUpPages[0])}`);
  assert.equal(catchUpPages[1].after, "hist-req-split-p1", `page 2 cursor should advance from page 1's newest message: ${JSON.stringify(catchUpPages[1])}`);

  // Confirm pre-window message and untrusted authors received zero marks and zero records.
  for (const ignoredId of ["hist-old-1", "hist-owner-spoof", "hist-third-bot-spoof", "hist-webhook-spoof"]) {
    assert.deepEqual(reactionsByTokenOn(discord, PEER_CHANNEL_ID, ignoredId, WIN_TOKEN), []);
  }
  for (const ignoredReqId of ["req-too-old", "req-owner-spoof", "req-third-bot-spoof", "req-webhook-spoof"]) {
    assert.equal(
      (discord.messages ?? []).some((m) => m.channelId === "beta-win-channel" && m.content.includes(ignoredReqId)),
      false,
      `ignored message ${ignoredReqId} must produce no record`,
    );
  }
});

test("no unsolicited Peer Channel history reads without a trigger, and router status reports last_catch_up_at only after catch-up", async () => {
  // Start a Router with NO peer settings first -> no catch-up, last_catch_up_at is null.
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
      },
    },
  }, { token: MAC_TOKEN, botUser: { id: MAC_BOT_ID, username: "mac-bot" } });
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);

  const router = await startRouter(workspace, {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" },
  });

  const beforePeerStatus = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  assert.equal(beforePeerStatus.peer.last_catch_up_at, null);
  const beforePeerText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.doesNotMatch(beforePeerText, /last_catch_up=/);

  // Hot-reload peer settings (not a catch-up trigger!): still no Peer Channel history read and still null.
  const reloadedCount = router.stdout.split("registry reloaded").length - 1;
  const regPath = path.join(workspace.repoDir, "registry.json");
  const reg = JSON.parse(fs.readFileSync(regPath, "utf8"));
  reg.machine = { label: "mac" };
  reg.peer_channel_id = PEER_CHANNEL_ID;
  reg.peers = { win: { bot_user_id: WIN_BOT_ID } };
  fs.writeFileSync(regPath, `${JSON.stringify(reg, null, 2)}\n`);
  await waitFor(
    () => router.stdout.split("registry reloaded").length - 1 > reloadedCount,
    () => `registry reloaded`,
  );

  // Wait briefly with no trigger to verify there is no periodic polling.
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(
    peerChannelFetches(readState(workspace.stateDir).fixtures.discord, MAC_TOKEN).length,
    0,
    "must not read Peer Channel history without a trigger",
  );
  const beforeFirstCatchUp = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  assert.equal(beforeFirstCatchUp.peer.last_catch_up_at, null);
  assert.doesNotMatch((await runRouterCli(workspace, ["status"])).stdout, /last_catch_up=/);

  // Trigger catch-up via shardResume -> one history read, last_catch_up_at now populated.
  const beforeResumeMs = Date.now();
  await wakeGateway(workspace, MAC_BOT_ID, "shardResume");
  const afterCatchUp = await waitFor(async () => {
    const json = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
    return json.peer.last_catch_up_at ? json : null;
  }, () => `last_catch_up_at populated in router status`);

  const firstCatchUpMs = Date.parse(afterCatchUp.peer.last_catch_up_at);
  assert.ok(Number.isFinite(firstCatchUpMs), `valid ISO timestamp: ${afterCatchUp.peer.last_catch_up_at}`);
  assert.ok(firstCatchUpMs >= beforeResumeMs - 1000);
  const afterText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.match(afterText, new RegExp(`peer: label=mac channel=${PEER_CHANNEL_ID} peers=1 last_catch_up=${afterCatchUp.peer.last_catch_up_at.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  // Confirm no further history reads occur afterwards with no trigger.
  const countAfterFirst = peerChannelFetches(readState(workspace.stateDir).fixtures.discord, MAC_TOKEN).length;
  assert.equal(countAfterFirst, 1);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(
    peerChannelFetches(readState(workspace.stateDir).fixtures.discord, MAC_TOKEN).length,
    countAfterFirst,
    "no periodic polling after catch-up",
  );
});


