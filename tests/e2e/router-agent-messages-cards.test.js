import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

import { injectDiscordInteraction, injectDiscordMessage } from "./support/bridge.js";
import {
  OWNER_ID,
  connectRoot,
  connectSession,
  createRouterWorkspace,
  rawRouterSocket,
  routerRegistry,
  routerWithWebhooks,
  seedThreads,
  startRouter,
  waitFor,
  writeRootKey,
  writeThreadKey,
} from "./support/router.js";
import { readState, updateState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

const require = createRequire(import.meta.url);
const {
  ACCENT_FAILED,
  ACCENT_REPLY,
  ACCENT_REQUEST,
  COMPONENTS_V2_TEXT_LIMIT,
  EPHEMERAL_FLAG,
  IS_COMPONENTS_V2,
  buildRecordCard,
  buildToggleCustomId,
  collectComponentText,
  extractMessageText,
  looksLikeAgentMessageRecord,
  parseToggleCustomId,
  toggleKeyForRequestId,
} = require("../../scripts/router/agent-messages/record-format.js");
const { majorParameter, routeKey } = require("../../scripts/router/discord-rest.js");
const { classifyReaction } = require("../../scripts/router/inbound.js");
const { classify: classifyReminderMessage } = require("../../scripts/conversation-reminder-discovery.js");

test.afterEach(cleanup);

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

function connectAgentProject(workspace, project, key = `${project}-key`) {
  return rawClient(workspace, {
    role: "project",
    project,
    key,
    capabilities: ["agent_messages"],
  });
}

function cardContainer(message) {
  assert.equal(message.flags, IS_COMPONENTS_V2, `expected IS_COMPONENTS_V2 flag on ${message.id}`);
  assert.equal(message.content, "", `expected empty content on V2 card ${message.id}`);
  assert.ok(Array.isArray(message.components) && message.components.length === 1, `expected 1 container on ${message.id}`);
  const container = message.components[0];
  assert.equal(container.type, 17, `expected Container (17) on ${message.id}`);
  return container;
}

function cardButton(message) {
  const container = cardContainer(message);
  const section = container.components[0];
  assert.equal(section.type, 9, `expected Section (9) on ${message.id}`);
  assert.equal(section.accessory?.type, 2, `expected Button accessory (2) on ${message.id}`);
  return section.accessory;
}

function totalTextDisplayChars(message) {
  return collectComponentText(message.components).reduce((sum, part) => sum + [...part].length, 0);
}

test("Agent Request, Agent Reply, and undelivered cards post collapsed V2 accent cards and toggle in-place for owner and guest", async () => {
  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: {
        channel_id: "demo-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-demo"],
        agent_message_targets: ["beta", "offline"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "codex",
        transport: "router",
        guest_user_ids: ["guest-beta"],
      },
      offline: {
        channel_id: "offline-channel",
        type: "claude",
        transport: "router",
      },
    }),
    root_channels: ["root-channel"],
  });
  await routerWithWebhooks(workspace, ["demo", "beta", "offline"]);

  const demo = await connectAgentProject(workspace, "demo");
  const beta = await connectAgentProject(workspace, "beta");

  const reqBody = "Check staging health and confirm worker counts.";
  const sent = await demo.request("agent_request", {
    target: "beta",
    text: reqBody,
    idempotency_key: "card-req-1",
    context_pct: 32,
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const reqId = sent.result.request_id;

  await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === reqId),
    () => `beta request event: ${JSON.stringify(beta.events)}`,
  );

  // Wait for sender counterpart link PATCH.
  await waitFor(
    () => {
      const msg = (readState(workspace.stateDir).fixtures.discord.messages ?? [])
        .find((m) => m.channelId === "demo-channel" && m.webhookId);
      return msg && extractMessageText(msg).includes("[counterpart]");
    },
    () => `sender counterpart link: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord.messages)}`,
  );

  const replyBody = "Staging is green and all 3 workers are healthy.";
  const replied = await beta.request("agent_reply", {
    request_id: reqId,
    text: replyBody,
    idempotency_key: "card-reply-1",
    context_pct: 44,
  });
  assert.equal(replied.ok, true, JSON.stringify(replied));

  await waitFor(
    () => demo.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId),
    () => `demo reply event: ${JSON.stringify(demo.events)}`,
  );
  await waitFor(
    () => {
      const msg = (readState(workspace.stateDir).fixtures.discord.messages ?? [])
        .find((m) => m.channelId === "beta-channel" && m.webhookId);
      return msg && extractMessageText(msg).includes("[counterpart]");
    },
    () => "reply sender counterpart link",
  );

  // Also trigger an undelivered request (red accent card).
  const offlineRes = await demo.request("agent_request", {
    target: "offline",
    text: "Are you awake?",
    idempotency_key: "card-offline-1",
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.error.code, "target_offline");

  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && extractMessageText(m).includes("not delivered: target_offline")),
    () => `undelivered card: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord.messages)}`,
  );

  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.malformedRequests ?? [], [], `unexpected malformed requests: ${JSON.stringify(discord.malformedRequests)}`);
  assert.deepEqual(discord.webhookRejections ?? [], [], `unexpected webhook rejections: ${JSON.stringify(discord.webhookRejections)}`);

  const senderReq = discord.messages.find((m) => m.channelId === "demo-channel" && m.webhookId && extractMessageText(m).includes(reqId));
  const receiverReq = discord.messages.find((m) => m.channelId === "beta-channel" && !m.webhookId && extractMessageText(m).includes(reqId));
  const senderReply = discord.messages.find((m) => m.channelId === "beta-channel" && m.webhookId && extractMessageText(m).includes(reqId));
  const receiverReply = discord.messages.find((m) => m.channelId === "demo-channel" && !m.webhookId && extractMessageText(m).includes(reqId));
  const undelivered = discord.messages.find((m) => m.channelId === "demo-channel" && extractMessageText(m).includes("not delivered: target_offline"));

  // Verify collapsed defaults and accent colors.
  assert.equal(cardContainer(senderReq).accent_color, ACCENT_REQUEST);
  assert.equal(cardContainer(receiverReq).accent_color, ACCENT_REQUEST);
  assert.equal(cardContainer(senderReply).accent_color, ACCENT_REPLY);
  assert.equal(cardContainer(receiverReply).accent_color, ACCENT_REPLY);
  assert.equal(cardContainer(undelivered).accent_color, ACCENT_FAILED);

  for (const [label, msg, body] of [
    ["senderReq", senderReq, reqBody],
    ["receiverReq", receiverReq, reqBody],
    ["senderReply", senderReply, replyBody],
    ["receiverReply", receiverReply, replyBody],
    ["undelivered", undelivered, "Are you awake?"],
  ]) {
    const text = extractMessageText(msg);
    assert.ok(text.includes(`${body.length} chars`), `${label} missing char count: ${text}`);
    assert.ok(!text.includes(body), `${label} should start collapsed without body: ${text}`);
    assert.equal(cardButton(msg).label, "▸ Show", `${label} button label`);
  }

  // Owner expands senderReq in-place.
  const showInteraction = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: senderReq.id,
    customId: cardButton(senderReq).custom_id,
    user: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === showInteraction.id),
    () => "owner show callback",
  );
  const expandedSenderReq = readState(workspace.stateDir).fixtures.discord.messages.find((m) => m.id === senderReq.id);
  assert.equal(cardButton(expandedSenderReq).label, "▾ Hide");
  assert.ok(extractMessageText(expandedSenderReq).includes(reqBody), `expected body after expand: ${extractMessageText(expandedSenderReq)}`);
  assert.ok(extractMessageText(expandedSenderReq).includes("[counterpart]"), "counterpart link must remain after expand");
  assert.ok(!extractMessageText(expandedSenderReq).includes(`${reqBody.length} chars`), "char count omitted when expanded");

  // Registered project guest collapses senderReq back in-place.
  const hideInteraction = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: senderReq.id,
    customId: cardButton(expandedSenderReq).custom_id,
    user: { id: "guest-demo", username: "Demo Guest" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === hideInteraction.id),
    () => "guest hide callback",
  );
  const collapsedAgain = readState(workspace.stateDir).fixtures.discord.messages.find((m) => m.id === senderReq.id);
  assert.equal(cardButton(collapsedAgain).label, "▸ Show");
  assert.ok(!extractMessageText(collapsedAgain).includes(reqBody), "body hidden after collapse");
  assert.ok(extractMessageText(collapsedAgain).includes(`${reqBody.length} chars`), "char count restored on collapse");
});

