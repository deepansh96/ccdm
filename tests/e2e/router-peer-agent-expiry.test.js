import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import {
  OWNER_ID,
  createPeerWorkspace,
  createRouterWorkspace,
  killRouter,
  rawRouterSocket,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
} from "./support/router.js";
import { runScript } from "./support/runner.js";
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

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

test("with Discord clock ahead or behind machines' clock, peer requests expire on Discord time and deliver local-time expires_at on B", async () => {
  // Part 1: Discord clock 10 minutes AHEAD of machines' clock.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const aheadOffsetMs = 10 * 60_000;
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockOffsetMs = aheadOffsetMs;
    });

    const fastEnv = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    };
    await startRouter(workspaceA, { env: fastEnv });
    await startRouter(workspaceB, { env: fastEnv });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const beforeSendLocalMs = Date.now();
    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Check expiry with Discord clock ahead",
      timeout_minutes: 1,
      idempotency_key: "ahead-req-1",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    // B takes the request and converts expires_at to B's local time (not +10 min and not in the past).
    const deliveredOnB = await waitFor(
      () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request (ahead): ${JSON.stringify(betaWin.events)}`,
    );
    const afterDeliverLocalMs = Date.now();
    const deliveredExpiresMs = Date.parse(deliveredOnB.expires_at);
    assert.ok(Number.isFinite(deliveredExpiresMs), `valid ISO expires_at: ${deliveredOnB.expires_at}`);
    assert.ok(
      deliveredExpiresMs > beforeSendLocalMs,
      `delivered expires_at (${deliveredOnB.expires_at}) should not be in the past relative to local clock (${new Date(beforeSendLocalMs).toISOString()})`,
    );
    assert.ok(
      Math.abs(deliveredExpiresMs - (beforeSendLocalMs + 500)) < 5_000,
      `delivered expires_at (${deliveredOnB.expires_at}) should be converted to B's local time near +500ms, not +10m (diff=${deliveredExpiresMs - beforeSendLocalMs}ms)`,
    );
    assert.ok(afterDeliverLocalMs < beforeSendLocalMs + aheadOffsetMs, "local clock is still 10m behind Discord clock");

    // Request expires promptly when Discord time passes expiry (500ms + 50ms guard),
    // NOT 10 minutes later when local time reaches the Discord timestamp.
    const expiredNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `A expiry notice (ahead): ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(expiredNotice.outcome, "expired");

    // Both A's sender-side record and B's receiver-side record get ⚠️.
    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
      const bReq = (discord.messages ?? []).find((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(requestId));
      return aReq && bReq
        && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️")
        && reactionsByTokenOn(discord, "beta-win-channel", bReq.id, WIN_TOKEN).includes("⚠️");
    }, () => `both A and B marked ⚠️ on expiry (ahead)`);

    // B sends NO notice on expiry: verify after a fence reply attempt returns request_expired.
    const lateReply = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: "too late",
      idempotency_key: "ahead-late-rep",
    });
    assert.equal(lateReply.ok, false);
    assert.equal(lateReply.error.code, "request_expired");
    assert.equal(
      betaWin.events.some((e) => e.event === "agent_message" && e.kind === "notice"),
      false,
      `B must never receive an expiry notice: ${JSON.stringify(betaWin.events)}`,
    );

    await cleanup();
  }

  // Part 2: Discord clock 10 minutes BEHIND machines' clock.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const behindOffsetMs = -10 * 60_000;
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockOffsetMs = behindOffsetMs;
    });

    const fastEnv = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "1000",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    };
    await startRouter(workspaceA, { env: fastEnv });
    await startRouter(workspaceB, { env: fastEnv });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const beforeSendLocalMs = Date.now();
    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Check expiry with Discord clock behind",
      timeout_minutes: 1,
      idempotency_key: "behind-req-1",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    // Even though local clock is 10 minutes ahead of Discord's expiry instant,
    // B must NOT ignore it as expired, and delivered expires_at must be in B's local future!
    const deliveredOnB = await waitFor(
      () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request (behind): ${JSON.stringify(betaWin.events)}`,
    );
    const deliveredExpiresMs = Date.parse(deliveredOnB.expires_at);
    assert.ok(
      deliveredExpiresMs > Date.now() - 250,
      `delivered expires_at (${deliveredOnB.expires_at}) must be converted to B's local time, not 10m in the past`,
    );
    assert.ok(
      Math.abs(deliveredExpiresMs - (beforeSendLocalMs + 1000)) < 5_000,
      `delivered expires_at (${deliveredOnB.expires_at}) should be near local +1000ms (diff=${deliveredExpiresMs - beforeSendLocalMs}ms)`,
    );

    // Must still be open right after delivery (not expired immediately by local clock).
    const statusA = await runRouterCli(workspaceA, ["status", "--json"]);
    assert.equal(statusA.exitCode, 0, statusA.stderr);
    const openOnA = JSON.parse(statusA.stdout).agent_messages.open_requests.find((r) => r.request_id === requestId);
    assert.ok(openOnA, `request should still be open on A while Discord time < expiry: ${statusA.stdout}`);

    // Once Discord time passes expiry (~1000ms + 50ms guard), it expires on both A and B.
    const expiredNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `A expiry notice (behind): ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(expiredNotice.outcome, "expired");
    assert.ok(
      Date.now() - beforeSendLocalMs >= 800,
      `request should wait until Discord time passes expiry (~1000ms), expired too early in ${Date.now() - beforeSendLocalMs}ms`,
    );

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const bReq = (discord.messages ?? []).find((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && m.content.includes(requestId));
      return bReq && reactionsByTokenOn(discord, "beta-win-channel", bReq.id, WIN_TOKEN).includes("⚠️");
    }, () => `B marked ⚠️ on expiry (behind)`);
  }
});

test("reply stamped exactly at expiry counts and delivers on A; reply stamped 1ms after expiry fails with request_expired and ⚠️ on both B records and is ignored on A", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  // Fixed Discord clock completely independent of the test machine's clock,
  // stepped monotonically forward through each boundary instant.
  const T0 = Date.parse("2026-12-01T12:00:00.000Z");
  const MINUTE_MS = 10_000;
  const EXPIRY_1 = T0 + 1 * MINUTE_MS;
  const EXPIRY_2 = T0 + 2 * MINUTE_MS;
  const EXPIRY_3 = T0 + 3 * MINUTE_MS;

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = T0;
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: String(MINUTE_MS),
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
  };
  await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 1. Exact boundary single-part reply (lastPartTimestampMs === EXPIRY_1).
  const reqExact = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Exact boundary single-part",
    timeout_minutes: 1,
    idempotency_key: "exact-req-1",
  });
  assert.equal(reqExact.ok, true, JSON.stringify(reqExact));
  const exactId = reqExact.result.request_id;
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === exactId),
    () => `B received exact req: ${JSON.stringify(betaWin.events)}`,
  );

  // 2. Exact boundary multi-part reply (lastPartTimestampMs === EXPIRY_2).
  const reqExactMp = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Exact boundary multi-part",
    timeout_minutes: 2,
    idempotency_key: "exact-req-mp",
  });
  assert.equal(reqExactMp.ok, true, JSON.stringify(reqExactMp));
  const exactMpId = reqExactMp.result.request_id;
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === exactMpId),
    () => `B received exact multi-part req: ${JSON.stringify(betaWin.events)}`,
  );

  // 3. Late reply (1ms after expiry: EXPIRY_3 + 1).
  const reqLate = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Late by 1ms",
    timeout_minutes: 3,
    idempotency_key: "late-req-1ms",
  });
  assert.equal(reqLate.ok, true, JSON.stringify(reqLate));
  const lateId = reqLate.result.request_id;
  const lateOnB = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === lateId),
    () => `B received late req: ${JSON.stringify(betaWin.events)}`,
  );

  // Step fake Discord clock to EXACTLY EXPIRY_1.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = EXPIRY_1;
  });

  const exactReply = await betaWin.request("agent_reply", {
    request_id: exactId,
    text: "Right on the dot",
    idempotency_key: "exact-rep-1",
  });
  assert.equal(exactReply.ok, true, JSON.stringify(exactReply));
  assert.equal(exactReply.result.peer, true);

  const exactDelivered = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === exactId),
    () => `A received exact reply: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(exactDelivered.text, "Right on the dot");

  // Step fake Discord clock to EXACTLY EXPIRY_2 for multi-part reply.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = EXPIRY_2;
  });
  const mpReplyText = `${"E".repeat(1700)} ${"X".repeat(1000)}`;
  const exactMpReply = await betaWin.request("agent_reply", {
    request_id: exactMpId,
    text: mpReplyText,
    idempotency_key: "exact-rep-mp",
  });
  assert.equal(exactMpReply.ok, true, JSON.stringify(exactMpReply));

  const exactMpDelivered = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === exactMpId),
    () => `A received exact multi-part reply: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(exactMpDelivered.text, mpReplyText);

  // Step fake Discord clock to 1ms AFTER EXPIRY_3.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = EXPIRY_3 + 1;
  });

  const lateReply = await betaWin.request("agent_reply", {
    request_id: lateId,
    text: "One millisecond too late",
    idempotency_key: "late-rep-1ms",
  });
  assert.equal(lateReply.ok, false, JSON.stringify(lateReply));
  assert.equal(lateReply.error.code, "request_expired");

  // B put ⚠️ on BOTH B's request record and B's replier-side record (and NOT ✅).
  const bLateState = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const bReq = msgs.find((m) => m.id === lateOnB.post.message_id);
    const bRep = msgs.find((m) => m.channelId === "beta-win-channel" && m.webhookId && m.content.includes(lateId));
    const peerLate = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(lateId));
    if (
      bReq && bRep && peerLate
      && reactionsByTokenOn(discord, "beta-win-channel", bReq.id, WIN_TOKEN).includes("⚠️")
      && reactionsByTokenOn(discord, "beta-win-channel", bRep.id, WIN_TOKEN).includes("⚠️")
    ) {
      return { bReq, bRep, peerLate, discord };
    }
    return null;
  }, () => `B late reply ⚠️ marks`);
  assert.deepEqual(reactionsByTokenOn(bLateState.discord, "beta-win-channel", bLateState.bReq.id, WIN_TOKEN), ["⚠️"]);
  assert.deepEqual(reactionsByTokenOn(bLateState.discord, "beta-win-channel", bLateState.bRep.id, WIN_TOKEN), ["⚠️"]);

  // Send a fence request+reply at EXPIRY_3 + 10 so we know A processed the late reply event and ignored it.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockNowMs = EXPIRY_3 + 10;
  });
  const fenceReq = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Fence after exact/late checks",
    timeout_minutes: 5,
    idempotency_key: "boundary-fence-req",
  });
  assert.equal(fenceReq.ok, true);
  const fenceId = fenceReq.result.request_id;
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fenceId),
    () => `B fence req`,
  );
  const fenceRep = await betaWin.request("agent_reply", {
    request_id: fenceId,
    text: "Fence reply",
    idempotency_key: "boundary-fence-rep",
  });
  assert.equal(fenceRep.ok, true);
  await waitFor(
    () => alpha.events.some((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === fenceId),
    () => `A fence reply`,
  );

  // A delivered both exact replies and ignored the late-by-1ms reply (no delivery, no 📥, no ✅, no reply post).
  assert.equal(
    alpha.events.some((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === lateId),
    false,
  );
  const finalDiscord = readState(workspaceA.stateDir).fixtures.discord;
  assert.equal(
    (finalDiscord.messages ?? []).some((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(lateId)),
    false,
  );
  assert.deepEqual(reactionsByTokenOn(finalDiscord, PEER_CHANNEL_ID, bLateState.peerLate.id, MAC_TOKEN), []);
  const aExactPost = (finalDiscord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(exactId));
  assert.ok(aExactPost);
  assert.ok(reactionsByTokenOn(finalDiscord, "alpha-channel", aExactPost.id, MAC_TOKEN).includes("✅"));
});

test("B ignores an already-expired request by Discord's clock with no mark even when B's local clock is behind the expiry instant", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  // Discord clock is 10 minutes AHEAD of machines' local clock.
  const aheadOffsetMs = 10 * 60_000;
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = aheadOffsetMs;
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Craft a request whose part1 + 1 minute is 1 minute in the PAST by Discord's clock
  // (Discord now - 2 min + 1 min = Discord now - 1 min), yet 9 minutes in the FUTURE
  // by B's local clock (local now + 9 min)!
  const nowLocal = Date.now();
  const discordNow = nowLocal + aheadOffsetMs;
  const part1Ms = discordNow - 2 * 60_000;
  const expiredText = "Already expired on Discord clock";
  const expiredReqId = "req-discord-expired-1";
  const envLine = JSON.stringify({
    v: 1,
    kind: "request",
    id: expiredReqId,
    from_machine: "mac",
    to_machine: "win",
    from: { project: "alpha", provider: "claude", conversation_id: "alpha-channel" },
    target: { project: "beta-win" },
    depth: 1,
    timeout_minutes: 1,
    parts: 1,
    chars: expiredText.length,
    sha256: sha256(expiredText),
    sender_post: { channel_id: "alpha-channel", message_id: "fake-sender-expired" },
  });
  injectDiscordMessage(workspaceA, {
    id: "peer-expired-discord-clock",
    channelId: PEER_CHANNEL_ID,
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    content: `-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · ${expiredReqId}\n${envLine}\n${expiredText}`,
    createdTimestamp: part1Ms,
  });

  // Fence request from A -> once B delivers it, B has processed the earlier injected message.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Fresh fence request",
    timeout_minutes: 5,
    idempotency_key: "expired-check-fence",
  });
  assert.equal(fenceRes.ok, true);
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fenceRes.result.request_id),
    () => `B delivered fence req: ${JSON.stringify(betaWin.events)}`,
  );

  // B ignored the already-expired request: NO mark, NO record in beta-win-channel, NO delivery.
  assert.equal(
    betaWin.events.some((e) => e.request_id === expiredReqId),
    false,
  );
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(reactionsByTokenOn(discord, PEER_CHANNEL_ID, "peer-expired-discord-clock", WIN_TOKEN), []);
  assert.equal(
    (discord.messages ?? []).some((m) => m.channelId === "beta-win-channel" && m.content.includes(expiredReqId)),
    false,
  );
});

test("pre-expiry read on A finds a missed timely reply (single-part and multi-part) in Peer Channel history and delivers it with ✅ and no expiry notice", async () => {
  const { workspaceA } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  await ensureWebhooks(workspaceA, ["alpha"]);

  // Discord clock ahead by +5 minutes so pre-expiry read also exercises Discord clock offset.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 5 * 60_000;
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
  };
  await startRouter(workspaceA, { env });
  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

  // Send two requests (only Router A is running; B's replies will be seeded directly in Peer Channel history without gateway events).
  const req1Res = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Single-part reply in history only",
    timeout_minutes: 1,
    idempotency_key: "history-reply-1",
  });
  assert.equal(req1Res.ok, true);
  const req1Id = req1Res.result.request_id;

  const req2Res = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Multi-part reply in history only",
    timeout_minutes: 1,
    idempotency_key: "history-reply-2",
  });
  assert.equal(req2Res.ok, true);
  const req2Id = req2Res.result.request_id;

  // Wait for both part 1 posts to land in the Peer Channel.
  const { p1Msg, p2Msg } = await waitFor(() => {
    const msgs = readState(workspaceA.stateDir).fixtures.discord.messages ?? [];
    const p1 = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(req1Id));
    const p2 = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(req2Id));
    return p1 && p2 ? { p1Msg: p1, p2Msg: p2 } : null;
  }, () => `both peer part 1 posts in Peer Channel`);

  // Seed timely single-part reply for req1 and timely 2-part reply for req2 directly in Peer Channel history (NO gateway events!).
  const singleReplyText = "Found in Peer Channel history before expiry";
  const singleEnv = JSON.stringify({
    v: 1,
    kind: "reply",
    id: req1Id,
    from_machine: "win",
    to_machine: "mac",
    from: { project: "beta-win", provider: "codex", conversation_id: "beta-win-channel" },
    parts: 1,
    chars: singleReplyText.length,
    sha256: sha256(singleReplyText),
    request_post: { channel_id: "beta-win-channel", message_id: "b-req-hist-1" },
    reply_post: { channel_id: "beta-win-channel", message_id: "b-rep-hist-1" },
  });

  const mpPart1 = "History part 1 ";
  const mpPart2 = "and history part 2.";
  const mpFull = mpPart1 + mpPart2;
  const mpEnv = JSON.stringify({
    v: 1,
    kind: "reply",
    id: req2Id,
    from_machine: "win",
    to_machine: "mac",
    from: { project: "beta-win", provider: "codex", conversation_id: "beta-win-channel" },
    parts: 2,
    chars: mpFull.length,
    sha256: sha256(mpFull),
    request_post: { channel_id: "beta-win-channel", message_id: "b-req-hist-2" },
    reply_post: { channel_id: "beta-win-channel", message_id: "b-rep-hist-2" },
  });

  const req1TimelyIso = new Date(Date.parse(p1Msg.timestamp) + 200).toISOString();
  const req2Part1Iso = new Date(Date.parse(p2Msg.timestamp) + 150).toISOString();
  const req2Part2Iso = new Date(Date.parse(p2Msg.timestamp) + 500).toISOString(); // Exact expiry instant!

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.history ||= {};
    // Newest first, as Discord returns history.
    state.fixtures.discord.history[PEER_CHANNEL_ID] = [
      {
        id: "hist-reply-2-p2",
        channel_id: PEER_CHANNEL_ID,
        type: 0,
        content: `-# ⇄ Agent Reply · ${req2Id} · part 2/2\n${mpPart2}`,
        author: { id: WIN_BOT_ID, username: "win-bot", bot: true },
        timestamp: req2Part2Iso,
        edited_timestamp: null,
        attachments: [],
      },
      {
        id: "hist-reply-2-p1",
        channel_id: PEER_CHANNEL_ID,
        type: 0,
        content: `-# ⇄ Agent Reply from **beta-win-codex @ win** to **alpha-claude @ mac** · ${req2Id}\n${mpEnv}\n${mpPart1}`,
        author: { id: WIN_BOT_ID, username: "win-bot", bot: true },
        timestamp: req2Part1Iso,
        edited_timestamp: null,
        attachments: [],
      },
      {
        id: "hist-reply-1",
        channel_id: PEER_CHANNEL_ID,
        type: 0,
        content: `-# ⇄ Agent Reply from **beta-win-codex @ win** to **alpha-claude @ mac** · ${req1Id}\n${singleEnv}\n${singleReplyText}`,
        author: { id: WIN_BOT_ID, username: "win-bot", bot: true },
        timestamp: req1TimelyIso,
        edited_timestamp: null,
        attachments: [],
      },
    ];
  });

  // Wait for A's pre-expiry read to find and deliver BOTH replies.
  const del1 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === req1Id),
    () => `A delivered history reply 1: ${JSON.stringify(alpha.events)}`,
  );
  const del2 = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === req2Id),
    () => `A delivered history reply 2: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(del1.text, singleReplyText);
  assert.equal(del1.from.machine, "win");
  assert.equal(del2.text, mpFull);

  // Verify reply records, 📥 marks, and ✅ marks on A's sender-side records, and NO ⚠️ or expiry notice.
  const settled = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const aReq1 = msgs.find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(req1Id));
    const aReq2 = msgs.find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(req2Id));
    const aRep1 = msgs.find((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(req1Id));
    const aRep2 = msgs.find((m) => m.channelId === "alpha-channel" && m.authorId === MAC_BOT_ID && m.content.includes(req2Id));
    if (
      aReq1 && aReq2 && aRep1 && aRep2
      && reactionsByTokenOn(discord, "alpha-channel", aReq1.id, MAC_TOKEN).includes("✅")
      && reactionsByTokenOn(discord, "alpha-channel", aReq2.id, MAC_TOKEN).includes("✅")
      && reactionsByTokenOn(discord, PEER_CHANNEL_ID, "hist-reply-1", MAC_TOKEN).includes("📥")
      && reactionsByTokenOn(discord, PEER_CHANNEL_ID, "hist-reply-2-p1", MAC_TOKEN).includes("📥")
    ) {
      return { aReq1, aReq2, discord };
    }
    return null;
  }, () => `A posted reply records and ✅/📥 marks`);

  assert.deepEqual(reactionsByTokenOn(settled.discord, "alpha-channel", settled.aReq1.id, MAC_TOKEN), ["✅"]);
  assert.deepEqual(reactionsByTokenOn(settled.discord, "alpha-channel", settled.aReq2.id, MAC_TOKEN), ["✅"]);
  assert.equal(
    alpha.events.some((e) => e.event === "agent_message" && e.kind === "notice" && (e.request_id === req1Id || e.request_id === req2Id)),
    false,
    `no expiry notice may be sent: ${JSON.stringify(alpha.events)}`,
  );
});

test("pre-expiry read on A finds a missed peer refusal mark (ignoring non-peer marks) and otherwise expires once with ⚠️ and one expiry notice", async () => {
  const { workspaceA } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  await ensureWebhooks(workspaceA, ["alpha"]);

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = -5 * 60_000;
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
  };
  await startRouter(workspaceA, { env });
  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

  // Request 1: missed peer refusal mark (🚫 from WIN_BOT_ID, plus untrusted ❓ from OWNER_ID).
  const reqMarked = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Refused via missed mark",
    timeout_minutes: 1,
    idempotency_key: "hist-mark-req-1",
  });
  assert.equal(reqMarked.ok, true);
  const markedId = reqMarked.result.request_id;

  // Request 2: no reply and no peer mark (only an untrusted 🚫 from OWNER_ID) -> must expire once.
  const reqUnanswered = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Unanswered request",
    timeout_minutes: 1,
    idempotency_key: "hist-unanswered-req-2",
  });
  assert.equal(reqUnanswered.ok, true);
  const unansweredId = reqUnanswered.result.request_id;

  const { p1Marked, p1Unanswered } = await waitFor(() => {
    const msgs = readState(workspaceA.stateDir).fixtures.discord.messages ?? [];
    const m1 = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(markedId));
    const m2 = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(unansweredId));
    return m1 && m2 ? { p1Marked: m1, p1Unanswered: m2 } : null;
  }, () => `both peer part 1 posts`);

  // Seed reaction users directly in fake Discord state (NO gateway reaction events!).
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.reactionUsers ||= {};
    state.fixtures.discord.reactionUsers[`${p1Marked.id}|❓`] = [{ id: OWNER_ID, username: "Owner", bot: false }];
    state.fixtures.discord.reactionUsers[`${p1Marked.id}|🚫`] = [{ id: WIN_BOT_ID, username: "win-bot", bot: true }];
    state.fixtures.discord.reactionUsers[`${p1Unanswered.id}|🚫`] = [{ id: OWNER_ID, username: "Owner", bot: false }];
  });

  // Request 1 gets `failed` notice with code `not_accepted` (and NO `expired` notice).
  const failNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === markedId),
    () => `A failed notice from pre-expiry mark read: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(failNotice.outcome, "failed");
  assert.equal(failNotice.code, "not_accepted");
  assert.match(failNotice.text, /\bwin\b/);
  assert.match(failNotice.text, /\bnot_accepted\b/);

  // Request 2 gets `expired` notice (untrusted owner 🚫 ignored).
  const expireNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === unansweredId),
    () => `A expired notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(expireNotice.outcome, "expired");

  // Fence: send a quick local-check status call and ensure both got ⚠️ and exactly one notice each.
  const statusRes = await runRouterCli(workspaceA, ["status", "--json"]);
  assert.equal(statusRes.exitCode, 0);
  assert.deepEqual(JSON.parse(statusRes.stdout).agent_messages.open_requests, []);

  assert.equal(
    alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === markedId).length,
    1,
  );
  assert.equal(
    alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === unansweredId).length,
    1,
  );

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const a1 = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(markedId));
    const a2 = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(unansweredId));
    return a1 && a2
      && reactionsByTokenOn(discord, "alpha-channel", a1.id, MAC_TOKEN).includes("⚠️")
      && reactionsByTokenOn(discord, "alpha-channel", a2.id, MAC_TOKEN).includes("⚠️");
  }, () => `both sender-side records marked ⚠️`);
});

test("an incomplete multi-part request whose last part never arrives is never delivered on B and expires on A as unanswered", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 10 * 60_000;
    // Allow part 1 to post to Peer Channel (`skip: 1`), then rate-limit part 2 transiently past maxWaitMs.
    state.fixtures.discord.rateLimits = [{
      method: "POST",
      path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
      skip: 1,
      count: null,
      retryAfter: 0.25,
    }];
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    CCDM_ROUTER_RATE_LIMIT_MAX_WAIT_MS: "100",
  };
  await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 2-part request text (~2700 chars).
  const longText = `${"A".repeat(1700)} ${"B".repeat(1000)}`;
  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: longText,
    timeout_minutes: 1,
    idempotency_key: "incomplete-mp-req-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  // Part 1 landed in Peer Channel, while part 2 never lands.
  const part1Msg = await waitFor(() => {
    const msgs = readState(workspaceA.stateDir).fixtures.discord.messages ?? [];
    return msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
  }, () => `part 1 in Peer Channel`);

  // Request expires on A as unanswered: ⚠️ on A's sender-side record and one expired notice.
  const expiredNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `A expiry notice for incomplete multi-part: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(expiredNotice.outcome, "expired");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    return aReq && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️");
  }, () => `A sender-side record marked ⚠️`);

  // Lift rate limit and send a fresh fence request from A to B to prove B never delivered or marked the incomplete set.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.rateLimits = [];
  });
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Fence after incomplete multi-part",
    timeout_minutes: 5,
    idempotency_key: "incomplete-fence-req",
  });
  assert.equal(fenceRes.ok, true);
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fenceRes.result.request_id),
    () => `B delivered fence request`,
  );

  assert.equal(
    betaWin.events.some((e) => e.request_id === requestId),
    false,
    `B must never deliver incomplete request: ${JSON.stringify(betaWin.events)}`,
  );
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(reactionsByTokenOn(discord, PEER_CHANNEL_ID, part1Msg.id, WIN_TOKEN), []);
  assert.equal(
    (discord.messages ?? []).some((m) => m.channelId === "beta-win-channel" && m.content.includes(requestId)),
    false,
  );
});

