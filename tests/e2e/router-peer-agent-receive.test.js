import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage, injectDiscordReaction, runPreloadProbe } from "./support/bridge.js";
import {
  MAC_BOT_ID,
  MAC_TOKEN,
  PEER_CHANNEL_ID,
  WIN_BOT_ID,
  WIN_TOKEN,
  connectAgentProject,
  createMacAndWinWorkspaces,
  ensureWebhooks,
  fenceOwnerMessage,
  holdGatewayDown,
  reactionsByTokenOn,
  sha256,
  wakeGateway,
} from "./support/peer.js";
import {
  OWNER_ID,
  agentMinuteMs,
  connectRoot,
  killRouter,
  runRouterCli,
  seedThreads,
  startRouter,
  waitFor,
  writeProjectKey,
  writeRootKey,
} from "./support/router.js";
import { runScript } from "./support/runner.js";
import { readState, updateState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

const require = createRequire(import.meta.url);
const { extractMessageText } = require("../../scripts/router/agent-messages/record-format.js");

test.afterEach(cleanup);

test("accepted peer Agent Request crosses from A to B, posts linked root-bot record, marks 📥, and delivers with from.machine", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  assert.equal(alpha.hello.type, "hello_ok");
  assert.equal(betaWin.hello.type, "hello_ok");

  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Check Windows build status",
    idempotency_key: "recv-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const { request_id: requestId } = sendRes.result;

  const delivered = await waitFor(
    () => betaWin.events.find((event) => event.event === "agent_message" && event.request_id === requestId),
    () => `beta-win agent_message: ${JSON.stringify(betaWin.events)}`,
  );

  assert.equal(delivered.kind, "request");
  assert.equal(delivered.request_id, requestId);
  assert.deepEqual(delivered.from, {
    project: "alpha",
    provider: "claude",
    conversation_id: "alpha-channel",
    machine: "mac",
  });
  assert.equal(delivered.text, "Check Windows build status");
  assert.equal(delivered.depth, 1);
  assert.ok(Number.isFinite(Date.parse(delivered.expires_at)), `expected ISO expires_at, got ${delivered.expires_at}`);
  assert.equal(delivered.post?.channel_id, "beta-win-channel");
  assert.ok(delivered.post?.message_id, JSON.stringify(delivered.post));

  // Verify A's sender record, Peer Channel part 1, B's root-bot record, and B's 📥 reaction.
  const settled = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const senderPost = msgs.find((m) => m.channelId === "alpha-channel" && m.webhookId);
    const peerPart1 = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID);
    const receiverPost = msgs.find((m) => m.id === delivered.post.message_id);
    const takenMark = (discord.reactions ?? []).find(
      (r) => peerPart1
        && r.channelId === PEER_CHANNEL_ID
        && r.messageId === peerPart1.id
        && r.authorization === `Bot ${WIN_TOKEN}`
        && decodeURIComponent(r.emoji) === "📥",
    );
    if (senderPost && peerPart1 && receiverPost && takenMark) {
      return { senderPost, peerPart1, receiverPost, takenMark, discord };
    }
    return null;
  }, () => `settled peer request: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord)}`);

  const { senderPost, receiverPost, discord } = settled;
  assert.equal(receiverPost.channelId, "beta-win-channel");
  assert.equal(receiverPost.authorId, WIN_BOT_ID);
  assert.equal(receiverPost.webhookId, undefined);
  assert.deepEqual(receiverPost.allowedMentions, { parse: [] });
  assert.equal(
    extractMessageText(receiverPost),
    `-# ⇄ **Agent Request ← alpha-claude @ mac** · ${requestId} · 26 chars · [counterpart](https://discord.com/channels/guild-id/alpha-channel/${senderPost.id})`,
  );

  // Machine B never posts messages in the Peer Channel (only adds reactions).
  assert.deepEqual(
    (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID),
    [],
  );

  // Same-launch reconnect before ack re-delivers with the same delivery_id; ack stops re-delivery.
  const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const redelivered = await waitFor(
    () => betaWin2.events.find((event) => event.event === "agent_message" && event.delivery_id === delivered.delivery_id),
    () => `beta-win redelivery: ${JSON.stringify(betaWin2.events)}`,
  );
  assert.equal(redelivered.request_id, requestId);

  const ackRes = await betaWin2.request("agent_message_ack", { delivery_id: delivered.delivery_id });
  assert.equal(ackRes.ok, true, JSON.stringify(ackRes));
});

function writeSpecialKey(workspace, filename, key) {
  const keysDir = path.join(workspace.routerStateDir, "keys");
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(keysDir, filename), `${key}\n`, { mode: 0o600 });
}

async function connectRole(workspace, role, key) {
  const { RouterClient } = createRequire(import.meta.url)(path.join(workspace.repoDir, "scripts/router/client.js"));
  const client = new RouterClient({ socketPath: workspace.socketPath, key, role });
  const events = [];
  client.on("event", (event) => events.push(event));
  await client.connect();
  registerTeardownCallback(() => client.close());
  return { client, events, hello: client.hello };
}

function reactionsByWinOn(discord, messageId) {
  return reactionsByTokenOn(discord, PEER_CHANNEL_ID, messageId, WIN_TOKEN);
}