test("authorization, forged cross-channel custom_ids, unknown buttons, and Router restart persistence (including undelivered cards)", async () => {
  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: {
        channel_id: "demo-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-demo"],
        agent_message_targets: ["beta", "offline"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "codex",
        transport: "router",
        guest_user_ids: ["guest-beta"],
      },
      offline: {
        channel_id: "offline-channel",
        type: "claude",
        transport: "router",
      },
    }),
  });
  const router1 = await routerWithWebhooks(workspace, ["demo", "beta", "offline"]);
  const demo = await connectAgentProject(workspace, "demo");
  const beta = await connectAgentProject(workspace, "beta");

  const secretBody = "Confidential staging check payload.";
  const sent = await demo.request("agent_request", {
    target: "beta",
    text: secretBody,
    idempotency_key: "sec-req-1",
  });
  assert.equal(sent.ok, true);
  const reqId = sent.result.request_id;
  await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === reqId),
    () => "beta request delivered",
  );

  // Trigger an undelivered request too.
  await demo.request("agent_request", {
    target: "offline",
    text: "Offline body survives restart",
    idempotency_key: "sec-offline-1",
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && extractMessageText(m).includes("not delivered: target_offline")),
    () => "undelivered posted",
  );

  const messages = readState(workspace.stateDir).fixtures.discord.messages;
  const senderReq = messages.find((m) => m.channelId === "demo-channel" && m.webhookId && extractMessageText(m).includes(reqId));
  const receiverReq = messages.find((m) => m.channelId === "beta-channel" && !m.webhookId && extractMessageText(m).includes(reqId));
  const undelivered = messages.find((m) => m.channelId === "demo-channel" && extractMessageText(m).includes("not delivered: target_offline"));

  // 1. Stranger clicking Show on demo-channel gets ephemeral refusal, card untouched.
  const strangerClick = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: senderReq.id,
    customId: cardButton(senderReq).custom_id,
    user: { id: "stranger-id", username: "Stranger" },
  });
  const strangerCb = await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === strangerClick.id),
    () => "stranger refusal callback",
  );
  assert.equal(strangerCb.type, 4);
  assert.equal(strangerCb.data.flags, EPHEMERAL_FLAG);
  assert.match(strangerCb.data.content, /not authorized/i);
  assert.ok(!extractMessageText(readState(workspace.stateDir).fixtures.discord.messages.find((m) => m.id === senderReq.id)).includes(secretBody));

  // 2. Guest of beta clicking Show on demo-channel is refused (cross-project isolation).
  const wrongGuestClick = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: senderReq.id,
    customId: cardButton(senderReq).custom_id,
    user: { id: "guest-beta", username: "Beta Guest" },
  });
  const wrongGuestCb = await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === wrongGuestClick.id),
    () => "wrong guest refusal callback",
  );
  assert.equal(wrongGuestCb.type, 4);
  assert.equal(wrongGuestCb.data.flags, EPHEMERAL_FLAG);

  // 3. Forged custom_id referencing senderReq from beta-channel (wrong channel/message binding) is refused.
  const forgedClick = injectDiscordInteraction(workspace, {
    channelId: "beta-channel",
    messageId: receiverReq.id,
    customId: cardButton(senderReq).custom_id, // sender custom_id replayed on receiver message
    user: { id: "guest-beta", username: "Beta Guest" },
  });
  const forgedCb = await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === forgedClick.id),
    () => "forged binding refusal callback",
  );
  assert.equal(forgedCb.type, 4);
  assert.equal(forgedCb.data.flags, EPHEMERAL_FLAG);
  assert.match(forgedCb.data.content, /no longer in the Router ledger/i);

  // 4. Non-CCDM button is ignored (no callback).
  const unrelatedClick = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: senderReq.id,
    customId: "other-bot:action:1",
    user: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.deliveredInteractions ?? [])
      .some((entry) => entry.id === unrelatedClick.id),
    () => "unrelated interaction delivered",
  );

  // 5. Restart Router and verify BOTH delivered and undelivered cards still expand cleanly!
  await router1.stop();
  await startRouter(workspace);

  const afterRestartShow = injectDiscordInteraction(workspace, {
    channelId: "beta-channel",
    messageId: receiverReq.id,
    customId: cardButton(receiverReq).custom_id,
    user: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === afterRestartShow.id),
    () => "receiver card expand after restart",
  );
  const expandedReceiver = readState(workspace.stateDir).fixtures.discord.messages.find((m) => m.id === receiverReq.id);
  assert.ok(extractMessageText(expandedReceiver).includes(secretBody));
  assert.ok(extractMessageText(expandedReceiver).includes("[counterpart]"));

  const undeliveredShow = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: undelivered.id,
    customId: cardButton(undelivered).custom_id,
    user: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === undeliveredShow.id),
    () => "undelivered card expand after restart",
  );
  const expandedUndelivered = readState(workspace.stateDir).fixtures.discord.messages.find((m) => m.id === undelivered.id);
  assert.equal(cardContainer(expandedUndelivered).accent_color, ACCENT_FAILED);
  assert.ok(extractMessageText(expandedUndelivered).includes("Offline body survives restart"));
  assert.ok(extractMessageText(expandedUndelivered).includes("not delivered: target_offline"));

  // Confirm the unrelated interaction never got a callback.
  const unrelatedCb = (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
    .find((cb) => cb.interactionId === unrelatedClick.id);
  assert.equal(unrelatedCb, undefined);
});