test("timeout_minutes defaults to 30 and clamps values above 120 to 120 on Discord's clock", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 15 * 60_000;
  });

  // 1 minute = 20ms => default 30m = 600ms, cap 120m = 2400ms, uncapped 250m would be 5000ms.
  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "20",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "40",
  };
  await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const startMs = Date.now();
  const defaultRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Default 30-minute timeout",
    idempotency_key: "timeout-default-30",
  });
  assert.equal(defaultRes.ok, true);
  const defaultId = defaultRes.result.request_id;

  const cappedRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Capped 120-minute timeout",
    timeout_minutes: 250,
    idempotency_key: "timeout-cap-120",
  });
  assert.equal(cappedRes.ok, true);
  const cappedId = cappedRes.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.request_id === defaultId)
      && betaWin.events.some((e) => e.request_id === cappedId),
    () => `B received both timeout requests`,
  );

  // Verify Peer Channel envelopes carry literal 30 and 120.
  const peerMsgs = (readState(workspaceA.stateDir).fixtures.discord.messages ?? [])
    .filter((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID);
  const parseEnv = (msg) => JSON.parse(msg.content.split("\n")[1]);
  const defaultEnv = parseEnv(peerMsgs.find((m) => m.content.includes(defaultId)));
  const cappedEnv = parseEnv(peerMsgs.find((m) => m.content.includes(cappedId)));
  assert.equal(defaultEnv.timeout_minutes, 30);
  assert.equal(cappedEnv.timeout_minutes, 120);

  // Default 30m request expires first (~640ms).
  const defaultExpired = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === defaultId),
    () => `default 30m expiry notice`,
  );
  assert.equal(defaultExpired.outcome, "expired");
  const defaultElapsed = Date.now() - startMs;
  assert.ok(defaultElapsed >= 500, `default 30m expired too early: ${defaultElapsed}ms`);
  // Capped 120m request must still be open when the 30m request expires.
  assert.equal(
    alpha.events.some((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === cappedId),
    false,
    "120m request should not have expired at 30m",
  );

  // Capped 120m request expires around 2440ms (well before uncapped 250m = 5000ms).
  const cappedExpired = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === cappedId),
    () => `capped 120m expiry notice`,
  );
  assert.equal(cappedExpired.outcome, "expired");
  const cappedElapsed = Date.now() - startMs;
  assert.ok(cappedElapsed >= 2100 && cappedElapsed < 4300, `120m cap should expire near 2440ms, got ${cappedElapsed}ms`);
});