test("multi-part peer Agent Request crosses in several parts and is delivered once with exact literal text", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Multi-part body (~3100 chars) that also embeds a fake header & JSON inside the text
  // to verify line-position parsing never scans body text.
  const embeddedLine = '-# ⇄ Agent Request from **evil @ mac** to **beta-win @ win** · req-fake\n{"v":1,"kind":"request"}';
  const longText = `Start of multi-part request.\n${embeddedLine}\n${"line-payload-0123456789 ".repeat(125)}End of multi-part request.`;
  assert.ok(longText.length > 2500 && longText.length < 4000, `length=${longText.length}`);

  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: longText,
    idempotency_key: "multipart-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const { request_id: requestId } = sendRes.result;

  const delivered = await waitFor(
    () => betaWin.events.find((event) => event.event === "agent_message" && event.request_id === requestId),
    () => `beta-win multi-part delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(delivered.text, longText);

  // Fence with a second valid request to prove the multi-part request delivered exactly once.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence after multipart",
    idempotency_key: "multipart-fence",
  });
  assert.equal(fenceRes.ok, true, JSON.stringify(fenceRes));
  await waitFor(
    () => betaWin.events.some((event) => event.event === "agent_message" && event.request_id === fenceRes.result.request_id),
    () => `beta-win fence: ${JSON.stringify(betaWin.events)}`,
  );

  assert.equal(
    betaWin.events.filter((event) => event.event === "agent_message" && event.request_id === requestId).length,
    1,
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const peerParts = (discord.messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
  );
  assert.ok(peerParts.length >= 2, `expected multi-part Peer Channel post, got ${peerParts.length}`);
  assert.deepEqual(reactionsByWinOn(discord, peerParts[0].id), ["📥"]);
  assert.deepEqual(reactionsByWinOn(discord, peerParts[1].id), []);
  assert.deepEqual(
    (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID),
    [],
  );
});

test("B refuses missing Accept, unknown/remote/mismatched targets with 🚫 and offline/incapable listeners with 💤 without posting on B", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macExtra: { agent_message_limits: { open_requests: 20 } },
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: [
          "win:beta-win",
          "win:no-accept",
          "win:unknown-proj",
          "win:remote-proj",
          "win:other-win",
        ],
      },
      gamma: {
        channel_id: "gamma-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
      },
    },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
      "no-accept": {
        channel_id: "no-accept-channel",
        type: "codex",
        transport: "router",
      },
      "remote-proj": {
        channel_id: "remote-proj-channel",
        type: "claude",
        transport: "router",
        path: "remote:some-vm",
        agent_message_accepts: ["mac:alpha"],
      },
      "other-win": {
        channel_id: "other-win-channel",
        type: "codex",
        transport: "router",
      },
    },
  });

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "gamma", "gamma-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  writeProjectKey(workspaceB, "no-accept", "no-accept-key");
  writeProjectKey(workspaceB, "other-win", "other-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win", "no-accept", "other-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
  // Connect live listeners on no-accept and other-win to prove 🚫 happens before liveness.
  const noAcceptSession = await connectAgentProject(workspaceB, "no-accept", "no-accept-key");
  const otherWinSession = await connectAgentProject(workspaceB, "other-win", "other-win-key");

  async function expectPeerMark(sender, target, key, expectedEmoji) {
    const res = await sender.request("agent_request", {
      target,
      text: `test ${key}`,
      idempotency_key: key,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const reqId = res.result.request_id;
    const part1 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const msg = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(reqId),
      );
      if (!msg) return null;
      const marks = reactionsByWinOn(discord, msg.id);
      return marks.includes(expectedEmoji) ? { msg, marks } : null;
    }, () => `mark ${expectedEmoji} for ${key} (${reqId}): ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);
    assert.deepEqual(part1.marks, [expectedEmoji]);
    return reqId;
  }

  // 1. Missing Accept on target project -> 🚫
  await expectPeerMark(alpha, "win:no-accept", "ref-no-accept", "🚫");
  // 2. Target project B does not have -> 🚫
  await expectPeerMark(alpha, "win:unknown-proj", "ref-unknown", "🚫");
  // 3. remote: project on B (even with Accept listed) -> 🚫
  await expectPeerMark(alpha, "win:remote-proj", "ref-remote", "🚫");
  // 4. Accept for mac:alpha on beta-win does not admit mac:gamma -> 🚫
  await expectPeerMark(gamma, "win:beta-win", "ref-wrong-sender", "🚫");
  // 5. Accept for mac:alpha on beta-win does not admit alpha -> other-win -> 🚫
  await expectPeerMark(alpha, "win:other-win", "ref-wrong-target", "🚫");
  // 6. Accept present on beta-win, no live listener -> 💤
  await expectPeerMark(alpha, "win:beta-win", "ref-offline-none", "💤");
  // 7. Accept present on beta-win, listener connected WITHOUT agent_messages capability -> 💤
  const incapableBeta = await connectAgentProject(workspaceB, "beta-win", "beta-win-key", { capabilities: [] });
  assert.equal(incapableBeta.hello.type, "hello_ok");
  await expectPeerMark(alpha, "win:beta-win", "ref-offline-incapable", "💤");

  // Fence: connect a capable beta-win listener and send an accepted request.
  const capableBeta = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence accepted",
    idempotency_key: "ref-fence",
  });
  await waitFor(
    () => capableBeta.events.some((event) => event.event === "agent_message" && event.request_id === fenceRes.result.request_id),
    () => `capable beta-win fence: ${JSON.stringify(capableBeta.events)}`,
  );

  // Nothing posted on B for any refused request, nothing delivered to no-accept / other-win / incapableBeta,
  // and B never posted in the Peer Channel.
  assert.deepEqual(noAcceptSession.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(otherWinSession.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(incapableBeta.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(
    capableBeta.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [fenceRes.result.request_id],
  );
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const winProjectPosts = (discord.messages ?? []).filter(
    (m) => ["beta-win-channel", "no-accept-channel", "remote-proj-channel", "other-win-channel"].includes(m.channelId),
  );
  assert.equal(winProjectPosts.length, 1, JSON.stringify(winProjectPosts));
  assert.ok(extractMessageText(winProjectPosts[0]).includes(fenceRes.result.request_id));
  assert.deepEqual(
    (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID),
    [],
  );
});

test("B marks ⚠️ on chars or sha256 mismatch, and ignores incomplete multi-part sets and already-expired requests with no mark", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 1. chars mismatch (literal "hello from mac" is 14 chars, sha256 valid, chars set to 99) -> ⚠️
  injectDiscordMessage(workspaceA, {
    id: "bad-chars-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-badchars001",
      '{"v":1,"kind":"request","id":"req-badchars001","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":99,"sha256":"cf8b0e538a274fd8c672eddd01e5aeb8b1e785fd1ab56123fddf6f68b54da48b","sender_post":null}',
      "hello from mac",
    ].join("\n"),
  });

  // 2. sha256 mismatch (chars=14 correct, sha256 wrong) -> ⚠️
  injectDiscordMessage(workspaceA, {
    id: "bad-hash-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-badhash0002",
      '{"v":1,"kind":"request","id":"req-badhash0002","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":14,"sha256":"0000000000000000000000000000000000000000000000000000000000000000","sender_post":null}',
      "hello from mac",
    ].join("\n"),
  });

  // 3. Incomplete multi-part set (parts: 2, only part 1 sent) -> NO mark, NO post, NO delivery.
  injectDiscordMessage(workspaceA, {
    id: "missing-part-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-missing0003",
      '{"v":1,"kind":"request","id":"req-missing0003","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":2,"chars":13,"sha256":"f63ad343f39eb9d46ccac4d094223a69f8defdd50e92a9372f88c93304e22636","sender_post":null}',
      "part one text",
    ].join("\n"),
  });

  // 4. Already-expired request (part 1 timestamp 45 minutes ago, timeout_minutes: 30) -> NO mark, NO post, NO delivery.
  injectDiscordMessage(workspaceA, {
    id: "expired-peer-msg",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    createdTimestamp: Date.now() - 45 * 60_000,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-expired0004",
      '{"v":1,"kind":"request","id":"req-expired0004","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":20,"sha256":"37eb65c4008dad9e0f417f18f95b6b96a4c43a18b5529e1eda8c5694fa5067dd","sender_post":null}',
      "expired request text",
    ].join("\n"),
  });

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByWinOn(discord, "bad-chars-msg").includes("⚠️")
      && reactionsByWinOn(discord, "bad-hash-msg").includes("⚠️");
  }, () => `⚠️ marks: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // Fence: send a later valid request and wait for delivery.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence valid request",
    idempotency_key: "integrity-fence",
  });
  await waitFor(
    () => betaWin.events.some((event) => event.event === "agent_message" && event.request_id === fenceRes.result.request_id),
    () => `beta-win fence: ${JSON.stringify(betaWin.events)}`,
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(reactionsByWinOn(discord, "bad-chars-msg"), ["⚠️"]);
  assert.deepEqual(reactionsByWinOn(discord, "bad-hash-msg"), ["⚠️"]);
  assert.deepEqual(reactionsByWinOn(discord, "missing-part-msg"), []);
  assert.deepEqual(reactionsByWinOn(discord, "expired-peer-msg"), []);
  assert.deepEqual(
    betaWin.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [fenceRes.result.request_id],
  );
  const betaPosts = (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel");
  assert.equal(betaPosts.length, 1, JSON.stringify(betaPosts));
});

test("B ignores untrusted authors, wrong to_machine/from_machine, v2, invalid JSON, and edited messages with no mark, post, or delivery", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const validEnvelopeContent = (id, overrides = {}) => {
    const env = {
      v: 1,
      kind: "request",
      id,
      from_machine: "mac",
      to_machine: "win",
      from: { project: "alpha", provider: "claude", conversation_id: "alpha-channel" },
      target: { project: "beta-win" },
      depth: 1,
      timeout_minutes: 30,
      parts: 1,
      chars: 18,
      sha256: "08bdfcf373ba9317fa83f7f174758a610f72183cd4c1b8785e6a90d31eaab4bf",
      sender_post: null,
      ...overrides,
    };
    return [
      `-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · ${id}`,
      JSON.stringify(env),
      "crafted valid text",
    ].join("\n");
  };

  const ignoredIds = [];

  // 1. Author is the owner
  ignoredIds.push("ign-owner");
  injectDiscordMessage(workspaceA, {
    id: "ign-owner",
    channelId: PEER_CHANNEL_ID,
    author: { id: OWNER_ID, username: "Owner", bot: false },
    content: validEnvelopeContent("req-ign-owner"),
  });

  // 2. Author is B's own bot
  ignoredIds.push("ign-own-bot");
  injectDiscordMessage(workspaceA, {
    id: "ign-own-bot",
    channelId: PEER_CHANNEL_ID,
    asBot: WIN_TOKEN,
    content: validEnvelopeContent("req-ign-ownbot"),
  });

  // 3. Author is a third bot
  ignoredIds.push("ign-third-bot");
  injectDiscordMessage(workspaceA, {
    id: "ign-third-bot",
    channelId: PEER_CHANNEL_ID,
    author: { id: "333444555666777888", username: "ThirdBot", bot: true },
    content: validEnvelopeContent("req-ign-thirdbot"),
  });

  // 4. Author is a webhook
  ignoredIds.push("ign-webhook");
  injectDiscordMessage(workspaceA, {
    id: "ign-webhook",
    channelId: PEER_CHANNEL_ID,
    webhookId: "peer-webhook-1",
    author: { id: MAC_BOT_ID, username: "mac-bot", bot: true },
    content: validEnvelopeContent("req-ign-webhook"),
  });

  // 5. Peer bot wrote it for another to_machine
  ignoredIds.push("ign-other-to");
  injectDiscordMessage(workspaceA, {
    id: "ign-other-to",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: validEnvelopeContent("req-ign-otherto", { to_machine: "linux" }),
  });

  // 6. from_machine is not the label recorded for MAC_BOT_ID
  ignoredIds.push("ign-wrong-from");
  injectDiscordMessage(workspaceA, {
    id: "ign-wrong-from",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: validEnvelopeContent("req-ign-wrongfrom", { from_machine: "impostor" }),
  });

  // 7. v is 2
  ignoredIds.push("ign-v2");
  injectDiscordMessage(workspaceA, {
    id: "ign-v2",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: validEnvelopeContent("req-ign-v2", { v: 2 }),
  });

  // 8. Envelope line is not valid JSON
  ignoredIds.push("ign-bad-json");
  injectDiscordMessage(workspaceA, {
    id: "ign-bad-json",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-ign-badjson",
      "{not-valid-json",
      "crafted valid text",
    ].join("\n"),
  });

  // 9a. Posted plain message edited via PATCH into a valid request
  const editedContent = validEnvelopeContent("req-ign-edited");
  const patchProbe = await runPreloadProbe(workspaceA, `
    (async () => {
      const postRes = await fetch("https://discord.com/api/v10/channels/${PEER_CHANNEL_ID}/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${MAC_TOKEN}", "content-type": "application/json" },
        body: JSON.stringify({ content: "initial harmless post", allowed_mentions: { parse: [] } }),
      });
      const posted = await postRes.json();
      await fetch("https://discord.com/api/v10/channels/${PEER_CHANNEL_ID}/messages/" + posted.id, {
        method: "PATCH",
        headers: { Authorization: "Bot ${MAC_TOKEN}", "content-type": "application/json" },
        body: JSON.stringify({ content: ${JSON.stringify(editedContent)}, allowed_mentions: { parse: [] } }),
      });
      console.log(posted.id);
    })().catch((e) => { console.error(e); process.exit(1); });
  `, { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir });
  assert.equal(patchProbe.exitCode, 0, patchProbe.stderr || patchProbe.stdout);
  const editedMsgId = patchProbe.stdout.trim();
  ignoredIds.push(editedMsgId);

  // 9b. Message carrying editedTimestamp directly
  ignoredIds.push("ign-edited-ts");
  injectDiscordMessage(workspaceA, {
    id: "ign-edited-ts",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    editedTimestamp: Date.now(),
    content: validEnvelopeContent("req-ign-editedts"),
  });

  // Fence: valid request from A to B.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence after ignored",
    idempotency_key: "trust-fence",
  });
  await waitFor(
    () => betaWin.events.some((event) => event.event === "agent_message" && event.request_id === fenceRes.result.request_id),
    () => `beta-win trust fence: ${JSON.stringify(betaWin.events)}`,
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  for (const id of ignoredIds) {
    assert.deepEqual(reactionsByWinOn(discord, id), [], `expected no reaction on ${id}`);
  }
  assert.deepEqual(
    betaWin.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [fenceRes.result.request_id],
  );
  const betaPosts = (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel");
  assert.equal(betaPosts.length, 1, JSON.stringify(betaPosts));
});

test("no session, root, observer, or Thread Supervisor on either machine receives Peer Channel messages or reactions, and owner messages there get no 💤", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macExtra: { root_channels: ["root-a-channel"] },
    winExtra: { root_channels: ["root-b-channel"] },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  writeRootKey(workspaceA, "root-a-key");
  writeRootKey(workspaceB, "root-b-key");
  writeSpecialKey(workspaceA, ".observer.key", "obs-a-key");
  writeSpecialKey(workspaceB, ".observer.key", "obs-b-key");
  writeSpecialKey(workspaceA, ".supervisor.key", "sup-a-key");
  writeSpecialKey(workspaceB, ".supervisor.key", "sup-b-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  seedThreads(workspaceA, {
    "thread-a-1": { type: 11, parentId: "alpha-channel", name: "t-a" },
    "thread-b-1": { type: 11, parentId: "beta-win-channel", name: "t-b" },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const rootA = await connectRoot(workspaceA, "root-a-key");
  const rootB = await connectRoot(workspaceB, "root-b-key");
  const obsA = await connectRole(workspaceA, "observer", "obs-a-key");
  const obsB = await connectRole(workspaceB, "observer", "obs-b-key");
  const supA = await connectRole(workspaceA, "supervisor", "sup-a-key");
  const supB = await connectRole(workspaceB, "supervisor", "sup-b-key");

  // Owner message and owner reaction in the Peer Channel.
  injectDiscordMessage(workspaceA, {
    id: "owner-in-peer",
    channelId: PEER_CHANNEL_ID,
    author: { id: OWNER_ID, username: "Owner", bot: false },
    content: "owner chatting in peer channel",
  });
  injectDiscordReaction(workspaceA, {
    id: "owner-react-in-peer",
    channelId: PEER_CHANNEL_ID,
    messageId: "owner-in-peer",
    emoji: "👍",
    user: { id: OWNER_ID, username: "Owner", bot: false },
  });

  // Real peer Agent Request from A to B (which posts in Peer Channel and triggers B's 📥 reaction).
  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "isolated peer request",
    idempotency_key: "iso-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.request_id === sendRes.result.request_id),
    () => `beta-win iso delivery: ${JSON.stringify(betaWin.events)}`,
  );

  // Fence all 8 clients on both machines.
  injectDiscordMessage(workspaceA, { id: "fence-alpha", channelId: "alpha-channel", author: { id: OWNER_ID, username: "Owner" }, content: "hi a" });
  injectDiscordMessage(workspaceA, { id: "fence-beta", channelId: "beta-win-channel", author: { id: OWNER_ID, username: "Owner" }, content: "hi b" });
  injectDiscordMessage(workspaceA, { id: "fence-root-a", channelId: "root-a-channel", author: { id: OWNER_ID, username: "Owner" }, content: "hi ra" });
  injectDiscordMessage(workspaceA, { id: "fence-root-b", channelId: "root-b-channel", author: { id: OWNER_ID, username: "Owner" }, content: "hi rb" });
  injectDiscordMessage(workspaceA, { id: "fence-thread-a", channelId: "thread-a-1", channelType: 11, parentId: "alpha-channel", author: { id: OWNER_ID, username: "Owner" }, content: "hi ta" });
  injectDiscordMessage(workspaceA, { id: "fence-thread-b", channelId: "thread-b-1", channelType: 11, parentId: "beta-win-channel", author: { id: OWNER_ID, username: "Owner" }, content: "hi tb" });

  await waitFor(() => (
    alpha.events.some((e) => e.message_id === "fence-alpha")
    && betaWin.events.some((e) => e.message_id === "fence-beta")
    && rootA.events.some((e) => e.message_id === "fence-root-a")
    && rootB.events.some((e) => e.message_id === "fence-root-b")
    && obsA.events.some((e) => e.message_id === "fence-alpha")
    && obsB.events.some((e) => e.message_id === "fence-beta")
    && supA.events.some((e) => e.message_id === "fence-thread-a")
    && supB.events.some((e) => e.message_id === "fence-thread-b")
  ), () => "all 8 clients fenced");

  for (const [name, client] of [
    ["alpha", alpha],
    ["betaWin", betaWin],
    ["rootA", rootA],
    ["rootB", rootB],
    ["obsA", obsA],
    ["obsB", obsB],
    ["supA", supA],
    ["supB", supB],
  ]) {
    const leaked = client.events.filter(
      (e) => e.channel_id === PEER_CHANNEL_ID || e.message_id === "owner-in-peer",
    );
    assert.deepEqual(leaked, [], `${name} leaked Peer Channel event: ${JSON.stringify(leaked)}`);
  }

  // Owner message in the Peer Channel got no 💤 from either Router.
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const reactionsOnOwnerPeerMsg = (discord.reactions ?? []).filter(
    (r) => r.channelId === PEER_CHANNEL_ID && r.messageId === "owner-in-peer",
  );
  assert.deepEqual(reactionsOnOwnerPeerMsg, []);
});

test("duplicate Peer Channel message and second message with the same request ID from the same peer lead to one record and one delivery", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const dupEnvelope = [
    "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-dup000000001",
    '{"v":1,"kind":"request","id":"req-dup000000001","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":22,"sha256":"f837a7ddc3338c47a6fba275fd2f400ea7fd0fde2c643978037cad10a69be4e9","sender_post":null}',
    "duplicate request text",
  ].join("\n");

  // 1. Original Peer Channel message
  injectDiscordMessage(workspaceA, {
    id: "peer-dup-msg-1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: dupEnvelope,
  });

  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.request_id === "req-dup000000001"),
    () => `first delivery: ${JSON.stringify(betaWin.events)}`,
  );

  // 2. Exact same message ID delivered a second time
  injectDiscordMessage(workspaceA, {
    id: "peer-dup-msg-1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: dupEnvelope,
  });

  // 3. Different message ID with the same request ID from the same peer
  injectDiscordMessage(workspaceA, {
    id: "peer-dup-msg-2",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: dupEnvelope,
  });

  // Fence with a distinct valid request.
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence after duplicates",
    idempotency_key: "dup-fence",
  });
  assert.equal(fenceRes.ok, true, JSON.stringify(fenceRes));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.request_id === fenceRes.result.request_id),
    () => `beta-win dup fence: ${JSON.stringify(betaWin.events)}`,
  );

  // Exactly one delivery and one record on B for req-dup000000001; the recognised duplicate part 1 also gets 📥.
  assert.deepEqual(
    betaWin.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    ["req-dup000000001", fenceRes.result.request_id],
  );
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const dupRecordsOnB = (discord.messages ?? []).filter(
    (m) => m.channelId === "beta-win-channel" && extractMessageText(m).includes("req-dup000000001"),
  );
  assert.equal(dupRecordsOnB.length, 1, JSON.stringify(dupRecordsOnB));
  assert.deepEqual(reactionsByWinOn(discord, "peer-dup-msg-1"), ["📥"]);
  assert.deepEqual(reactionsByWinOn(discord, "peer-dup-msg-2"), ["📥"]);
});

test("adding and removing an Accept in a running B hot-reloads on the next request with no restart", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macExtra: { agent_message_limits: { open_requests: 20 } },
    winAccepts: null,
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  const routerB = await startRouter(workspaceB, {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "50" },
  });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 1. Before Accept -> 🚫
  const res1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "before accept",
    idempotency_key: "hot-1",
  });
  assert.equal(res1.ok, true, JSON.stringify(res1));
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const part1 = (discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(res1.result.request_id),
    );
    return part1 && reactionsByWinOn(discord, part1.id).includes("🚫");
  }, () => "first request refused 🚫");

  // 2. Add Accept via scripts/ccdm on B (no Router B restart)
  const addRes = await runScript(workspaceB, "scripts/ccdm", {
    args: ["agent-messages", "accept", "mac:alpha", "beta-win"],
  });
  assert.equal(addRes.exitCode, 0, addRes.stderr || addRes.stdout);
  await waitFor(
    () => (routerB.stdout.match(/registry reloaded/g) ?? []).length >= 1,
    () => `routerB reload after accept: ${routerB.stdout}`,
  );

  // Next request is taken and delivered!
  const res2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "after accept",
    idempotency_key: "hot-2",
  });
  assert.equal(res2.ok, true, JSON.stringify(res2));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.request_id === res2.result.request_id),
    () => `delivery after accept: ${JSON.stringify(betaWin.events)}`,
  );

  // 3. Remove Accept via scripts/ccdm on B (no Router B restart)
  const revokeRes = await runScript(workspaceB, "scripts/ccdm", {
    args: ["agent-messages", "revoke", "mac:alpha", "beta-win"],
  });
  assert.equal(revokeRes.exitCode, 0, revokeRes.stderr || revokeRes.stdout);
  await waitFor(
    () => (routerB.stdout.match(/registry reloaded/g) ?? []).length >= 2,
    () => `routerB reload after revoke: ${routerB.stdout}`,
  );

  // Next request gets 🚫 again!
  const res3 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "after revoke",
    idempotency_key: "hot-3",
  });
  assert.equal(res3.ok, true, JSON.stringify(res3));
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const part1 = (discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(res3.result.request_id),
    );
    return part1 && reactionsByWinOn(discord, part1.id).includes("🚫");
  }, () => "third request refused 🚫 after revoke");

  assert.deepEqual(
    betaWin.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [res2.result.request_id],
  );
});

test("unanswered peer request on B gets ⚠️ on B's record at expiry with no notice on B, and status/log read B's ledger cleanly", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macExtra: { agent_message_limits: { open_requests: 20 } },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
      "no-accept": {
        channel_id: "no-accept-channel",
        type: "codex",
        transport: "router",
      },
    },
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win", "win:no-accept"],
      },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const fastEnv = { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: agentMinuteMs(250) };
  await startRouter(workspaceA, { env: fastEnv });
  await startRouter(workspaceB, { env: fastEnv });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Trigger one refusal on B first so we also exercise refusal logging + status.
  const refRes = await alpha.request("agent_request", {
    target: "win:no-accept",
    text: "will be refused",
    idempotency_key: "exp-ref-1",
  });
  assert.equal(refRes.ok, true, JSON.stringify(refRes));
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const part1 = (discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(refRes.result.request_id),
    );
    return part1 && reactionsByWinOn(discord, part1.id).includes("🚫");
  }, () => "refusal 🚫");

  // Send a short-lived request (timeout_minutes: 2 => 500ms) that goes unanswered.
  const sendRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "will expire on B",
    timeout_minutes: 2,
    idempotency_key: "exp-1",
  });
  assert.equal(sendRes.ok, true, JSON.stringify(sendRes));
  const { request_id: requestId } = sendRes.result;

  const delivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.request_id === requestId),
    () => `beta-win delivery before expiry: ${JSON.stringify(betaWin.events)}`,
  );

  // Wait for B's root-bot record to get ⚠️ at expiry.
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return (discord.reactions ?? []).some(
      (r) => r.channelId === "beta-win-channel"
        && r.messageId === delivered.post.message_id
        && r.authorization === `Bot ${WIN_TOKEN}`
        && decodeURIComponent(r.emoji) === "⚠️",
    );
  }, () => `⚠️ on B's record ${delivered.post.message_id}: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // Fence beta-win with a normal owner message to confirm no notice was ever delivered on B.
  injectDiscordMessage(workspaceB, {
    id: "fence-after-b-expiry",
    channelId: "beta-win-channel",
    author: { id: OWNER_ID, username: "Owner" },
    content: "fence after expiry",
  });
  await waitFor(
    () => betaWin.events.some((e) => e.event === "message" && e.message_id === "fence-after-b-expiry"),
    () => `beta-win fence: ${JSON.stringify(betaWin.events)}`,
  );

  assert.deepEqual(
    betaWin.events.filter((e) => e.event === "agent_message" && e.kind === "notice"),
    [],
  );

  // Check router status --json on B reports healthy ledger, 0 open requests, and recent refusal.
  const statusB = await runRouterCli(workspaceB, ["status", "--json"]);
  assert.equal(statusB.exitCode, 0, statusB.stderr || statusB.stdout);
  const statusJson = JSON.parse(statusB.stdout);
  assert.equal(statusJson.agent_messages.ledger.ok, true);
  assert.deepEqual(statusJson.agent_messages.open_requests, []);
  assert.ok(
    statusJson.agent_messages.recent_refusals.some(
      (r) => r.code === "not_accepted" && r.from.machine === "mac" && r.from.project === "alpha",
    ),
    JSON.stringify(statusJson.agent_messages.recent_refusals),
  );

  // Check scripts/ccdm agent-messages log on B reads B's ledger cleanly with no warnings.
  const logRes = await runScript(workspaceB, "scripts/ccdm", {
    args: ["agent-messages", "log", "--json"],
    env: { CCDM_ROUTER_STATE_DIR: workspaceB.routerStateDir },
  });
  assert.equal(logRes.exitCode, 0, logRes.stderr || logRes.stdout);
  assert.equal(logRes.stderr, "", `unexpected stderr from agent-messages log: ${logRes.stderr}`);
  const logEntries = JSON.parse(logRes.stdout);
  const expiredEntry = logEntries.find((e) => e.kind === "exchange" && e.request_id === requestId);
  assert.ok(expiredEntry, JSON.stringify(logEntries));
  assert.equal(expiredEntry.outcome, "expired");
  assert.equal(expiredEntry.from.machine, "mac");
  assert.equal(expiredEntry.from.project, "alpha");
  assert.equal(expiredEntry.to.project, "beta-win");
  const refusedEntry = logEntries.find((e) => e.kind === "refusal" && e.code === "not_accepted");
  assert.ok(refusedEntry, JSON.stringify(logEntries));
  assert.equal(refusedEntry.from.machine, "mac");
  assert.equal(refusedEntry.from.project, "alpha");

  // B still posted nothing in the Peer Channel.
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(
    (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID),
    [],
  );
});