test("4000-character Agent Request stays one collapsed card and expands within V2 4000-char limit with lossless ephemeral overflow follow-up", async () => {
  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: { channel_id: "demo-channel", type: "claude", transport: "router", agent_message_targets: ["beta"] },
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    }),
  });
  await routerWithWebhooks(workspace, ["demo", "beta"]);
  const demo = await connectAgentProject(workspace, "demo");
  const beta = await connectAgentProject(workspace, "beta");

  const longText = `${"R".repeat(1300)}\n${"S".repeat(1300)}\n${"T".repeat(1398)}`;
  assert.equal(longText.length, 4000);

  const sent = await demo.request("agent_request", {
    target: "beta",
    text: longText,
    idempotency_key: "overflow-req-4000",
  });
  assert.equal(sent.ok, true);
  const reqId = sent.result.request_id;

  await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === reqId),
    () => "beta 4000-char request",
  );

  // Exactly 1 message on each side (no multi-chunk spam).
  const afterSend = readState(workspace.stateDir).fixtures.discord;
  const senderMsgs = afterSend.messages.filter((m) => m.channelId === "demo-channel" && m.webhookId);
  const receiverMsgs = afterSend.messages.filter((m) => m.channelId === "beta-channel" && !m.webhookId);
  assert.equal(senderMsgs.length, 1);
  assert.equal(receiverMsgs.length, 1);
  assert.ok(extractMessageText(senderMsgs[0]).includes("4000 chars"));

  // Expanding sends in-place V2 card <= 4000 TextDisplay chars + ephemeral follow-up with the exact remainder.
  const expand = injectDiscordInteraction(workspace, {
    channelId: "beta-channel",
    messageId: receiverMsgs[0].id,
    customId: cardButton(receiverMsgs[0]).custom_id,
    user: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionFollowups ?? [])
      .some((f) => f.interactionId === expand.id),
    () => `overflow follow-up: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord)}`,
  );

  const afterExpand = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(afterExpand.malformedRequests ?? [], []);
  const expandedMsg = afterExpand.messages.find((m) => m.id === receiverMsgs[0].id);
  assert.ok(totalTextDisplayChars(expandedMsg) <= COMPONENTS_V2_TEXT_LIMIT,
    `expected <= ${COMPONENTS_V2_TEXT_LIMIT} chars, got ${totalTextDisplayChars(expandedMsg)}`);

  const container = cardContainer(expandedMsg);
  const inlineBodyNode = container.components[2];
  const noteNode = container.components[3];
  assert.equal(inlineBodyNode.type, 10);
  assert.match(noteNode.content, /Continued below — 4000 chars total/);

  const followups = afterExpand.interactionFollowups.filter((f) => f.interactionId === expand.id);
  assert.ok(followups.length >= 1);
  for (const f of followups) {
    assert.equal(f.flags, EPHEMERAL_FLAG);
    assert.ok(f.content.length <= 2000);
  }
  const remainder = followups.map((f) => f.content.slice(f.content.indexOf("\n") + 1)).join("");
  assert.equal(`${inlineBodyNode.content}${remainder}`, longText, "inline body + ephemeral overflow must be lossless");
});