test("a local request on one machine with peer settings and skewed Discord clock still expires as before without touching the Peer Channel", async () => {
  const { workspaceA } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win", "gamma"],
    macProjects: {
      gamma: {
        channel_id: "gamma-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "gamma", "gamma-key");
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);

  // Skew Discord clock +10 minutes ahead to prove local requests stay on local time.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 10 * 60_000;
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
  };
  await startRouter(workspaceA, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");

  // Wait for startup catch-up to finish so we measure only fetches caused by the local exchange.
  await waitFor(
    () => (readState(workspaceA.stateDir).fixtures.discord.fetches ?? []).some((f) => f.channelId === PEER_CHANNEL_ID),
    () => `startup catch-up fetch on ${PEER_CHANNEL_ID}`,
  );
  const peerFetchesBeforeLocalSend = (readState(workspaceA.stateDir).fixtures.discord.fetches ?? [])
    .filter((f) => f.channelId === PEER_CHANNEL_ID).length;

  const sendRes = await alpha.request("agent_request", {
    target: "gamma",
    text: "Local request with peer settings present",
    timeout_minutes: 1,
    idempotency_key: "local-expiry-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  await waitFor(
    () => gamma.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `gamma received local request`,
  );

  // Expires on local clock (~400ms), marks ⚠️ on both local records, delivers one expired notice.
  const expiredNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha local expiry notice`,
  );
  assert.equal(expiredNotice.outcome, "expired");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const aReq = msgs.find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    const gReq = msgs.find((m) => m.channelId === "gamma-channel" && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
    return aReq && gReq
      && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️")
      && reactionsByTokenOn(discord, "gamma-channel", gReq.id, MAC_TOKEN).includes("⚠️");
  }, () => `both local request records marked ⚠️`);

  const lateReply = await gamma.request("agent_reply", {
    request_id: requestId,
    text: "Late local reply",
    idempotency_key: "local-late-rep-1",
  });
  assert.equal(lateReply.ok, false);
  assert.equal(lateReply.error.code, "request_expired");

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.equal(
    (discord.messages ?? []).some((m) => m.channelId === PEER_CHANNEL_ID),
    false,
    "local request must never post in Peer Channel",
  );
  assert.equal(
    (discord.fetches ?? []).filter((f) => f.channelId === PEER_CHANNEL_ID).length,
    peerFetchesBeforeLocalSend,
    "local request expiry must never read Peer Channel",
  );
});

test("a failed Peer Channel read before expiry keeps the request open and retries (including across A's restart), delivering a timely reply or mark or expiring once a read succeeds", async () => {
  // Part A: history read fails at expiry while B replied in time (A's gateway down).
  // Request stays open until the read succeeds, then delivers B's timely reply with ✅ and no expiry notice.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Question answered before transient history read failure",
      timeout_minutes: 2,
      idempotency_key: "n3-history-fail-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request: ${JSON.stringify(betaWin.events)}`,
    );

    // Hold A's gateway down so A misses B's reply live, and fail Peer Channel history GET on A repeatedly until cleared.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.gatewayDown ||= {};
      state.fixtures.discord.gatewayDown[MAC_BOT_ID] = true;
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 500,
      }));
    });

    const replyLiteral = "Timely reply recovered after pre-expiry history failure";
    const repRes = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "n3-history-fail-rep",
    });
    assert.equal(repRes.ok, true, JSON.stringify(repRes));

    // Wait for A's expiry timer to fire and fail its pre-expiry history read.
    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
      () => `expected peer_pre_expiry_history_failed in routerA stdout:\n${routerA.stdout}\n${routerA.stderr}`,
      5000,
    );

    // Request MUST remain open (never expired on a failed read) with no ⚠️ and no notice.
    const statusWhileFailing = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.equal(
      statusWhileFailing.agent_messages.open_requests.some((r) => r.request_id === requestId),
      true,
      `request should remain open while pre-expiry read fails: ${JSON.stringify(statusWhileFailing.agent_messages)}`,
    );
    assert.deepEqual(
      alpha.events.filter((e) => e.event === "agent_message" && e.request_id === requestId),
      [],
    );

    // Clear the REST failure (keeping A's gateway down so only the retried pre-expiry read finds the reply).
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [];
    });

    const replyEv = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply from retried pre-expiry read: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(replyEv.text, replyLiteral);

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
      const peerReply = (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId));
      return aReq && peerReply
        && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("✅")
        && reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerReply.id, MAC_TOKEN).includes("📥");
    }, () => `A marked ✅ and 📥 after retried pre-expiry read`);

    // Fence: confirm no expired notice and no ⚠️ on A's sender record.
    const statusAfter = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.deepEqual(statusAfter.agent_messages.open_requests, []);
    assert.equal(
      alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
      0,
    );
    const discordAfter = readState(workspaceA.stateDir).fixtures.discord;
    const aReqAfter = (discordAfter.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    assert.deepEqual(reactionsByTokenOn(discordAfter, "alpha-channel", aReqAfter.id, MAC_TOKEN), ["✅"]);

    await cleanup();
  }

  // Part B: part-1 mark read fails at expiry while B placed 🚫 (A's gateway down).
  // Request stays open until the mark read succeeds, then delivers `failed` (`not_accepted`), never `expired`.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
      macTargets: ["win:no-accept"],
      winProjects: {
        "no-accept": {
          channel_id: "no-accept-channel",
          type: "codex",
          transport: "router",
        },
      },
    });
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["no-accept"]);

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    // Hold A's gateway down BEFORE sending so A misses B's 🚫 reaction live.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.gatewayDown ||= {};
      state.fixtures.discord.gatewayDown[MAC_BOT_ID] = true;
    });

    const sendRes = await alpha.request("agent_request", {
      target: "win:no-accept",
      text: "Refused request with failing mark read",
      timeout_minutes: 2,
      idempotency_key: "n3-mark-fail-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    // Wait for part 1 to land AND B to place 🚫 on it.
    const part1 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const msg = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
      );
      if (!msg) return null;
      return reactionsByTokenOn(discord, PEER_CHANNEL_ID, msg.id, WIN_TOKEN).includes("🚫") ? msg : null;
    }, () => `B placed 🚫 on part 1`);

    // Fail GET on part 1 (mark read) repeatedly before expiry fires until cleared.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${part1.id}`,
        status: 500,
      }));
    });

    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_message_failed id=${requestId}`),
      () => `expected peer_pre_expiry_message_failed in routerA stdout:\n${routerA.stdout}`,
      5000,
    );

    const statusWhileFailing = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.equal(
      statusWhileFailing.agent_messages.open_requests.some((r) => r.request_id === requestId),
      true,
      `request should remain open while mark read fails: ${JSON.stringify(statusWhileFailing.agent_messages)}`,
    );

    // Clear failure -> retry reads 🚫 and delivers failed notice with not_accepted (not expired).
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [];
    });

    const failNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha failed notice after mark read retry: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(failNotice.outcome, "failed");
    assert.equal(failNotice.code, "not_accepted");

    await cleanup();
  }

  // Part C: pre-expiry read fails, Router A restarts while the read is STILL failing (B replied in time),
  // and after Discord recovers the retry surviving A's restart delivers B's timely reply instead of expiring.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    };
    let routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: "Retry must survive Router A restart",
      timeout_minutes: 2,
      idempotency_key: "n3-restart-retry-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request for restart retry`,
    );

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.gatewayDown ||= {};
      state.fixtures.discord.gatewayDown[MAC_BOT_ID] = true;
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 500,
      }));
    });

    const replyLiteral = "Timely reply delivered after restart retry";
    const repRes = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "n3-restart-retry-rep",
    });
    assert.equal(repRes.ok, true, JSON.stringify(repRes));

    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
      () => `first routerA pre-expiry history failure:\n${routerA.stdout}`,
      5000,
    );

    // Kill and restart Router A while Peer Channel history GET is STILL failing with 500.
    killRouter(routerA);
    await routerA.closed;
    routerA = await startRouter(workspaceA, { env });

    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
      () => `restarted routerA pre-expiry history failure:\n${routerA.stdout}`,
      5000,
    );

    const statusRestarted = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.equal(
      statusRestarted.agent_messages.open_requests.some((r) => r.request_id === requestId),
      true,
      `request should remain open after restart while read still fails: ${JSON.stringify(statusRestarted.agent_messages)}`,
    );

    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [];
    });

    const replyEv = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha2 reply after restart retry: ${JSON.stringify(alpha2.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(replyEv.text, replyLiteral);
    assert.equal(
      alpha2.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
      0,
    );

    await cleanup();
  }

  // Part D: unanswered request stays open while pre-expiry read fails, then expires once the read succeeds.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Unanswered request expiring only after read succeeds",
      timeout_minutes: 2,
      idempotency_key: "n3-unanswered-retry-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered unanswered request`,
    );

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 500,
      }));
    });

    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
      () => `unanswered pre-expiry history failure:\n${routerA.stdout}`,
      5000,
    );

    const statusWhileFailing = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.equal(
      statusWhileFailing.agent_messages.open_requests.some((r) => r.request_id === requestId),
      true,
    );

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [];
    });

    const expNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha expiry notice after read succeeds: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(expNotice.outcome, "expired");
    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
      return aReq && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️");
    }, () => `A sender record marked ⚠️ after read succeeds`);
  }
});