test("a request refused under (peer label, request ID) is never delivered on a later re-post before or after B restarts, and gets the same refusal mark on the new part 1", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  let routerB = await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  // Leave beta-win offline initially so B refuses both requests with 💤 (target_offline).

  // Literal sha256("refused request body")
  const singleText = "refused request body";
  const singleSha = "adc42ca98ceed06846b3e64e892d2dad6cc7d57f9abb9ffab1b2e17b337801ce";
  const singleEnvelope = [
    "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-refusedonce1",
    `{"v":1,"kind":"request","id":"req-refusedonce1","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":20,"sha256":"${singleSha}","sender_post":null}`,
    singleText,
  ].join("\n");

  // Multi-part request whose 2 parts join to "refused request body" (10 + 10 = 20 chars).
  const mpPart1 = [
    "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-refusedmp001",
    `{"v":1,"kind":"request","id":"req-refusedmp001","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":2,"chars":20,"sha256":"${singleSha}","sender_post":null}`,
    "refused re",
  ].join("\n");
  const mpPart2 = [
    "-# ⇄ Agent Request · req-refusedmp001 · part 2/2",
    "quest body",
  ].join("\n");

  // 1. First arrival while beta-win is offline -> refused with 💤.
  injectDiscordMessage(workspaceA, {
    id: "refused-once-msg-1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: singleEnvelope,
  });
  injectDiscordMessage(workspaceA, {
    id: "refused-mp-msg-1a",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: mpPart1,
  });
  injectDiscordMessage(workspaceA, {
    id: "refused-mp-msg-1b",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: mpPart2,
  });

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByWinOn(discord, "refused-once-msg-1").includes("💤")
      && reactionsByWinOn(discord, "refused-mp-msg-1a").includes("💤");
  }, () => `initial 💤 marks: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // 2. beta-win comes ONLINE. Re-posting the same request IDs as brand-new message IDs must
  // still refuse with 💤 on the new part 1 and deliver nothing on B.
  const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  assert.equal(betaWin1.hello.type, "hello_ok");

  injectDiscordMessage(workspaceA, {
    id: "refused-once-msg-2",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: singleEnvelope,
  });
  injectDiscordMessage(workspaceA, {
    id: "refused-mp-msg-2a",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: mpPart1,
  });
  injectDiscordMessage(workspaceA, {
    id: "refused-mp-msg-2b",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: mpPart2,
  });

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByWinOn(discord, "refused-once-msg-2").length > 0
      && reactionsByWinOn(discord, "refused-mp-msg-2a").length > 0;
  }, () => `re-posted marks before restart: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);
  assert.deepEqual(reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, "refused-once-msg-2"), ["💤"]);
  assert.deepEqual(reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, "refused-mp-msg-2a"), ["💤"]);

  // Fence with a distinct valid request to prove neither re-post was delivered.
  const fence1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence before restart",
    idempotency_key: "n1-fence-1",
  });
  assert.equal(fence1.ok, true, JSON.stringify(fence1));
  const fence1Delivered = await waitFor(
    () => betaWin1.events.find((e) => e.event === "agent_message" && e.request_id === fence1.result.request_id),
    () => `beta-win fence 1: ${JSON.stringify(betaWin1.events)}`,
  );
  assert.equal((await betaWin1.request("agent_message_ack", { delivery_id: fence1Delivered.delivery_id })).ok, true);
  assert.deepEqual(
    betaWin1.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [fence1.result.request_id],
  );

  // 3. Restart Router B and reconnect beta-win. Re-posting the same request IDs as new
  // messages after B restarts must STILL refuse with 💤 and never deliver.
  await routerB.stop();
  await betaWin1.closed;
  routerB = await startRouter(workspaceB);

  const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  assert.equal(betaWin2.hello.type, "hello_ok");

  injectDiscordMessage(workspaceA, {
    id: "refused-once-msg-3",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: singleEnvelope,
  });
  injectDiscordMessage(workspaceA, {
    id: "refused-mp-msg-3a",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: mpPart1,
  });
  injectDiscordMessage(workspaceA, {
    id: "refused-mp-msg-3b",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: mpPart2,
  });

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByWinOn(discord, "refused-once-msg-3").length > 0
      && reactionsByWinOn(discord, "refused-mp-msg-3a").length > 0;
  }, () => `re-posted marks after restart: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);
  assert.deepEqual(reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, "refused-once-msg-3"), ["💤"]);
  assert.deepEqual(reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, "refused-mp-msg-3a"), ["💤"]);

  // Fence after restart.
  const fence2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence after restart",
    idempotency_key: "n1-fence-2",
  });
  assert.equal(fence2.ok, true, JSON.stringify(fence2));
  await waitFor(
    () => betaWin2.events.some((e) => e.event === "agent_message" && e.request_id === fence2.result.request_id),
    () => `beta-win fence 2: ${JSON.stringify(betaWin2.events)}`,
  );

  assert.deepEqual(
    betaWin2.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [fence2.result.request_id],
  );
  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const betaPosts = (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel");
  assert.equal(betaPosts.length, 2, JSON.stringify(betaPosts));
  assert.equal(betaPosts.some((m) => extractMessageText(m).includes("req-refusedonce1") || extractMessageText(m).includes("req-refusedmp001")), false);
  for (const id of [
    "refused-once-msg-1",
    "refused-once-msg-2",
    "refused-once-msg-3",
    "refused-mp-msg-1a",
    "refused-mp-msg-2a",
    "refused-mp-msg-3a",
  ]) {
    assert.deepEqual(reactionsByWinOn(discord, id), ["💤"], `unexpected marks on ${id}`);
  }
  const statusB = JSON.parse((await runRouterCli(workspaceB, ["status", "--json"])).stdout);
  assert.equal(statusB.agent_messages.ledger.ok, true);
});

test("integrity check (chars/sha256) runs before Accept, target, limits, and liveness so corrupted envelopes always get ⚠️ while valid over-long part 1 still gets 📏", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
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
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win", "no-accept"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  // Leave beta-win offline so liveness check would otherwise return 💤.

  const badSha = "0000000000000000000000000000000000000000000000000000000000000000";
  // Literal sha256("hello")
  const helloSha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  // 1. Corrupted sha256 + missing Accept -> ⚠️ (never 🚫)
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-noaccept",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **no-accept @ win** · req-n2noaccept01",
      `{"v":1,"kind":"request","id":"req-n2noaccept01","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"no-accept"},"depth":1,"timeout_minutes":30,"parts":1,"chars":5,"sha256":"${badSha}","sender_post":null}`,
      "hello",
    ].join("\n"),
  });

  // 2. Corrupted sha256 + unknown thread target -> ⚠️ (never ❓)
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-target",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-n2target0002",
      `{"v":1,"kind":"request","id":"req-n2target0002","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win","thread":"missing-thread"},"depth":1,"timeout_minutes":30,"parts":1,"chars":5,"sha256":"${badSha}","sender_post":null}`,
      "hello",
    ].join("\n"),
  });

  // 3. Corrupted chars (999 > max_characters 50, actual body 5 chars) -> ⚠️ (never 📏)
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-chars",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-n2chars00003",
      `{"v":1,"kind":"request","id":"req-n2chars00003","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":999,"sha256":"${helloSha}","sender_post":null}`,
      "hello",
    ].join("\n"),
  });

  // 4. Corrupted sha256 + over-depth (depth 5 > limit 1) -> ⚠️ (never 🪜)
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-depth",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-n2depth00004",
      `{"v":1,"kind":"request","id":"req-n2depth00004","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":5,"timeout_minutes":30,"parts":1,"chars":5,"sha256":"${badSha}","sender_post":null}`,
      "hello",
    ].join("\n"),
  });

  // 5. Corrupted sha256 + offline target -> ⚠️ (never 💤)
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-offline",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-n2offline005",
      `{"v":1,"kind":"request","id":"req-n2offline005","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":1,"chars":5,"sha256":"${badSha}","sender_post":null}`,
      "hello",
    ].join("\n"),
  });

  // 6. Multi-part envelope whose part 1 alone already exceeds declared chars (70 > 60 > max_characters 50):
  // must NOT get early 📏 on part 1; once part 2 arrives, fails integrity with ⚠️.
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-mp-p1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-n2corruptmp6",
      `{"v":1,"kind":"request","id":"req-n2corruptmp6","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":2,"chars":60,"sha256":"${badSha}","sender_post":null}`,
      "a".repeat(70),
    ].join("\n"),
  });
  injectDiscordMessage(workspaceA, {
    id: "n2-corrupt-mp-p2",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request · req-n2corruptmp6 · part 2/2",
      "tail",
    ].join("\n"),
  });

  // 7. Consistent multi-part over-long envelope (chars 80 > 50, part 1 is 40 chars <= 80, part 2 never sent) -> still gets 📏 from part 1 alone.
  injectDiscordMessage(workspaceA, {
    id: "n2-valid-overlong-p1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      "-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · req-n2overlongp7",
      `{"v":1,"kind":"request","id":"req-n2overlongp7","from_machine":"mac","to_machine":"win","from":{"project":"alpha","provider":"claude","conversation_id":"alpha-channel"},"target":{"project":"beta-win"},"depth":1,"timeout_minutes":30,"parts":2,"chars":80,"sha256":"${helloSha}","sender_post":null}`,
      "b".repeat(40),
    ].join("\n"),
  });

  const corruptIds = [
    "n2-corrupt-noaccept",
    "n2-corrupt-target",
    "n2-corrupt-chars",
    "n2-corrupt-depth",
    "n2-corrupt-offline",
    "n2-corrupt-mp-p1",
  ];
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return corruptIds.every((id) => reactionsByWinOn(discord, id).length > 0)
      && reactionsByWinOn(discord, "n2-valid-overlong-p1").length > 0;
  }, () => `N2 marks: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  const discordBeforeFence = readState(workspaceA.stateDir).fixtures.discord;
  for (const id of corruptIds) {
    assert.deepEqual(reactionsByWinOn(discordBeforeFence, id), ["⚠️"], `expected ⚠️ on ${id}`);
  }
  assert.deepEqual(reactionsByWinOn(discordBeforeFence, "n2-valid-overlong-p1"), ["📏"]);

  // Fence: connect beta-win and send a valid short request.
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const fenceRes = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "valid after N2",
    idempotency_key: "n2-fence",
  });
  assert.equal(fenceRes.ok, true, JSON.stringify(fenceRes));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.request_id === fenceRes.result.request_id),
    () => `beta-win N2 fence: ${JSON.stringify(betaWin.events)}`,
  );

  assert.deepEqual(
    betaWin.events.filter((e) => e.event === "agent_message").map((e) => e.request_id),
    [fenceRes.result.request_id],
  );
  const discordFinal = readState(workspaceA.stateDir).fixtures.discord;
  assert.equal(
    (discordFinal.messages ?? []).filter((m) => m.channelId === "beta-win-channel" || m.channelId === "no-accept-channel").length,
    1,
  );
  const statusB = JSON.parse((await runRouterCli(workspaceB, ["status", "--json"])).stdout);
  assert.equal(statusB.agent_messages.ledger.ok, true);
  assert.equal(
    statusB.agent_messages.recent_refusals.filter((r) => r.code === "request_failed").length,
    corruptIds.length,
    JSON.stringify(statusB.agent_messages.recent_refusals),
  );
});

test("a lost response after Discord creates Peer Channel part 1 retries with the same enforced nonce, creates one part 1, and A sees B's 📥", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
    // Discord creates Mac's part 1 and dispatches it to B, then returns 502 to A so A must retry.
    state.fixtures.discord.restAcceptedFailures = [
      { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
    ];
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Lost response on part 1 must deduplicate via enforced nonce",
    idempotency_key: "k2-lost-response-req",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const { request_id: requestId } = sent.result;

  const deliveredOnB = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win request delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredOnB.delivery_id })).ok, true);

  // Wait for A's retry to finish linking A's sender record to the Peer Channel part 1.
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const senderRec = (discord.messages ?? []).find(
      (m) => m.channelId === "alpha-channel" && m.webhookId && extractMessageText(m).includes(requestId),
    );
    const macPeerPosts = (discord.requestLog ?? []).filter(
      (r) => r.method === "POST" && r.path === peerPostPath && r.authorization === `Bot ${MAC_TOKEN}`,
    );
    return senderRec
      && extractMessageText(senderRec).includes(`https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/`)
      && macPeerPosts.length >= 2;
  }, () => `A retry and link edit: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.requestLog)}`);

  // A must have sent a stable <=25-char nonce with enforce_nonce: true on both POST attempts,
  // producing exactly ONE part 1 in the Peer Channel, and A must see B's 📥 (peer_state = received).
  const discordAfterReq = readState(workspaceA.stateDir).fixtures.discord;
  const macPeerPostLogs = (discordAfterReq.requestLog ?? []).filter(
    (r) => r.method === "POST" && r.path === peerPostPath && r.authorization === `Bot ${MAC_TOKEN}`,
  );
  assert.equal(macPeerPostLogs.length, 2, JSON.stringify(macPeerPostLogs));
  const [attempt1Body, attempt2Body] = macPeerPostLogs.map((entry) => JSON.parse(entry.body));
  assert.equal(attempt1Body.enforce_nonce, true, JSON.stringify(attempt1Body));
  assert.equal(attempt2Body.enforce_nonce, true, JSON.stringify(attempt2Body));
  assert.equal(typeof attempt1Body.nonce, "string");
  assert.ok(attempt1Body.nonce.length > 0 && attempt1Body.nonce.length <= 25, attempt1Body.nonce);
  assert.equal(attempt2Body.nonce, attempt1Body.nonce);

  const peerReqMsgs = (discordAfterReq.messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
  );
  assert.equal(peerReqMsgs.length, 1, `expected 1 Peer Channel part 1, got ${peerReqMsgs.length}`);
  assert.deepEqual(reactionsByWinOn(discordAfterReq, peerReqMsgs[0].id), ["📥"]);

  // A's status must reflect B's 📥 on that one part 1.
  await waitFor(async () => {
    const statusA = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
    const open = statusA.agent_messages.open_requests.find((r) => r.request_id === requestId);
    return open?.peer_state === "received";
  }, () => `A peer_state=received for ${requestId}`);

  // Reply leg also uses a stable enforced nonce on a lost response, creating one reply part 1.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restAcceptedFailures = [
      { path: peerPostPath, authorization: `Bot ${WIN_TOKEN}`, status: 502 },
    ];
  });
  const replyRes = await betaWin.request("agent_reply", {
    request_id: requestId,
    text: "Reply with lost response deduplicates too",
    idempotency_key: "k2-lost-response-rep",
  });
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));

  const replyOnA = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
    () => `alpha reply delivery: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyOnA.text, "Reply with lost response deduplicates too");

  const discordAfterRep = readState(workspaceA.stateDir).fixtures.discord;
  const winPeerPostLogs = (discordAfterRep.requestLog ?? []).filter(
    (r) => r.method === "POST" && r.path === peerPostPath && r.authorization === `Bot ${WIN_TOKEN}`,
  );
  assert.equal(winPeerPostLogs.length, 2, JSON.stringify(winPeerPostLogs));
  const [repAttempt1, repAttempt2] = winPeerPostLogs.map((entry) => JSON.parse(entry.body));
  assert.equal(repAttempt1.enforce_nonce, true);
  assert.equal(repAttempt2.enforce_nonce, true);
  assert.ok(repAttempt1.nonce.length > 0 && repAttempt1.nonce.length <= 25, repAttempt1.nonce);
  assert.equal(repAttempt2.nonce, repAttempt1.nonce);
  assert.notEqual(repAttempt1.nonce, attempt1Body.nonce);
  const peerRepMsgs = (discordAfterRep.messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
  );
  assert.equal(peerRepMsgs.length, 1, `expected 1 Peer Channel reply part 1, got ${peerRepMsgs.length}`);
  assert.deepEqual(discordAfterRep.malformedRequests ?? [], []);
});