test("readers (fetch_messages, export_message_range), edit/react guards, thread guests, and reminder discovery handle Components V2 cards", async () => {
  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: {
        channel_id: "demo-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-demo"],
        agent_message_targets: ["beta"],
      },
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    }),
    root_channels: ["root-channel"],
  });
  writeRootKey(workspace, "root-key");
  await routerWithWebhooks(workspace, ["demo", "beta"]);
  seedThreads(workspace, {
    "demo-thread": { type: 11, parentId: "demo-channel", name: "Card Thread", ownerId: OWNER_ID },
  });
  writeThreadKey(workspace, "demo-thread", "thread-key");

  const threadClient = await rawClient(workspace, {
    role: "thread",
    project: "demo",
    thread_id: "demo-thread",
    provider: "claude",
    key: "thread-key",
    capabilities: ["agent_messages"],
  });
  const beta = await connectAgentProject(workspace, "beta");
  const root = await connectRoot(workspace, "root-key");

  const sent = await threadClient.request("agent_request", {
    target: "beta",
    text: "Thread card check",
    idempotency_key: "thread-card-1",
  });
  assert.equal(sent.ok, true);
  const reqId = sent.result.request_id;
  await waitFor(
    () => beta.events.find((e) => e.event === "agent_message" && e.request_id === reqId),
    () => "beta received thread request",
  );

  const discord = readState(workspace.stateDir).fixtures.discord;
  const threadCard = discord.messages.find((m) => m.channelId === "demo-thread" && m.webhookId);
  const betaCard = discord.messages.find((m) => m.channelId === "beta-channel" && !m.webhookId);
  assert.ok(threadCard && betaCard);

  // 1. Thread guest can expand the thread card.
  const guestToggle = injectDiscordInteraction(workspace, {
    channelId: "demo-thread",
    channelType: 11,
    parentId: "demo-channel",
    messageId: threadCard.id,
    customId: cardButton(threadCard).custom_id,
    user: { id: "guest-demo", username: "Demo Guest" },
  });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((cb) => cb.interactionId === guestToggle.id),
    () => "thread guest toggle callback",
  );
  const expandedThreadCard = readState(workspace.stateDir).fixtures.discord.messages.find((m) => m.id === threadCard.id);
  assert.ok(extractMessageText(expandedThreadCard).includes("Thread card check"));

  // 2. edit_message and outcome mark react are refused on V2 cards, while 👍 is allowed.
  const editRes = await threadClient.request("edit_message", {
    channel_id: "demo-thread",
    message_id: threadCard.id,
    text: "tampered",
  });
  assert.equal(editRes.ok, false);
  assert.equal(editRes.error.code, "invalid_args");
  assert.equal(editRes.error.message, "Agent Message records cannot be edited");

  await assert.rejects(
    root.client.request("edit_message", {
      channel_id: "beta-channel",
      message_id: betaCard.id,
      text: "tampered bot card",
    }),
    { code: "invalid_args", message: /Agent Message records cannot be edited/ },
  );

  const reactGuard = await threadClient.request("react", {
    channel_id: "demo-thread",
    message_id: threadCard.id,
    emoji: "✅",
  });
  assert.equal(reactGuard.ok, false);
  assert.equal(reactGuard.error.code, "invalid_args");

  const thumbsUp = await threadClient.request("react", {
    channel_id: "demo-thread",
    message_id: threadCard.id,
    emoji: "👍",
  });
  assert.equal(thumbsUp.ok, true);

  // 3. fetch_messages extracts V2 card text cleanly.
  const fetched = await beta.request("fetch_messages", { channel_id: "beta-channel", limit: 10 });
  assert.equal(fetched.ok, true, JSON.stringify(fetched));
  assert.ok(fetched.result.text.includes(`**Agent Request ← demo-claude › Card Thread** · ${reqId}`), fetched.result.text);

  // 4. Conversation Reminder discovery classifies V2 cards as "other" (both webhook and bot).
  const registry = JSON.parse(fs.readFileSync(path.join(workspace.repoDir, "registry.json"), "utf8"));
  const foundDemo = { owner_id: OWNER_ID, webhook_id: registry.projects.demo.webhook_id, bot_app_id: "fixture-bot-user-id" };
  const classifiedWebhook = classifyReminderMessage(
    {
      id: expandedThreadCard.id,
      type: 0,
      content: "",
      flags: expandedThreadCard.flags,
      components: expandedThreadCard.components,
      webhook_id: expandedThreadCard.webhookId,
      author: { id: expandedThreadCard.webhookId, bot: true },
      timestamp: "2026-10-01T00:00:00.000Z",
    },
    foundDemo,
    "fixture-bot-user-id",
    () => false,
    true,
  );
  assert.equal(classifiedWebhook.kind, "other");

  const classifiedBot = classifyReminderMessage(
    {
      id: betaCard.id,
      type: 0,
      content: "",
      flags: betaCard.flags,
      components: betaCard.components,
      author: { id: "fixture-bot-user-id", bot: true },
      timestamp: "2026-10-01T00:00:00.000Z",
    },
    { owner_id: OWNER_ID, webhook_id: registry.projects.beta.webhook_id, bot_app_id: "fixture-bot-user-id" },
    "fixture-bot-user-id",
    () => false,
    false,
  );
  assert.equal(classifiedBot.kind, "other");

  // 5. Thread Supervisor inbound classification classifies a V2 card as "agent_message".
  fs.mkdirSync(path.join(workspace.routerStateDir, "keys"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workspace.routerStateDir, "keys/.supervisor.key"), "sup-key\n", { mode: 0o600 });
  const supervisor = await rawClient(workspace, { role: "supervisor", key: "sup-key" });
  assert.equal(supervisor.hello.type, "hello_ok");

  injectDiscordMessage(workspace, {
    id: "v2-card-inbound-1",
    channelId: "demo-thread",
    content: "",
    flags: expandedThreadCard.flags,
    components: expandedThreadCard.components,
    webhookId: expandedThreadCard.webhookId,
    author: { id: expandedThreadCard.webhookId, username: "demo-claude", bot: true },
  });
  const supEvent = await waitFor(
    () => supervisor.events.find((e) => e.event === "thread_message" && e.message_id === "v2-card-inbound-1"),
    () => `supervisor events: ${JSON.stringify(supervisor.events)}`,
  );
  assert.equal(supEvent.author_class, "agent_message");
});