function countPeerReadsByMac(stateDir) {
  const discord = readState(stateDir).fixtures.discord;
  return (discord.requestLog ?? []).filter(
    (entry) => entry.method === "GET"
      && entry.authorization === `Bot ${MAC_TOKEN}`
      && entry.path.startsWith(`/api/v10/channels/${PEER_CHANNEL_ID}/messages`),
  ).length;
}

async function runLocalExpiryFence(alpha, gamma, key) {
  const fenceRes = await alpha.request("agent_request", {
    target: "gamma",
    text: `Fence request ${key}`,
    timeout_minutes: 1,
    idempotency_key: key,
  });
  assert.equal(fenceRes.ok, true, JSON.stringify(fenceRes));
  const fenceId = fenceRes.result.request_id;
  await waitFor(
    () => gamma.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fenceId),
    () => `gamma fence request ${fenceId}`,
  );
  await waitFor(
    () => alpha.events.some((e) => e.event === "agent_message" && e.kind === "notice" && e.outcome === "expired" && e.request_id === fenceId),
    () => `alpha fence expiry notice ${fenceId}: ${JSON.stringify(alpha.events)}`,
    5000,
  );
}

test("pre-expiry Peer Channel 404 (deleted channel or deleted part 1) expires once with ⚠️, notice, log reason, and no further Discord reads", async () => {
  // Part A: Peer Channel deleted (history GET answers 404).
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
      macTargets: ["win:beta-win", "gamma"],
      macProjects: {
        gamma: {
          channel_id: "gamma-channel",
          type: "codex",
          transport: "router",
        },
      },
    });
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceA, "gamma", "gamma-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.requestLog = [];
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
      // Very long retry window proves 404 is treated as conclusive immediately rather than retried.
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "60000",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Request whose Peer Channel is deleted before expiry",
      timeout_minutes: 1,
      idempotency_key: "f1-channel-404-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request before channel 404`,
    );

    const part1 = (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    assert.ok(part1, "expected Peer Channel part 1");

    // Simulate deleted Peer Channel: history GET answers 404 Unknown Channel.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 404,
        body: { code: 10003, message: "Unknown Channel" },
      }));
    });

    const expNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha expiry notice on channel 404: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(expNotice.outcome, "expired");

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
      return aReq && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️");
    }, () => `A sender record marked ⚠️ on channel 404`);

    // Router log names the request ID and why it expired.
    assert.match(
      routerA.stdout,
      new RegExp(`agent_request_expired id=${requestId} reason=.*404`),
      `expected single expiry log line with reason in routerA stdout:\n${routerA.stdout}`,
    );

    // router status no longer lists the request as open.
    const statusAfter = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.deepEqual(statusAfter.agent_messages.open_requests, []);

    // agent-messages log records the expiry reason cleanly in JSON and text.
    const logJsonRes = await runScript(workspaceA, "scripts/ccdm", {
      args: ["agent-messages", "log", "--request", requestId, "--json"],
      env: { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir },
    });
    assert.equal(logJsonRes.exitCode, 0, logJsonRes.stderr || logJsonRes.stdout);
    assert.equal(logJsonRes.stderr, "");
    const logEntries = JSON.parse(logJsonRes.stdout);
    assert.equal(logEntries.length, 1);
    assert.equal(logEntries[0].outcome, "expired");
    assert.match(logEntries[0].reason ?? "", /404/);

    const logTextRes = await runScript(workspaceA, "scripts/ccdm", {
      args: ["agent-messages", "log", "--request", requestId],
      env: { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir },
    });
    assert.equal(logTextRes.exitCode, 0, logTextRes.stderr || logTextRes.stdout);
    assert.match(logTextRes.stdout, /reason=.*404/);

    // No futile part-1 GET after history 404, and no further Peer Channel reads across a later local expiry fence.
    const readsAtExpiry = countPeerReadsByMac(workspaceA.stateDir);
    const part1Reads = (readState(workspaceA.stateDir).fixtures.discord.requestLog ?? []).filter(
      (entry) => entry.method === "GET"
        && entry.authorization === `Bot ${MAC_TOKEN}`
        && entry.path.startsWith(`/api/v10/channels/${PEER_CHANNEL_ID}/messages/${part1.id}`),
    );
    assert.equal(part1Reads.length, 0, `expected no part-1 GET after channel 404: ${JSON.stringify(part1Reads)}`);

    await runLocalExpiryFence(alpha, gamma, "f1-channel-404-fence");

    assert.equal(
      countPeerReadsByMac(workspaceA.stateDir),
      readsAtExpiry,
      "no further Peer Channel reads may happen after conclusive 404 expiry",
    );
    assert.equal(
      alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
      1,
    );
    const discordAfter = readState(workspaceA.stateDir).fixtures.discord;
    const aReqAfter = (discordAfter.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    assert.deepEqual(reactionsByTokenOn(discordAfter, "alpha-channel", aReqAfter.id, MAC_TOKEN), ["⚠️"]);

    await cleanup();
  }

  // Part B: Peer Channel exists (history GET 200 empty), part 1 deleted (part-1 GET answers 404).
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
      macTargets: ["win:beta-win", "gamma"],
      macProjects: {
        gamma: {
          channel_id: "gamma-channel",
          type: "codex",
          transport: "router",
        },
      },
    });
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceA, "gamma", "gamma-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.requestLog = [];
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "60000",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Request whose part 1 is deleted before expiry",
      timeout_minutes: 1,
      idempotency_key: "f1-part1-404-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request before part-1 404`,
    );

    const part1 = (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    assert.ok(part1, "expected Peer Channel part 1");

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${part1.id}`,
        status: 404,
        body: { code: 10008, message: "Unknown Message" },
      }));
    });

    const expNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha expiry notice on part-1 404: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(expNotice.outcome, "expired");
    assert.match(
      routerA.stdout,
      new RegExp(`agent_request_expired id=${requestId} reason=.*404`),
      `expected part-1 404 expiry log line:\n${routerA.stdout}`,
    );

    const logJsonRes = await runScript(workspaceA, "scripts/ccdm", {
      args: ["agent-messages", "log", "--request", requestId, "--json"],
      env: { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir },
    });
    assert.equal(logJsonRes.exitCode, 0, logJsonRes.stderr || logJsonRes.stdout);
    const logEntries = JSON.parse(logJsonRes.stdout);
    assert.equal(logEntries[0].outcome, "expired");
    assert.match(logEntries[0].reason ?? "", /404/);

    const readsAtExpiry = countPeerReadsByMac(workspaceA.stateDir);
    await runLocalExpiryFence(alpha, gamma, "f1-part1-404-fence");
    assert.equal(
      countPeerReadsByMac(workspaceA.stateDir),
      readsAtExpiry,
      "no further Peer Channel reads may happen after conclusive part-1 404 expiry",
    );
  }
});

test("pre-expiry 403 retries inside the retry window (delivering a timely reply if access returns) and expires once with no further reads once the window passes", async () => {
  // Part A: 403 persists longer than CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
      macTargets: ["win:beta-win", "gamma"],
      macProjects: {
        gamma: {
          channel_id: "gamma-channel",
          type: "codex",
          transport: "router",
        },
      },
    });
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceA, "gamma", "gamma-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.requestLog = [];
    });

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "700",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Request facing sustained 403 past the retry window",
      timeout_minutes: 1,
      idempotency_key: "f1-403-window-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request before sustained 403`,
    );

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = Array.from({ length: 200 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 403,
        body: { code: 50001, message: "Missing Access" },
      }));
    });

    // Wait for first failed pre-expiry history read and confirm the request stays open inside the window.
    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
      () => `first 403 pre-expiry history failure:\n${routerA.stdout}`,
      5000,
    );
    const statusMidWindow = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.equal(
      statusMidWindow.agent_messages.open_requests.some((r) => r.request_id === requestId),
      true,
      `request should remain open inside the retry window: ${JSON.stringify(statusMidWindow.agent_messages)}`,
    );
    assert.equal(
      alpha.events.filter((e) => e.event === "agent_message" && e.request_id === requestId).length,
      0,
    );

    // Once the 700ms retry window passes, the request expires once with ⚠️, notice, log line, and journal reason.
    const expNotice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha expiry notice after 403 retry window elapsed: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(expNotice.outcome, "expired");

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
      return aReq && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️");
    }, () => `A sender record marked ⚠️ after 403 retry window elapsed`);

    // Must have retried more than once before expiring.
    const failed403Count = (readState(workspaceA.stateDir).fixtures.discord.restFailureUses ?? [])
      .filter((u) => u.path === `/api/v10/channels/${PEER_CHANNEL_ID}/messages` && u.status === 403)
      .length;
    assert.ok(failed403Count >= 2, `expected retries inside window before expiry, saw ${failed403Count}`);

    assert.match(
      routerA.stdout,
      new RegExp(`agent_request_expired id=${requestId} reason=.*retry window`),
      `expected expiry log line naming retry window:\n${routerA.stdout}`,
    );

    const statusAfter = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    assert.deepEqual(statusAfter.agent_messages.open_requests, []);

    const logJsonRes = await runScript(workspaceA, "scripts/ccdm", {
      args: ["agent-messages", "log", "--request", requestId, "--json"],
      env: { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir },
    });
    assert.equal(logJsonRes.exitCode, 0, logJsonRes.stderr || logJsonRes.stdout);
    const logEntries = JSON.parse(logJsonRes.stdout);
    assert.equal(logEntries[0].outcome, "expired");
    assert.match(logEntries[0].reason ?? "", /retry window/);

    const readsAtExpiry = countPeerReadsByMac(workspaceA.stateDir);
    await runLocalExpiryFence(alpha, gamma, "f1-403-window-fence");
    assert.equal(
      countPeerReadsByMac(workspaceA.stateDir),
      readsAtExpiry,
      "no further Peer Channel reads may happen after retry-window expiry",
    );
    assert.equal(
      alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
      1,
    );

    await cleanup();
  }

  // Part B: 403 clears inside the retry window while B's timely reply is waiting -> reply delivered, no expiry notice.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    const env = {
      CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
      CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "15000",
    };
    const routerA = await startRouter(workspaceA, { env });
    await startRouter(workspaceB, { env });

    const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sendRes = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: "Request whose 403 clears inside the retry window",
      timeout_minutes: 2,
      idempotency_key: "f1-403-recovers-req",
    });
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
    const requestId = sendRes.result.request_id;

    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `B delivered request for 403 recovery`,
    );

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.gatewayDown ||= {};
      state.fixtures.discord.gatewayDown[MAC_BOT_ID] = true;
      state.fixtures.discord.restFailures = Array.from({ length: 50 }, () => ({
        method: "GET",
        path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
        status: 403,
        body: { code: 50001, message: "Missing Access" },
      }));
    });

    const replyLiteral = "Timely reply delivered when 403 clears inside window";
    const repRes = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: replyLiteral,
      idempotency_key: "f1-403-recovers-rep",
    });
    assert.equal(repRes.ok, true, JSON.stringify(repRes));

    await waitFor(
      () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
      () => `expected 403 pre-expiry history failure:\n${routerA.stdout}`,
      5000,
    );

    // Clear 403 while keeping A's gateway down so only the retry finds B's reply.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [];
    });

    const replyEv = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
      () => `alpha reply after 403 clears: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
      5000,
    );
    assert.equal(replyEv.text, replyLiteral);
    assert.equal(
      alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
      0,
    );

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
      const peerReply = (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId));
      return aReq && peerReply
        && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("✅")
        && reactionsByTokenOn(discord, PEER_CHANNEL_ID, peerReply.id, MAC_TOKEN).includes("📥");
    }, () => `A marked ✅ and 📥 after 403 cleared`);
  }
});

test("restarting Router A during the pre-expiry retry window does not restart the window", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win", "gamma"],
    macProjects: {
      gamma: {
        channel_id: "gamma-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "gamma", "gamma-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });

  // 60 s retry window: if restarting Router A restarted the window from restart time,
  // advancing Discord's clock from +45 s to +62 s (only 17 s after restart) would NOT
  // expire the request for another 43 s. Counting from the journalled expiry instant
  // expires it immediately at +62 s.
  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "60000",
  };
  let routerA = await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const sendRes = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Restart during 403 retry window must not reset window",
    timeout_minutes: 1,
    idempotency_key: "f1-restart-window-req",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `B delivered request before restart window test`,
  );

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restFailures = Array.from({ length: 200 }, () => ({
      method: "GET",
      path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`,
      status: 403,
      body: { code: 50001, message: "Missing Access" },
    }));
  });

  await waitFor(
    () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
    () => `first routerA 403 failure:\n${routerA.stdout}`,
    5000,
  );

  // Stop Router A and advance Discord's clock to 45 s past send (still 15 s left in the 60 s window).
  killRouter(routerA);
  await routerA.closed;

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 45_000;
  });

  routerA = await startRouter(workspaceA, { env });

  await waitFor(
    () => routerA.stdout.includes(`peer_pre_expiry_history_failed id=${requestId}`),
    () => `restarted routerA 403 failure inside remaining window:\n${routerA.stdout}`,
    5000,
  );

  // Still inside the original 60 s window -> remains open.
  const statusStillOpen = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
  assert.equal(
    statusStillOpen.agent_messages.open_requests.some((r) => r.request_id === requestId),
    true,
    `request should still be open at +45 s of 60 s window: ${JSON.stringify(statusStillOpen.agent_messages)}`,
  );

  const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");

  // Advance Discord's clock to +62 s (past original expires_at + 60 s, only ~17 s since restart).
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 62_000;
  });

  const expNotice = await waitFor(
    () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha2 expiry notice when original 60 s window elapses after restart: ${JSON.stringify(alpha2.events)}\n${routerA.stdout}`,
    5000,
  );
  assert.equal(expNotice.outcome, "expired");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    return aReq && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️");
  }, () => `A sender record marked ⚠️ after restart window elapsed`);

  assert.match(
    routerA.stdout,
    new RegExp(`agent_request_expired id=${requestId} reason=.*retry window`),
    `expected expiry log line after restart:\n${routerA.stdout}`,
  );

  const statusAfter = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
  assert.deepEqual(statusAfter.agent_messages.open_requests, []);

  const readsAtExpiry = countPeerReadsByMac(workspaceA.stateDir);
  await runLocalExpiryFence(alpha2, gamma, "f1-restart-window-fence");
  assert.equal(
    countPeerReadsByMac(workspaceA.stateDir),
    readsAtExpiry,
    "no further Peer Channel reads may happen after post-restart retry-window expiry",
  );
});

function buildFillerHistory(prefix, count, startMs) {
  // Newest-first, as Discord stores channel history.
  const messages = [];
  for (let i = count; i >= 1; i -= 1) {
    messages.push({
      id: `${prefix}-${i}`,
      channel_id: PEER_CHANNEL_ID,
      type: 0,
      author: { id: OWNER_ID, username: "Owner", bot: false },
      timestamp: new Date(startMs + i).toISOString(),
      edited_timestamp: null,
      content: `filler ${i}`,
    });
  }
  return messages;
}

test("pre-expiry Peer Channel read hitting the 10-page cap with a full last page retries inside the window and expires once when elapsed", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win", "gamma"],
    macProjects: {
      gamma: {
        channel_id: "gamma-channel",
        type: "codex",
        transport: "router",
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "gamma", "gamma-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "1500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "60000",
  };
  const routerA = await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Pre-expiry read hits 10-page cap",
    timeout_minutes: 1,
    idempotency_key: "k6-cap-hit-req",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `B delivered request ${requestId}`,
  );

  const part1 = readState(workspaceA.stateDir).fixtures.discord.messages
    .find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
  assert.ok(part1, "expected Peer Channel part 1");
  const part1Ms = Date.parse(part1.timestamp);

  // Seed 1,000 filler messages after part 1 (10 full pages of 100) so the
  // pre-expiry read hits MAX_PRE_EXPIRY_PAGES with a full last page.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.history ||= {};
    state.fixtures.discord.history[PEER_CHANNEL_ID] = buildFillerHistory("k6-full", 1000, part1Ms);
    state.fixtures.discord.clockOffsetMs = 2000;
  });

  // Wait for at least two capped pre-expiry read attempts (>= 20 history page fetches),
  // proving the capped read returned inconclusive and triggered the bounded retry.
  await waitFor(() => {
    const fetches = (readState(workspaceA.stateDir).fixtures.discord.historyFetches ?? [])
      .filter((f) => f.channelId === PEER_CHANNEL_ID && f.authorization === `Bot ${MAC_TOKEN}`);
    return fetches.length >= 20 ? fetches : null;
  }, () => `expected retry after 10-page cap; stdout:\n${routerA.stdout}`, 6000);

  // Still inside the 60 s retry window: must remain open with no expiry notice.
  assert.equal(
    alpha.events.filter((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId).length,
    0,
    `must not expire inside retry window when 10-page cap was hit: ${JSON.stringify(alpha.events)}`,
  );
  const statusWhileRetrying = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
  assert.equal(
    statusWhileRetrying.agent_messages.open_requests.some((r) => r.request_id === requestId),
    true,
    `request should still be open inside retry window: ${JSON.stringify(statusWhileRetrying.agent_messages)}`,
  );

  // Advance past the 60 s retry window -> expires once with ⚠️, notice, reason, and stops reading.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 65_000;
  });

  const expNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha expiry notice after retry window elapsed: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
    5000,
  );
  assert.equal(expNotice.outcome, "expired");

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const aReq = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(requestId));
    return aReq && reactionsByTokenOn(discord, "alpha-channel", aReq.id, MAC_TOKEN).includes("⚠️");
  }, () => `A sender record marked ⚠️ after capped retry window elapsed`);

  assert.match(
    routerA.stdout,
    new RegExp(`agent_request_expired id=${requestId} reason=.*10-page cap`),
    `expected expiry reason to name the 10-page cap:\n${routerA.stdout}`,
  );

  const logTextRes = await runScript(workspaceA, "scripts/ccdm", {
    args: ["agent-messages", "log", "--request", requestId],
    env: { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir },
  });
  assert.equal(logTextRes.exitCode, 0, logTextRes.stderr || logTextRes.stdout);
  assert.match(logTextRes.stdout, /reason=.*10-page cap/);

  const statusAfter = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
  assert.deepEqual(statusAfter.agent_messages.open_requests, []);

  const readsAtExpiry = countPeerReadsByMac(workspaceA.stateDir);
  await runLocalExpiryFence(alpha, gamma, "k6-cap-hit-fence");
  assert.equal(
    countPeerReadsByMac(workspaceA.stateDir),
    readsAtExpiry,
    "no further Peer Channel reads may happen after capped retry-window expiry",
  );
});

test("pre-expiry Peer Channel read with 999 messages after part 1 (partial 10th page) is conclusive and expires immediately", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const env = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "1500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_RETRY_WINDOW_MS: "60000",
  };
  const routerA = await startRouter(workspaceA, { env });
  await startRouter(workspaceB, { env });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Pre-expiry read sees partial 10th page",
    timeout_minutes: 1,
    idempotency_key: "k6-partial-last-page-req",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const requestId = sendRes.result.request_id;

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `B delivered request ${requestId}`,
  );

  const part1 = readState(workspaceA.stateDir).fixtures.discord.messages
    .find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId));
  assert.ok(part1, "expected Peer Channel part 1");
  const part1Ms = Date.parse(part1.timestamp);

  // 999 filler messages = 9 full pages of 100 + 10th page of 99 (not full -> conclusive).
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.history ||= {};
    state.fixtures.discord.history[PEER_CHANNEL_ID] = buildFillerHistory("k6-partial", 999, part1Ms);
    state.fixtures.discord.clockOffsetMs = 2000;
  });

  // Still well inside the 60 s retry window, yet expires immediately because the 10th page was partial.
  const expNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha immediate expiry on partial 10th page: ${JSON.stringify(alpha.events)}\n${routerA.stdout}`,
    5000,
  );
  assert.equal(expNotice.outcome, "expired");

  const fetches = (readState(workspaceA.stateDir).fixtures.discord.historyFetches ?? [])
    .filter((f) => f.channelId === PEER_CHANNEL_ID && f.authorization === `Bot ${MAC_TOKEN}`);
  assert.equal(fetches.length, 10, `expected exactly 10 pages (9 full + 1 partial), got ${fetches.length}`);
});