test("a duplicate part 1 that gets past nonce deduplication receives B's outcome mark (📥, refusal, or ⚠️) so A learns the outcome from the copy it tracks", async () => {
  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;

  // Scenario 1: B takes copy 1 and fails it; A retries past the 3-min nonce window after restart
  // and tracks copy 2; B puts 📥 and ⚠️ on copy 2 (no second record or delivery) and A fails immediately.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.requestLog = [];
      state.fixtures.discord.restAcceptedFailures = [
        { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
      ];
      // Hold Mac's second POST attempt so we can fail the exchange on B and advance past the 3-min dedupe window.
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    let routerA = await startRouter(workspaceA);
    await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sent = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: "Taken then failed before duplicate part 1 arrives",
      idempotency_key: "k2-dup-failed-req",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const { request_id: requestId } = sent.result;

    // B receives copy 1 and delivers to beta-win.
    const deliveredOnB = await waitFor(
      () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `beta-win delivery for ${requestId}: ${JSON.stringify(betaWin.events)}`,
    );
    assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredOnB.delivery_id })).ok, true);

    // Wait for A's retry POST to hit the rate-limit hold.
    await waitFor(
      () => (readState(workspaceA.stateDir).fixtures.discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath),
      () => `rateLimitHit on ${peerPostPath}`,
    );

    // Stop A while attempt 2 is held, fail the exchange on B via a 403 reply-post failure,
    // advance Discord's clock by +4 minutes (past Discord's 3-min nonce dedupe window, well before 30-min expiry),
    // and restart A so A posts copy 2 with the same stable nonce and tracks copy 2.
    killRouter(routerA);
    await routerA.closed;
    await alpha1.closed;

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [];
      state.fixtures.discord.rateLimitHits = [];
      state.fixtures.discord.restFailures = [
        { method: "POST", path: peerPostPath, status: 403, body: { code: 50013, message: "Missing Permissions" } },
      ];
    });
    const failedReply = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: "Reply fails permanently on B",
      idempotency_key: "k2-dup-failed-rep",
    });
    assert.equal(failedReply.ok, false, JSON.stringify(failedReply));
    assert.equal(failedReply.error.code, "request_failed");

    const copy1 = (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    assert.ok(copy1, "expected copy 1 in Peer Channel");
    await waitFor(() => {
      const marks = reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, copy1.id);
      return marks.includes("📥") && marks.includes("⚠️");
    }, () => `copy 1 marks: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

    // Advance Discord clock by +4 minutes so Discord's 3-min nonce dedupe expires and A's restart creates copy 2.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockOffsetMs = 4 * 60000;
    });
    routerA = await startRouter(workspaceA);
    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    // Verify A created copy 2 with the exact same nonce as copy 1 (stable across restart),
    // B put 📥 and ⚠️ on copy 2 without creating a second record or delivery, and A failed immediately.
    const failedNotice = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha2 failed notice from copy 2: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(failedNotice.outcome, "failed");
    assert.equal(failedNotice.code, "request_failed");
    assert.match(failedNotice.text, /\bwin\b/);
    assert.match(failedNotice.text, /request_failed/);

    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const copies = (discord.messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    assert.equal(copies.length, 2, `expected 2 Peer Channel copies past dedupe, got ${copies.length}`);
    assert.equal(copies[0].requestBody?.nonce, copies[1].requestBody?.nonce);
    assert.equal(copies[1].requestBody?.enforce_nonce, true);
    const copy2Marks = reactionsByWinOn(discord, copies[1].id);
    assert.ok(copy2Marks.includes("📥"), `copy 2 missing 📥: ${JSON.stringify(copy2Marks)}`);
    assert.ok(copy2Marks.includes("⚠️"), `copy 2 missing ⚠️: ${JSON.stringify(copy2Marks)}`);

    // No second record and no second delivery on B.
    assert.equal(
      (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && extractMessageText(m).includes(requestId)).length,
      1,
    );
    assert.equal(
      betaWin.events.filter((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId).length,
      1,
    );
    await routerA.stop();
  }

  // Scenario 2: B refuses copy 1 (target_offline 💤); A retries past the 3-min nonce window after restart
  // and tracks copy 2; B puts 💤 on copy 2 and A learns target_offline from copy 2.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restAcceptedFailures = [
        { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
      ];
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    let routerA = await startRouter(workspaceA);
    await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    // Leave beta-win offline so B refuses copy 1 with 💤 (target_offline).

    const sent = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: "Refused request whose retry lands past nonce dedupe",
      idempotency_key: "k2-dup-refused-req",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const { request_id: requestId } = sent.result;

    // Wait for B to mark copy 1 with 💤 and for A's retry to hit the hold.
    const copy1 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const msg = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
      );
      const held = (discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath);
      return msg && held && reactionsByWinOn(discord, msg.id).includes("💤") ? msg : null;
    }, () => `copy 1 💤 + hold: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

    // Stop A, advance Discord clock +4 min past nonce dedupe, clear holds, and restart A.
    killRouter(routerA);
    await routerA.closed;
    await alpha1.closed;

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [];
      state.fixtures.discord.rateLimitHits = [];
      state.fixtures.discord.clockOffsetMs = 4 * 60000;
    });
    routerA = await startRouter(workspaceA);
    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    const refusedNotice = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha2 refused notice from copy 2: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(refusedNotice.outcome, "failed");
    assert.equal(refusedNotice.code, "target_offline");
    assert.match(refusedNotice.text, /\bwin\b/);
    assert.match(refusedNotice.text, /target_offline/);

    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const copies = (discord.messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    assert.equal(copies.length, 2, `expected 2 Peer Channel copies past dedupe, got ${copies.length}`);
    assert.notEqual(copies[1].id, copy1.id);
    assert.deepEqual(reactionsByWinOn(discord, copies[1].id), ["💤"]);
    assert.equal(
      (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel").length,
      0,
    );
    await routerA.stop();
  }

  // Scenario 3: B takes copy 1 (still open); A retries past dedupe and tracks copy 2;
  // B puts 📥 on copy 2, then B fails the exchange later -> B ALSO puts ⚠️ on copy 2 so A fails immediately.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restAcceptedFailures = [
        { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
      ];
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    let routerA = await startRouter(workspaceA);
    await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sent = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: "Taken open, duplicate past dedupe, then failed later",
      idempotency_key: "k2-dup-open-then-failed-req",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const { request_id: requestId } = sent.result;

    const deliveredOnB = await waitFor(
      () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
      () => `beta-win delivery: ${JSON.stringify(betaWin.events)}`,
    );
    assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredOnB.delivery_id })).ok, true);
    await waitFor(
      () => (readState(workspaceA.stateDir).fixtures.discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath),
      () => `rateLimitHit on ${peerPostPath}`,
    );

    // Restart A +4 min past dedupe while exchange on B is STILL OPEN.
    killRouter(routerA);
    await routerA.closed;
    await alpha1.closed;

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [];
      state.fixtures.discord.rateLimitHits = [];
      state.fixtures.discord.clockOffsetMs = 4 * 60000;
    });
    routerA = await startRouter(workspaceA);
    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    // Copy 2 lands past dedupe -> B marks copy 2 with 📥 -> A sees peer_state = received on copy 2.
    await waitFor(async () => {
      const statusA = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
      const open = statusA.agent_messages.open_requests.find((r) => r.request_id === requestId);
      return open?.peer_state === "received";
    }, () => `A peer_state=received on copy 2`);

    // Now fail the exchange on B -> B must place ⚠️ on copy 2 too so A fails immediately.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [
        { method: "POST", path: peerPostPath, status: 403, body: { code: 50013, message: "Missing Permissions" } },
      ];
    });
    const failedReply = await betaWin.request("agent_reply", {
      request_id: requestId,
      text: "Reply fails after copy 2 arrived",
      idempotency_key: "k2-dup-open-then-failed-rep",
    });
    assert.equal(failedReply.ok, false, JSON.stringify(failedReply));
    assert.equal(failedReply.error.code, "request_failed");

    const failedNotice = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha2 failed notice after later B failure: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(failedNotice.outcome, "failed");
    assert.equal(failedNotice.code, "request_failed");

    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const copies = (discord.messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    assert.equal(copies.length, 2);
    assert.ok(reactionsByWinOn(discord, copies[0].id).includes("⚠️"));
    assert.ok(reactionsByWinOn(discord, copies[1].id).includes("📥"));
    assert.ok(reactionsByWinOn(discord, copies[1].id).includes("⚠️"));
    assert.equal(
      betaWin.events.filter((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId).length,
      1,
    );
  }
});