test("review hardening: token-safe routeKey, surrogate-safe emoji overflow, bounded peer custom_id, look-alike emphasis, classifyReaction, and contended type-6 deferred click", async () => {
  // 1. Interaction and webhook tokens are stripped from rate-limit routeKey & majorParameter.
  assert.equal(
    routeKey("POST", "/interactions/12345/secret-interaction-token/callback"),
    "POST /interactions/:id/:token/callback",
  );
  assert.equal(majorParameter("/interactions/12345/secret-interaction-token/callback"), "");
  assert.equal(
    routeKey("POST", "/webhooks/app-123/secret-interaction-token"),
    "POST /webhooks/app-123/:token",
  );
  assert.equal(
    routeKey("PATCH", "/webhooks/app-123/secret-interaction-token/messages/@original"),
    "PATCH /webhooks/app-123/:token/messages/:id",
  );
  assert.equal(majorParameter("/webhooks/app-123/secret-interaction-token"), "app-123");

  // 2. Surrogate-pair-safe emoji overflow never bisects a UTF-16 pair and stays under COMPONENTS_V2_TEXT_LIMIT.
  const emojiBody = "😀".repeat(2050);
  const expanded = buildRecordCard({
    kind: "request",
    side: "sender",
    direction: "to",
    label: "beta-codex",
    requestId: "req-112233445566",
    text: emojiBody,
    expanded: true,
    counterpartUrl: "https://discord.com/channels/guild-id/beta-channel/fake-99",
  });
  const totalV2Chars = collectComponentText(expanded.components).reduce((sum, s) => sum + s.length, 0);
  assert.ok(totalV2Chars <= COMPONENTS_V2_TEXT_LIMIT, `expected <= ${COMPONENTS_V2_TEXT_LIMIT}, got ${totalV2Chars}`);
  assert.ok(expanded.overflowChunks.length >= 1);
  const inlineBody = expanded.components[0].components[2].content;
  const remainder = expanded.overflowChunks
    .map((chunk) => chunk.slice(chunk.indexOf("\n") + 1))
    .join("");
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(inlineBody), false);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(remainder), false);
  assert.equal(inlineBody + remainder, emojiBody);

  // 3. Long / non-alphanumeric peer request IDs get bounded, parseable custom_ids <= 100 chars.
  const weirdPeerId = `peer/${"x".repeat(120)}?weird=1`;
  const weirdCustomId = buildToggleCustomId({
    kind: "request",
    side: "receiver",
    requestId: weirdPeerId,
    action: "show",
  });
  assert.ok(weirdCustomId.length <= 100, `custom_id too long: ${weirdCustomId.length}`);
  const parsedWeird = parseToggleCustomId(weirdCustomId);
  assert.ok(parsedWeird);
  assert.equal(parsedWeird.requestId, toggleKeyForRequestId(weirdPeerId));

  // 4. Multi-emphasis look-alike guard blocks `-# ⇄ __**Agent ...**__`.
  assert.equal(looksLikeAgentMessageRecord("-# ⇄ __**Agent Request**__ · fake"), true);

  // 5. classifyReaction extracts V2 card text into message_content.
  const card = buildRecordCard({
    kind: "request",
    side: "sender",
    direction: "to",
    label: "beta-codex",
    requestId: "req-aabbccddeeff",
    text: "body",
    expanded: false,
  });
  const table = {
    ownerId: OWNER_ID,
    rootAllowedUserIds: new Set(),
    rootChannels: new Set(),
    projects: new Map([["demo", { project: "demo", channel_id: "demo-channel", guests: [] }]]),
    channels: new Map([["demo-channel", { project: "demo", channel_id: "demo-channel", guests: [] }]]),
  };
  const classifiedReaction = await classifyReaction(
    table,
    {
      emoji: { name: "👍" },
      message: {
        id: "msg-1",
        channelId: "demo-channel",
        content: "",
        flags: card.flags,
        components: card.components,
        webhookId: "wh-1",
        author: { id: "wh-1", bot: true },
      },
    },
    { id: OWNER_ID, username: "owner", bot: false },
    "fixture-bot-user-id",
    null,
  );
  assert.ok(classifiedReaction?.event?.message_content?.includes("req-aabbccddeeff"));

  // 6. Contended Show click during a rate-limited link PATCH uses deferred type 6 + PATCH @original cleanly.
  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: { channel_id: "demo-channel", type: "claude", transport: "router", agent_message_targets: ["beta"] },
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    }),
  });
  await routerWithWebhooks(workspace, ["demo", "beta"]);
  const demo = await connectAgentProject(workspace, "demo");
  const beta = await connectAgentProject(workspace, "beta");

  const wh = (readState(workspace.stateDir).fixtures.discord.webhooks ?? []).find((w) => w.channel_id === "demo-channel");
  assert.ok(wh);
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.rateLimits = [
      { method: "PATCH", path: `/api/v10/webhooks/${wh.id}/${wh.token}/messages/fake-message-1`, count: 1, retryAfter: 0.4 },
    ];
    state.fixtures.discord.rateLimitHits = [];
  });

  const sent = await demo.request("agent_request", {
    target: "beta",
    text: "Contended click body",
    idempotency_key: "card-contend-1",
  });
  assert.equal(sent.ok, true);

  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.rateLimitHits ?? []).length >= 1,
    () => "link PATCH hit rate limit hold",
  );
  const senderCard = (readState(workspace.stateDir).fixtures.discord.messages ?? [])
    .find((m) => m.channelId === "demo-channel" && m.webhookId);
  assert.ok(senderCard);

  const contendedClick = injectDiscordInteraction(workspace, {
    channelId: "demo-channel",
    messageId: senderCard.id,
    customId: cardButton(senderCard).custom_id,
    user: { id: OWNER_ID, username: "Owner" },
  });

  const cb = await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.interactionCallbacks ?? [])
      .find((entry) => entry.interactionId === contendedClick.id),
    () => "deferred type-6 callback on contended click",
  );
  assert.equal(cb.type, 6, `expected deferred update type 6, got ${JSON.stringify(cb)}`);

  await waitFor(() => {
    const updated = (readState(workspace.stateDir).fixtures.discord.messages ?? []).find((m) => m.id === senderCard.id);
    const text = extractMessageText(updated);
    return text.includes("Contended click body") && text.includes("[counterpart](");
  }, () => `expanded card with counterpart link after deferred update: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord.messages)}`);
  await waitFor(
    () => beta.events.some((e) => e.event === "agent_message" && e.kind === "request"),
    () => `beta request delivery: ${JSON.stringify(beta.events)}`,
  );
});