test("a duplicate part 1 arriving after B already expired the request gets ⚠️ (not 📥) so A closes without waiting for a second full timeout", async () => {
  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restAcceptedFailures = [
      { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
    ];
    state.fixtures.discord.rateLimits = [
      { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 0.2 },
    ];
    state.fixtures.discord.rateLimitHits = [];
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 1-minute timeout (real 60s minuteMs): waiting for a second full timeout would take 60s+ and fail waitFor.
  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Duplicate part 1 created after B already expired copy 1",
    timeout_minutes: 1,
    idempotency_key: "f3-expired-dup-req",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const { request_id: requestId } = sent.result;

  // B takes copy 1 and delivers to beta-win; beta-win acks and leaves it unanswered.
  const deliveredOnB = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win delivery for ${requestId}: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredOnB.delivery_id })).ok, true);

  await waitFor(
    () => (readState(workspaceA.stateDir).fixtures.discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath),
    () => `rateLimitHit on ${peerPostPath}`,
  );

  // Move Discord's clock +4 minutes ahead of A's local clock: past B's 1-minute expiry AND Discord's 3-minute
  // nonce dedupe window, while A's local clock is still well within its 1-minute retry window.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 4 * 60000;
  });

  // Trigger a Discord REST call on B so B observes the new Discord clock and expires copy 1 immediately.
  assert.equal((await betaWin.request("fetch_messages", { channel_id: "beta-win-channel", limit: 1 })).ok, true);
  await waitFor(async () => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const bRecord = (discord.messages ?? []).find(
      (m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && extractMessageText(m).includes(requestId),
    );
    const hasWarnOnB = bRecord && reactionsByTokenOn(discord, "beta-win-channel", bRecord.id, WIN_TOKEN).includes("⚠️");
    if (!hasWarnOnB) return false;
    const statusB = JSON.parse((await runRouterCli(workspaceB, ["status", "--json"])).stdout);
    return statusB.agent_messages.open_requests.length === 0;
  }, () => `B expiry for ${requestId}: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // Release A's retry: A posts copy 2 stamped T + 4m (moving A's expiry to T + 5m, 60s ahead).
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.rateLimits = [];
    state.fixtures.discord.rateLimitHits = [];
  });

  // B must mark copy 2 with ⚠️ (not 📥) so A closes the request right away without waiting 60s.
  const notice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `alpha closed notice for expired duplicate ${requestId}: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(notice.outcome, "failed", JSON.stringify(notice));
  assert.equal(notice.code, "request_failed", JSON.stringify(notice));
  assert.match(notice.text, /\bwin\b/);
  assert.match(notice.text, /request_failed/);

  const statusA = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
  assert.deepEqual(statusA.agent_messages.open_requests, []);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const copies = (discord.messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
  );
  assert.equal(copies.length, 2, `expected 2 Peer Channel copies, got ${copies.length}`);
  assert.deepEqual(reactionsByWinOn(discord, copies[0].id), ["📥"]);
  assert.deepEqual(reactionsByWinOn(discord, copies[1].id), ["⚠️"]);

  const senderRecord = (discord.messages ?? []).find(
    (m) => m.channelId === "alpha-channel" && m.webhookId && extractMessageText(m).includes(requestId),
  );
  assert.ok(senderRecord);
  assert.ok(reactionsByTokenOn(discord, "alpha-channel", senderRecord.id, MAC_TOKEN).includes("⚠️"));

  // No second record or delivery on B.
  assert.equal(
    (discord.messages ?? []).filter((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && extractMessageText(m).includes(requestId)).length,
    1,
  );
  assert.equal(
    betaWin.events.filter((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId).length,
    1,
  );
});

test("multi-part request duplicate part 1 survives B restart before 📥 or refusal mark, finishes every missing mark once, and receives a later ⚠️ on both copies", async () => {
  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  const twoPartText = `${"m".repeat(1900)}--second-part-boundary--${"n".repeat(400)}`;

  // Scenario 1: Taken 2-part request with duplicate part 1 past nonce dedupe;
  // hold B's 📥 on copy 2, kill B after copy 1 gets 📥, restart B ->
  // copy 2 gets 📥 once, A sees received, later failure on B puts ⚠️ on both copies;
  // no second record or delivery.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restAcceptedFailures = [
        { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
      ];
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    let routerA = await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    const betaWin1 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    const sent = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: twoPartText,
      idempotency_key: "f2-multipart-taken-dup",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const { request_id: requestId } = sent.result;

    // Copy 1 (part 1 of 2) landed on Discord and reached B's assembly; A's retry is held.
    const copy1 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const msg = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId) && !m.content.includes("· part "),
      );
      const held = (discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath);
      return msg && held ? msg : null;
    }, () => `copy 1 and retry hold for ${requestId}`);

    // Stop A, advance past Discord's 3-minute nonce dedupe window, and restart A while holding part 2
    // long enough to learn copy 2's message ID and hold B's 📥 reaction on copy 2.
    killRouter(routerA);
    await routerA.closed;
    await alpha1.closed;

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockOffsetMs = 4 * 60000;
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 0.2 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    routerA = await startRouter(workspaceA);
    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    const copy2 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const part1s = (discord.messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId) && !m.content.includes("· part "),
      );
      const part2Held = (discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath);
      return part1s.length === 2 && part2Held ? part1s[1] : null;
    }, () => `copy 2 and part 2 hold for ${requestId}`);
    assert.notEqual(copy2.id, copy1.id);

    // Hold B's 📥 on copy 2, then release A's part 2 so B assembles [copy1, part2] with extraPart1=[copy2].
    const copy2TakenPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${copy2.id}/reactions/${encodeURIComponent("📥")}/@me`;
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [
        { method: "PUT", path: copy2TakenPath, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    // Wait for B to mark copy 1 with 📥 and hit the hold on copy 2's 📥.
    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const copy1Marked = reactionsByWinOn(discord, copy1.id).includes("📥");
      const copy2Held = (discord.rateLimitHits ?? []).some((h) => h.path === copy2TakenPath);
      return copy1Marked && copy2Held;
    }, () => `copy 1 📥 and copy 2 📥 hold: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.rateLimitHits)}`);

    // Stop B after copy 1 is marked 📥 and before copy 2 is marked 📥.
    killRouter(routerB);
    await routerB.closed;
    await betaWin1.closed;

    assert.deepEqual(reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, copy1.id), ["📥"]);
    assert.deepEqual(reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, copy2.id), []);

    // Release holds and restart B.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [];
      state.fixtures.discord.rateLimitHits = [];
    });
    routerB = await startRouter(workspaceB);
    const betaWin2 = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

    // Copy 2 must get 📥 exactly once, A must see peer_state="received", and beta-win must get the request once.
    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      return reactionsByWinOn(discord, copy2.id).includes("📥");
    }, () => `copy 2 📥 after B restart: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

    await waitFor(async () => {
      const statusA = JSON.parse((await runRouterCli(workspaceA, ["status", "--json"])).stdout);
      const open = statusA.agent_messages.open_requests.find((r) => r.request_id === requestId);
      return open?.peer_state === "received";
    }, () => `A peer_state=received on copy 2 after B restart`);

    const delivered = await waitFor(
      () => [...betaWin1.events, ...betaWin2.events].find(
        (e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId,
      ),
      () => `beta-win delivery for ${requestId}`,
    );
    assert.equal(delivered.text, twoPartText);
    assert.equal((await betaWin2.request("agent_message_ack", { delivery_id: delivered.delivery_id })).ok, true);

    // Check exact reaction counts (no duplicate 📥 on copy 1 or copy 2) and single record/delivery.
    const discordAfterRestart = readState(workspaceA.stateDir).fixtures.discord;
    assert.deepEqual(reactionsByWinOn(discordAfterRestart, copy1.id), ["📥"]);
    assert.deepEqual(reactionsByWinOn(discordAfterRestart, copy2.id), ["📥"]);
    assert.equal(
      (discordAfterRestart.messages ?? []).filter(
        (m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && extractMessageText(m).includes(requestId) && !extractMessageText(m).includes("· part "),
      ).length,
      1,
    );
    assert.equal(
      [...betaWin1.events, ...betaWin2.events].filter(
        (e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId,
      ).length,
      1,
    );

    // A later failure on B must place ⚠️ on BOTH copy 1 and copy 2 so A fails immediately.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restFailures = [
        { method: "POST", path: peerPostPath, status: 403, body: { code: 50013, message: "Missing Permissions" } },
      ];
    });
    const failedReply = await betaWin2.request("agent_reply", {
      request_id: requestId,
      text: "Reply fails permanently after B restart",
      idempotency_key: "f2-multipart-taken-dup-reply",
    });
    assert.equal(failedReply.ok, false, JSON.stringify(failedReply));
    assert.equal(failedReply.error.code, "request_failed");

    const failedNotice = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha2 failed notice after later B failure: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(failedNotice.outcome, "failed");
    assert.equal(failedNotice.code, "request_failed");

    const discordFinal = readState(workspaceA.stateDir).fixtures.discord;
    assert.deepEqual(reactionsByWinOn(discordFinal, copy1.id), ["📥", "⚠️"]);
    assert.deepEqual(reactionsByWinOn(discordFinal, copy2.id), ["📥", "⚠️"]);
    assert.equal(
      (discordFinal.messages ?? []).filter(
        (m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && extractMessageText(m).includes(requestId) && !extractMessageText(m).includes("· part "),
      ).length,
      1,
    );

    const statusB = JSON.parse((await runRouterCli(workspaceB, ["status", "--json"])).stdout);
    assert.equal(statusB.agent_messages.ledger.ok, true);
    const logResB = await runScript(workspaceB, "scripts/ccdm", {
      args: ["agent-messages", "log", "--json"],
      env: { CCDM_ROUTER_STATE_DIR: workspaceB.routerStateDir },
    });
    assert.equal(logResB.exitCode, 0, logResB.stderr || logResB.stdout);
    assert.equal(logResB.stderr, "", `unexpected stderr: ${logResB.stderr}`);
    const logEntriesB = JSON.parse(logResB.stdout);
    assert.ok(logEntriesB.some((e) => e.kind === "exchange" && e.request_id === requestId && e.outcome === "failed"));
    await routerA.stop();
    await routerB.stop();
  }

  // Scenario 2: Refused 2-part request (target_offline 💤) with duplicate part 1 past nonce dedupe;
  // hold B's 💤 on copy 2, kill B after copy 1 gets 💤, restart B ->
  // copy 2 gets 💤 exactly once and A receives target_offline.
  {
    const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
    writeProjectKey(workspaceA, "alpha", "alpha-key");
    writeProjectKey(workspaceB, "beta-win", "beta-win-key");
    await ensureWebhooks(workspaceA, ["alpha"]);
    await ensureWebhooks(workspaceB, ["beta-win"]);

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.restAcceptedFailures = [
        { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
      ];
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    let routerA = await startRouter(workspaceA);
    let routerB = await startRouter(workspaceB);

    const alpha1 = await connectAgentProject(workspaceA, "alpha", "alpha-key");
    // Leave beta-win offline so B refuses with 💤 target_offline.

    const sent = await alpha1.request("agent_request", {
      target: "win:beta-win",
      text: twoPartText,
      idempotency_key: "f2-multipart-refused-dup",
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const { request_id: requestId } = sent.result;

    const copy1 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const msg = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId) && !m.content.includes("· part "),
      );
      const held = (discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath);
      return msg && held ? msg : null;
    }, () => `refused copy 1 and retry hold for ${requestId}`);

    killRouter(routerA);
    await routerA.closed;
    await alpha1.closed;

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockOffsetMs = 4 * 60000;
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, skip: 1, count: null, retryAfter: 0.2 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    routerA = await startRouter(workspaceA);
    const alpha2 = await connectAgentProject(workspaceA, "alpha", "alpha-key");

    const copy2 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const part1s = (discord.messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId) && !m.content.includes("· part "),
      );
      const part2Held = (discord.rateLimitHits ?? []).some((h) => h.path === peerPostPath);
      return part1s.length === 2 && part2Held ? part1s[1] : null;
    }, () => `refused copy 2 and part 2 hold for ${requestId}`);

    const copy2RefusePath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages/${copy2.id}/reactions/${encodeURIComponent("💤")}/@me`;
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [
        { method: "PUT", path: copy2RefusePath, count: null, retryAfter: 10 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const copy1Marked = reactionsByWinOn(discord, copy1.id).includes("💤");
      const copy2Held = (discord.rateLimitHits ?? []).some((h) => h.path === copy2RefusePath);
      return copy1Marked && copy2Held;
    }, () => `refused copy 1 💤 and copy 2 💤 hold`);

    killRouter(routerB);
    await routerB.closed;

    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [];
      state.fixtures.discord.rateLimitHits = [];
    });

    routerB = await startRouter(workspaceB);
    const refusedNotice = await waitFor(
      () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `alpha2 target_offline notice after B restart: ${JSON.stringify(alpha2.events)}`,
    );
    assert.equal(refusedNotice.outcome, "failed");
    assert.equal(refusedNotice.code, "target_offline");

    const discordFinal = readState(workspaceA.stateDir).fixtures.discord;
    assert.deepEqual(reactionsByWinOn(discordFinal, copy1.id), ["💤"]);
    assert.deepEqual(reactionsByWinOn(discordFinal, copy2.id), ["💤"]);
    assert.equal((discordFinal.messages ?? []).filter((m) => m.channelId === "beta-win-channel").length, 0);
    const logResB = await runScript(workspaceB, "scripts/ccdm", {
      args: ["agent-messages", "log", "--json"],
      env: { CCDM_ROUTER_STATE_DIR: workspaceB.routerStateDir },
    });
    assert.equal(logResB.exitCode, 0, logResB.stderr || logResB.stdout);
    assert.equal(logResB.stderr, "", `unexpected stderr: ${logResB.stderr}`);
    const logEntriesB = JSON.parse(logResB.stdout);
    assert.ok(logEntriesB.some((e) => e.kind === "refusal" && e.request_id === requestId && e.code === "target_offline"));
    await routerA.stop();
    await routerB.stop();
  }
});

test("multi-part part 1 with empty body (part_end sentinel only) or full-text body does not match early as a duplicate; incomplete gets no mark and corrupted part 2 gets ⚠️", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Take three genuine requests on B so each crafted part 1 targets its own known request ID cleanly.
  const texts = ["hello world", "exact full body", "corrupted tail target"];
  const reqIds = [];
  for (let i = 0; i < texts.length; i += 1) {
    const sent = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: texts[i],
      idempotency_key: `f2-prefix-req-${i + 1}`,
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const reqId = sent.result.request_id;
    reqIds.push(reqId);
    const del = await waitFor(
      () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId),
      () => `beta-win delivery for ${reqId}`,
    );
    assert.equal((await betaWin.request("agent_message_ack", { delivery_id: del.delivery_id })).ok, true);
  }

  // Wait until B has marked 📥 on all three original part 1 messages.
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reqIds.every((id) => {
      const msg = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(id),
      );
      return msg && reactionsByWinOn(discord, msg.id).includes("📥");
    });
  }, () => `initial 📥 marks on ${reqIds.join(", ")}`);

  const fromObj = { project: "alpha", provider: "claude", conversation_id: "alpha-channel" };

  // (a) Crafted part 1 with known request ID, matching chars & sha256, parts: 2, part_end: "|", empty stripped body ("|"), no part 2.
  injectDiscordMessage(workspaceA, {
    id: "p-f2-empty-body-p1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      `-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · ${reqIds[0]}`,
      JSON.stringify({
        v: 1,
        kind: "request",
        id: reqIds[0],
        from_machine: "mac",
        to_machine: "win",
        from: fromObj,
        target: { project: "beta-win" },
        depth: 1,
        timeout_minutes: 30,
        parts: 2,
        part_end: "|",
        chars: texts[0].length,
        sha256: sha256(texts[0]),
        sender_post: null,
      }),
      "|",
    ].join("\n"),
  });

  // (b) Crafted part 1 with known request ID, matching chars & sha256, parts: 2, body equal to the full text, no part 2.
  injectDiscordMessage(workspaceA, {
    id: "p-f2-full-body-p1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      `-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · ${reqIds[1]}`,
      JSON.stringify({
        v: 1,
        kind: "request",
        id: reqIds[1],
        from_machine: "mac",
        to_machine: "win",
        from: fromObj,
        target: { project: "beta-win" },
        depth: 1,
        timeout_minutes: 30,
        parts: 2,
        chars: texts[1].length,
        sha256: sha256(texts[1]),
        sender_post: null,
      }),
      texts[1],
    ].join("\n"),
  });

  // (c) Crafted part 1 (empty stripped body, parts: 2) followed by a corrupted part 2 -> must fall through to assembly and get ⚠️ (not 📥).
  injectDiscordMessage(workspaceA, {
    id: "p-f2-corrupt-set-p1",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      `-# ⇄ Agent Request from **alpha-claude @ mac** to **beta-win @ win** · ${reqIds[2]}`,
      JSON.stringify({
        v: 1,
        kind: "request",
        id: reqIds[2],
        from_machine: "mac",
        to_machine: "win",
        from: fromObj,
        target: { project: "beta-win" },
        depth: 1,
        timeout_minutes: 30,
        parts: 2,
        part_end: "|",
        chars: texts[2].length,
        sha256: sha256(texts[2]),
        sender_post: null,
      }),
      "|",
    ].join("\n"),
  });
  injectDiscordMessage(workspaceA, {
    id: "p-f2-corrupt-set-p2",
    channelId: PEER_CHANNEL_ID,
    asBot: MAC_TOKEN,
    content: [
      `-# ⇄ Agent Request · ${reqIds[2]} · part 2/2`,
      "wrong tail|",
    ].join("\n"),
  });

  // Wait for B's ⚠️ on (c) and send a later fence request through the serialized Peer Channel queue.
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return reactionsByWinOn(discord, "p-f2-corrupt-set-p1").length > 0;
  }, () => `corrupt set mark: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  const fence = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "fence after F2 crafted part 1s",
    idempotency_key: "f2-prefix-fence",
  });
  assert.equal(fence.ok, true, JSON.stringify(fence));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === fence.result.request_id),
    () => `beta-win fence delivery: ${JSON.stringify(betaWin.events)}`,
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(reactionsByWinOn(discord, "p-f2-empty-body-p1"), [], "empty-body part 1 must get no mark without part 2");
  assert.deepEqual(reactionsByWinOn(discord, "p-f2-full-body-p1"), [], "full-text part 1 claiming parts: 2 must get no mark without part 2");
  assert.deepEqual(reactionsByWinOn(discord, "p-f2-corrupt-set-p1"), ["⚠️"], "corrupted multi-part set must get ⚠️, not 📥");
});

test("duplicate part 1 arriving past expires_at_ms while B's timely reply is in flight waits for the exchange lock, carries no ⚠️, and A delivers the reply", async () => {
  const peerPostPath = `/api/v10/channels/${PEER_CHANNEL_ID}/messages`;
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  // A's first Peer Channel POST (copy 1 at T) succeeds on Discord then returns 502 to A;
  // A's retry POST is held by an authorization-scoped 429 so WIN_TOKEN can still post.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.restAcceptedFailures = [
      { path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, status: 502 },
    ];
    state.fixtures.discord.rateLimits = [
      { method: "POST", path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, skip: 1, count: null, retryAfter: 0.1 },
    ];
    state.fixtures.discord.rateLimitHits = [];
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 4-minute timeout (expires_at_ms = T + 4m): long enough to advance past Discord's 3-minute
  // nonce dedupe window for copy 1 while keeping B's reply inside its own 3-minute nonce window.
  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Answer before expiry while duplicate arrives late",
    timeout_minutes: 4,
    idempotency_key: "f1-in-flight-reply-req",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const { request_id: requestId } = sent.result;

  // B receives copy 1 at T, marks 📥, and delivers to beta-win.
  const deliveredOnB = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win delivery for ${requestId}: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal((await betaWin.request("agent_message_ack", { delivery_id: deliveredOnB.delivery_id })).ok, true);

  // Confirm A's retry POST is held on the 429 rule while copy 1 is already marked 📥.
  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const copy1 = (discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
    );
    const macHeld = (discord.rateLimitHits ?? []).some(
      (h) => h.path === peerPostPath && h.authorization === `Bot ${MAC_TOKEN}`,
    );
    return copy1 && reactionsByWinOn(discord, copy1.id).includes("📥") && macHeld;
  }, () => `copy 1 📥 and MAC retry hold for ${requestId}`);

  // Advance Discord's clock to T + 3m (still <= T + 4m expiry). Hold A's gateway down so B's
  // reply does not reach A before copy 2 is posted. B's reply POST lands on Discord at T + 3m
  // (valid and in time), gets 502, and its retry is held inside finishOutboundPeerReply (with
  // exchange.state still "open" and withExchangeLock held).
  holdGatewayDown(workspaceA, MAC_BOT_ID);
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.clockOffsetMs = 3 * 60000;
    state.fixtures.discord.restAcceptedFailures = [
      { path: peerPostPath, authorization: `Bot ${WIN_TOKEN}`, status: 502 },
    ];
    state.fixtures.discord.rateLimits = [
      { method: "POST", path: peerPostPath, authorization: `Bot ${MAC_TOKEN}`, count: null, retryAfter: 0.1 },
      { method: "POST", path: peerPostPath, authorization: `Bot ${WIN_TOKEN}`, skip: 1, count: null, retryAfter: 0.1 },
    ];
    state.fixtures.discord.rateLimitHits = [];
  });

  const replyPromise = betaWin.request("agent_reply", {
    request_id: requestId,
    text: "Valid reply posted before expiry",
    idempotency_key: "f1-in-flight-reply-rep",
  }, 20000);
  replyPromise.catch(() => {});

  let copy2;
  try {
    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const replyPosted = (discord.messages ?? []).some(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID && m.content.includes(requestId),
      );
      const winHeld = (discord.rateLimitHits ?? []).some(
        (h) => h.path === peerPostPath && h.authorization === `Bot ${WIN_TOKEN}`,
      );
      return replyPosted && winHeld;
    }, () => `B reply posted in time and retry held for ${requestId}`);

    // Advance Discord's clock to T + 4m + 5s (past expires_at_ms = T + 4m, past A's 3m nonce
    // dedupe window from T, still within B's 3m nonce dedupe window from T + 3m) and release only
    // A's retry so copy 2 lands past expires_at_ms and reaches B while B's reply is still in flight.
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.clockOffsetMs = 4 * 60000 + 5000;
      state.fixtures.discord.rateLimits = [
        { method: "POST", path: peerPostPath, authorization: `Bot ${WIN_TOKEN}`, count: null, retryAfter: 0.1 },
      ];
      state.fixtures.discord.rateLimitHits = [];
    });

    copy2 = await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const copies = (discord.messages ?? []).filter(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
      );
      if (copies.length < 2) return null;
      const second = copies[1];
      const senderRec = (discord.messages ?? []).find(
        (m) => m.channelId === "alpha-channel" && m.webhookId && extractMessageText(m).includes(requestId),
      );
      const linked = extractMessageText(senderRec).includes(`/${PEER_CHANNEL_ID}/${second.id}`);
      const deliveredToB = (discord.gatewayBotMessages ?? []).some(
        (m) => m.id === second.id && (m.deliveredTo ?? []).includes(WIN_BOT_ID),
      );
      return linked && deliveredToB ? second : null;
    }, () => `copy 2 posted, linked on A, and delivered to B for ${requestId}`);

    // Fence B's gateway queue after copy 2 and confirm B's reply retry is still held in flight.
    await fenceOwnerMessage(workspaceB, betaWin, "beta-win-channel", "f1-fence-after-copy2");
    const hitsAfterFence = (readState(workspaceA.stateDir).fixtures.discord.rateLimitHits ?? []).filter(
      (h) => h.path === peerPostPath && h.authorization === `Bot ${WIN_TOKEN}`,
    ).length;
    await waitFor(() => {
      const hits = (readState(workspaceA.stateDir).fixtures.discord.rateLimitHits ?? []).filter(
        (h) => h.path === peerPostPath && h.authorization === `Bot ${WIN_TOKEN}`,
      ).length;
      return hits > hitsAfterFence;
    }, () => `WIN reply still held after copy 2 fence`);

    // While B's reply is still in flight, B must NOT have jumped ahead to mark copy 2 with ⚠️.
    assert.deepEqual(
      reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, copy2.id),
      [],
      "duplicate part 1 must wait for B's in-flight reply instead of marking ⚠️ while state is still open",
    );
  } finally {
    // Release B's held reply POST: B deduplicates via enforce_nonce to its T + 3m reply,
    // settles exchange.state = "replied", and then marks copy 2 with 📥 (no ⚠️).
    updateState(workspaceA.stateDir, (state) => {
      state.fixtures.discord.rateLimits = [];
      state.fixtures.discord.rateLimitHits = [];
    });
  }

  const replyRes = await replyPromise;
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));

  await waitFor(() => {
    const marks = reactionsByWinOn(readState(workspaceA.stateDir).fixtures.discord, copy2.id);
    return marks.includes("📥");
  }, () => `B 📥 mark on copy 2 after reply settles: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`);

  // Wake A's gateway so A catches up B's timely reply and marks on copy 2.
  await wakeGateway(workspaceA, MAC_BOT_ID, "shardResume");

  const replyOnA = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
    () => `alpha reply delivery for ${requestId}: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyOnA.text, "Valid reply posted before expiry");
  assert.equal((await alpha.request("agent_message_ack", { delivery_id: replyOnA.delivery_id })).ok, true);

  // Fence A's gateway after delivery and confirm A never failed the request and copy 2 carries no ⚠️.
  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "f1-fence-on-a");
  const noticesOnA = alpha.events.filter(
    (e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId,
  );
  assert.deepEqual(noticesOnA, [], `expected no failure/expiry notice on A, got ${JSON.stringify(noticesOnA)}`);

  const discordFinal = readState(workspaceA.stateDir).fixtures.discord;
  const copies = (discordFinal.messages ?? []).filter(
    (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(requestId),
  );
  assert.equal(copies.length, 2);
  assert.deepEqual(reactionsByWinOn(discordFinal, copies[0].id), ["📥"]);
  assert.deepEqual(reactionsByWinOn(discordFinal, copies[1].id), ["📥"]);

  const senderRec = (discordFinal.messages ?? []).find(
    (m) => m.channelId === "alpha-channel" && m.webhookId && extractMessageText(m).includes(requestId),
  );
  const receiverRec = (discordFinal.messages ?? []).find(
    (m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID && extractMessageText(m).includes(requestId),
  );
  assert.ok(senderRec);
  assert.ok(receiverRec);
  assert.deepEqual(reactionsByTokenOn(discordFinal, "alpha-channel", senderRec.id, MAC_TOKEN), ["✅"]);
  assert.deepEqual(reactionsByTokenOn(discordFinal, "beta-win-channel", receiverRec.id, WIN_TOKEN), ["✅"]);
});



