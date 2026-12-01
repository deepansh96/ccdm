import assert from "node:assert/strict";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import {
  OWNER_ID,
  createPeerWorkspace,
  createRouterWorkspace,
  rawRouterSocket,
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
  alphaType = "claude",
  betaWinType = "codex",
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
        type: alphaType,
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
    peers: { mac: { bot_user_id: MAC_BOT_ID } },
    projects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: betaWinType,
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

function connectAgentProject(workspace, project, key, { capabilities = ["agent_messages"] } = {}) {
  return rawClient(workspace, {
    role: "project",
    project,
    key,
    ...(capabilities ? { capabilities } : {}),
  });
}

async function connectAgentThread(workspace, {
  project,
  threadId,
  provider = "claude",
  key,
  capabilities = ["agent_messages"],
  listener,
} = {}) {
  if (key === undefined) {
    key = `${threadId}-key`;
    writeThreadKey(workspace, threadId, key);
  }
  return rawClient(workspace, {
    role: "thread",
    project,
    thread_id: threadId,
    provider,
    key,
    ...(capabilities ? { capabilities } : {}),
    ...(listener === undefined ? {} : { listener }),
  });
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

function parsePeerPart1(content) {
  const firstNl = content.indexOf("\n");
  const secondNl = content.indexOf("\n", firstNl + 1);
  return {
    header: content.slice(0, firstNl),
    envelope: JSON.parse(content.slice(firstNl + 1, secondNl)),
    body: content.slice(secondNl + 1),
  };
}

test("a thread session on A sends to win:beta-win, B names alpha-claude › fix-login @ mac, and the reply returns to that thread", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({ alphaType: "codex" });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "alpha-thread": { type: 11, parentId: "alpha-channel", name: "fix-login" },
    "alpha-sibling": { type: 11, parentId: "alpha-channel", name: "other-work" },
  });
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alphaChannel = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const alphaThread = await connectAgentThread(workspaceA, {
    project: "alpha",
    threadId: "alpha-thread",
    provider: "claude",
  });
  const alphaSibling = await connectAgentThread(workspaceA, {
    project: "alpha",
    threadId: "alpha-sibling",
    provider: "codex",
  });
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  assert.equal(alphaThread.hello.type, "hello_ok");
  assert.equal(alphaSibling.hello.type, "hello_ok");

  const sent = await alphaThread.request("agent_request", {
    target: "win:beta-win",
    text: "Does login pass on Windows?",
    idempotency_key: "peer-thread-sender-1",
    context_pct: 41,
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const reqDelivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-win request delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(reqDelivered.text, "Does login pass on Windows?");
  assert.deepEqual(reqDelivered.from, {
    project: "alpha",
    provider: "claude",
    conversation_id: "alpha-thread",
    machine: "mac",
    thread_id: "alpha-thread",
    thread_name: "fix-login",
  });

  const afterReq = readState(workspaceA.stateDir).fixtures.discord;
  const aReqPost = afterReq.messages.find((m) => m.channelId === "alpha-thread" && m.webhookId);
  const bReqPost = afterReq.messages.find((m) => m.channelId === "beta-win-channel" && m.authorId === WIN_BOT_ID);
  const peerReqPart1 = afterReq.messages.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID);
  assert.ok(aReqPost, `expected sender-side post in alpha-thread: ${JSON.stringify(afterReq.messages)}`);
  assert.ok(bReqPost, `expected receiver-side post in beta-win-channel: ${JSON.stringify(afterReq.messages)}`);
  assert.ok(peerReqPart1, `expected Peer Channel request post: ${JSON.stringify(afterReq.messages)}`);

  assert.equal(aReqPost.username, "alpha-claude · 41%");
  assert.deepEqual(afterReq.messages.filter((m) => m.channelId === "alpha-channel"), []);
  const webhookPostReq = afterReq.requestLog.find((entry) => entry.method === "POST" && entry.path.includes("/webhooks/"));
  assert.match(webhookPostReq.path, /[?&]thread_id=alpha-thread(?:&|$)/);

  const parsedPeerReq = parsePeerPart1(peerReqPart1.content);
  assert.equal(parsedPeerReq.header, `-# ⇄ Agent Request from **alpha-claude › fix-login @ mac** to **beta-win @ win** · ${requestId}`);
  assert.deepEqual(parsedPeerReq.envelope.from, {
    project: "alpha",
    provider: "claude",
    conversation_id: "alpha-thread",
    thread_id: "alpha-thread",
    thread_name: "fix-login",
  });
  assert.deepEqual(parsedPeerReq.envelope.target, { project: "beta-win" });

  assert.equal(
    bReqPost.content,
    `-# ⇄ Agent Request from **alpha-claude › fix-login @ mac** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/alpha-thread/${aReqPost.id})\nDoes login pass on Windows?`,
  );

  const replyRes = await betaWin.request("agent_reply", {
    request_id: requestId,
    text: "Login tests pass on Windows.",
    idempotency_key: "peer-thread-sender-reply-1",
  });
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));

  const replyDelivered = await waitFor(
    () => alphaThread.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
    () => `alpha-thread reply delivery: ${JSON.stringify(alphaThread.events)}`,
  );
  assert.equal(replyDelivered.text, "Login tests pass on Windows.");
  assert.deepEqual(replyDelivered.from, {
    project: "beta-win",
    provider: "codex",
    conversation_id: "beta-win-channel",
    machine: "win",
  });
  assert.equal(replyDelivered.post?.channel_id, "alpha-thread");

  await fenceOwnerMessage(workspaceA, alphaChannel, "alpha-channel", "fence-alpha-ch");
  await fenceOwnerMessage(workspaceA, alphaSibling, "alpha-sibling", "fence-alpha-sib");
  assert.deepEqual(alphaChannel.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(alphaSibling.events.filter((e) => e.event === "agent_message"), []);

  const settled = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const reactions = discord.reactions ?? [];
    const aReq = msgs.find((m) => m.id === aReqPost.id);
    const aReply = msgs.find((m) => m.id === replyDelivered.post.message_id);
    const bReply = msgs.find((m) => m.channelId === "beta-win-channel" && m.webhookId);
    const peerReply = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID);
    const aCheck = reactions.some((r) => r.channelId === "alpha-thread" && r.messageId === aReqPost.id && r.authorization === `Bot ${MAC_TOKEN}` && decodeURIComponent(r.emoji) === "✅");
    const bCheck = reactions.some((r) => r.channelId === "beta-win-channel" && r.messageId === bReqPost.id && r.authorization === `Bot ${WIN_TOKEN}` && decodeURIComponent(r.emoji) === "✅");
    const aReqRepointed = aReq && aReq.content.includes(`https://discord.com/channels/guild-id/beta-win-channel/${bReqPost.id}`);
    if (aReq && aReply && bReply && peerReply && aCheck && bCheck && aReqRepointed) {
      return { aReq, aReply, bReply, peerReply };
    }
    return null;
  }, () => `settled thread sender round trip: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord)}`);

  assert.equal(
    settled.aReq.content,
    `-# ⇄ Agent Request to **beta-win @ win** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/beta-win-channel/${bReqPost.id})\nDoes login pass on Windows?`,
  );
  assert.equal(
    settled.bReply.content,
    `-# ⇄ Agent Reply to **alpha-claude › fix-login @ mac** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${settled.peerReply.id})\nLogin tests pass on Windows.`,
  );
  assert.equal(
    settled.aReply.content,
    `-# ⇄ Agent Reply from **beta-win-codex @ win** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/beta-win-channel/${settled.bReply.id})\nLogin tests pass on Windows.`,
  );
});

test("a session on A sends to win:beta-win/<thread id>, B's thread receives it in the thread, and its reply reaches A with the thread label", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({ betaWinType: "claude" });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "beta-thread": { type: 11, parentId: "beta-win-channel", name: "fix-login" },
    "beta-sibling": { type: 11, parentId: "beta-win-channel", name: "other-thread" },
  });
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaChannel = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const betaThread = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-thread",
    provider: "codex",
  });
  const betaSibling = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-sibling",
    provider: "claude",
  });
  assert.equal(betaThread.hello.type, "hello_ok");
  assert.equal(betaSibling.hello.type, "hello_ok");

  const sent = await alpha.request("agent_request", {
    target: "win:beta-win/beta-thread",
    text: "Check login thread on Windows",
    idempotency_key: "peer-thread-id-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const reqDelivered = await waitFor(
    () => betaThread.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === requestId),
    () => `beta-thread request delivery: ${JSON.stringify(betaThread.events)}`,
  );
  assert.equal(reqDelivered.text, "Check login thread on Windows");
  assert.deepEqual(reqDelivered.from, {
    project: "alpha",
    provider: "claude",
    conversation_id: "alpha-channel",
    machine: "mac",
  });
  assert.equal(reqDelivered.post?.channel_id, "beta-thread");

  await fenceOwnerMessage(workspaceB, betaChannel, "beta-win-channel", "fence-beta-ch-id");
  await fenceOwnerMessage(workspaceB, betaSibling, "beta-sibling", "fence-beta-sib-id");
  assert.deepEqual(betaChannel.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(betaSibling.events.filter((e) => e.event === "agent_message"), []);

  const afterReq = readState(workspaceA.stateDir).fixtures.discord;
  const aReqPost = afterReq.messages.find((m) => m.channelId === "alpha-channel" && m.webhookId);
  const bReqPost = afterReq.messages.find((m) => m.channelId === "beta-thread" && m.authorId === WIN_BOT_ID);
  const peerReqPart1 = afterReq.messages.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID);
  assert.ok(aReqPost && bReqPost && peerReqPart1, JSON.stringify(afterReq.messages));
  assert.deepEqual(afterReq.messages.filter((m) => m.channelId === "beta-win-channel"), []);

  const parsedPeerReq = parsePeerPart1(peerReqPart1.content);
  assert.deepEqual(parsedPeerReq.envelope.target, { project: "beta-win", thread: "beta-thread" });
  assert.equal(
    bReqPost.content,
    `-# ⇄ Agent Request from **alpha-claude @ mac** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/alpha-channel/${aReqPost.id})\nCheck login thread on Windows`,
  );

  // Channel session on B cannot reply to a request addressed to beta-thread.
  const wrongReplier = await betaChannel.request("agent_reply", {
    request_id: requestId,
    text: "Wrong conversation",
    idempotency_key: "peer-thread-id-wrong-replier",
  });
  assert.equal(wrongReplier.ok, false);
  assert.equal(wrongReplier.error.code, "unknown_request");

  const replyRes = await betaThread.request("agent_reply", {
    request_id: requestId,
    text: "Fixed login on Windows.",
    idempotency_key: "peer-thread-id-reply-1",
    context_pct: 52,
  });
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));

  const replyDelivered = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === requestId),
    () => `alpha reply delivery: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyDelivered.text, "Fixed login on Windows.");
  assert.deepEqual(replyDelivered.from, {
    project: "beta-win",
    provider: "codex",
    conversation_id: "beta-thread",
    machine: "win",
    thread_id: "beta-thread",
    thread_name: "fix-login",
  });

  const settled = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const reactions = discord.reactions ?? [];
    const aReq = msgs.find((m) => m.id === aReqPost.id);
    const aReply = msgs.find((m) => m.id === replyDelivered.post.message_id);
    const bReply = msgs.find((m) => m.channelId === "beta-thread" && m.webhookId);
    const peerReply = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && m.authorId === WIN_BOT_ID);
    const aCheck = reactions.some((r) => r.channelId === "alpha-channel" && r.messageId === aReqPost.id && r.authorization === `Bot ${MAC_TOKEN}` && decodeURIComponent(r.emoji) === "✅");
    const bCheck = reactions.some((r) => r.channelId === "beta-thread" && r.messageId === bReqPost.id && r.authorization === `Bot ${WIN_TOKEN}` && decodeURIComponent(r.emoji) === "✅");
    const aReqRepointed = aReq && aReq.content.includes(`https://discord.com/channels/guild-id/beta-thread/${bReqPost.id}`);
    if (aReq && aReply && bReply && peerReply && aCheck && bCheck && aReqRepointed) {
      return { aReq, aReply, bReply, peerReply };
    }
    return null;
  }, () => `settled target-by-id round trip: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord)}`);

  assert.equal(settled.bReply.username, "beta-win-codex · 52%");
  assert.equal(
    settled.aReq.content,
    `-# ⇄ Agent Request to **beta-win › beta-thread @ win** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/beta-thread/${bReqPost.id})\nCheck login thread on Windows`,
  );
  assert.equal(
    settled.bReply.content,
    `-# ⇄ Agent Reply to **alpha-claude @ mac** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${settled.peerReply.id})\nFixed login on Windows.`,
  );
  assert.equal(
    settled.aReply.content,
    `-# ⇄ Agent Reply from **beta-win-codex › fix-login @ win** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/beta-thread/${settled.bReply.id})\nFixed login on Windows.`,
  );
});

test("a session on A reaches a unique live peer thread by name and thread-to-thread round trip works in both directions", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    alphaType: "claude",
    betaWinType: "codex",
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "alpha-t1": { type: 11, parentId: "alpha-channel", name: "fix-login" },
    "beta-t1": { type: 11, parentId: "beta-win-channel", name: "Fix Login" },
    "beta-t2": { type: 11, parentId: "beta-win-channel", name: "deploy-check" },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alphaChannel = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const alphaThread = await connectAgentThread(workspaceA, {
    project: "alpha",
    threadId: "alpha-t1",
    provider: "claude",
  });
  const betaLoginThread = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-t1",
    provider: "codex",
  });
  const betaDeployThread = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-t2",
    provider: "gemini",
  });
  assert.equal(alphaThread.hello.type, "hello_ok");
  assert.equal(betaLoginThread.hello.type, "hello_ok");
  assert.equal(betaDeployThread.hello.type, "hello_ok");

  // 1. Channel on A -> unique live thread by name on B (with spaces in name).
  const byName = await alphaChannel.request("agent_request", {
    target: "win:beta-win/Fix Login",
    text: "Check login by name",
    idempotency_key: "peer-by-name-1",
  });
  assert.equal(byName.ok, true, JSON.stringify(byName));
  const byNameId = byName.result.request_id;

  const loginReq = await waitFor(
    () => betaLoginThread.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === byNameId),
    () => `betaLoginThread request: ${JSON.stringify(betaLoginThread.events)}`,
  );
  assert.equal(loginReq.text, "Check login by name");
  assert.equal(loginReq.post?.channel_id, "beta-t1");

  const loginReply = await betaLoginThread.request("agent_reply", {
    request_id: byNameId,
    text: "Login looks good.",
    idempotency_key: "peer-by-name-reply-1",
  });
  assert.equal(loginReply.ok, true, JSON.stringify(loginReply));

  const alphaChReply = await waitFor(
    () => alphaChannel.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === byNameId),
    () => `alphaChannel reply: ${JSON.stringify(alphaChannel.events)}`,
  );
  assert.deepEqual(alphaChReply.from, {
    project: "beta-win",
    provider: "codex",
    conversation_id: "beta-t1",
    machine: "win",
    thread_id: "beta-t1",
    thread_name: "Fix Login",
  });
  const alphaChReplyMsg = readState(workspaceA.stateDir).fixtures.discord.messages.find((m) => m.id === alphaChReply.post.message_id);
  assert.match(
    alphaChReplyMsg.content,
    new RegExp(`^-# ⇄ Agent Reply from \\*\\*beta-win-codex › Fix Login @ win\\*\\* · ${byNameId} · \\[counterpart\\]\\(`),
  );

  // 2. Thread on A -> thread on B (different provider: gemini) -> reply back to thread on A.
  const t2t = await alphaThread.request("agent_request", {
    target: "win:beta-win/deploy-check",
    text: "Thread to thread deploy check",
    idempotency_key: "peer-t2t-1",
    context_pct: 28,
  });
  assert.equal(t2t.ok, true, JSON.stringify(t2t));
  const t2tId = t2t.result.request_id;

  const deployReq = await waitFor(
    () => betaDeployThread.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === t2tId),
    () => `betaDeployThread request: ${JSON.stringify(betaDeployThread.events)}`,
  );
  assert.deepEqual(deployReq.from, {
    project: "alpha",
    provider: "claude",
    conversation_id: "alpha-t1",
    machine: "mac",
    thread_id: "alpha-t1",
    thread_name: "fix-login",
  });
  assert.equal(deployReq.post?.channel_id, "beta-t2");

  const deployReply = await betaDeployThread.request("agent_reply", {
    request_id: t2tId,
    text: "Deploy green on Windows.",
    idempotency_key: "peer-t2t-reply-1",
    context_pct: 17,
  });
  assert.equal(deployReply.ok, true, JSON.stringify(deployReply));

  const alphaThreadReply = await waitFor(
    () => alphaThread.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === t2tId),
    () => `alphaThread reply: ${JSON.stringify(alphaThread.events)}`,
  );
  assert.equal(alphaThreadReply.text, "Deploy green on Windows.");
  assert.deepEqual(alphaThreadReply.from, {
    project: "beta-win",
    provider: "gemini",
    conversation_id: "beta-t2",
    machine: "win",
    thread_id: "beta-t2",
    thread_name: "deploy-check",
  });
  assert.equal(alphaThreadReply.post?.channel_id, "alpha-t1");

  const settled = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const reactions = discord.reactions ?? [];
    const aReq = msgs.find((m) => m.channelId === "alpha-t1" && m.webhookId && m.content.includes(t2tId));
    const bReq = msgs.find((m) => m.channelId === "beta-t2" && m.authorId === WIN_BOT_ID && m.content.includes(t2tId));
    const bRep = msgs.find((m) => m.channelId === "beta-t2" && m.webhookId && m.content.includes(t2tId));
    const aRep = msgs.find((m) => m.id === alphaThreadReply.post.message_id);
    const aCheck = aReq && reactions.some((r) => r.channelId === "alpha-t1" && r.messageId === aReq.id && r.authorization === `Bot ${MAC_TOKEN}` && decodeURIComponent(r.emoji) === "✅");
    const bCheck = bReq && reactions.some((r) => r.channelId === "beta-t2" && r.messageId === bReq.id && r.authorization === `Bot ${WIN_TOKEN}` && decodeURIComponent(r.emoji) === "✅");
    const repointed = aReq && bReq && aReq.content.includes(`https://discord.com/channels/guild-id/beta-t2/${bReq.id}`);
    if (aReq && bReq && bRep && aRep && aCheck && bCheck && repointed) {
      return { aReq, bReq, bRep, aRep };
    }
    return null;
  }, () => `settled thread-to-thread round trip: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord)}`);

  assert.equal(settled.aReq.username, "alpha-claude · 28%");
  assert.equal(settled.bRep.username, "beta-win-gemini · 17%");
  assert.equal(
    settled.aReq.content,
    `-# ⇄ Agent Request to **beta-win › deploy-check @ win** · ${t2tId} · [counterpart](https://discord.com/channels/guild-id/beta-t2/${settled.bReq.id})\nThread to thread deploy check`,
  );
  assert.equal(
    settled.bReq.content,
    `-# ⇄ Agent Request from **alpha-claude › fix-login @ mac** · ${t2tId} · [counterpart](https://discord.com/channels/guild-id/alpha-t1/${settled.aReq.id})\nThread to thread deploy check`,
  );
  assert.equal(
    settled.aRep.content,
    `-# ⇄ Agent Reply from **beta-win-gemini › deploy-check @ win** · ${t2tId} · [counterpart](https://discord.com/channels/guild-id/beta-t2/${settled.bRep.id})\nDeploy green on Windows.`,
  );

  // Both machines' `scripts/ccdm agent-messages log` read thread exchanges cleanly.
  const logA = await runScript(workspaceA, "scripts/ccdm", {
    args: ["agent-messages", "log", "--request", t2tId, "--json"],
    env: { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir },
  });
  assert.equal(logA.exitCode, 0, logA.stderr || logA.stdout);
  assert.equal(logA.stderr.trim(), "", logA.stderr);
  const parsedLogA = JSON.parse(logA.stdout);
  assert.equal(parsedLogA.length, 1);
  assert.equal(parsedLogA[0].outcome, "replied");
  assert.equal(parsedLogA[0].from.thread_id, "alpha-t1");
  assert.equal(parsedLogA[0].to.machine, "win");
  assert.equal(parsedLogA[0].to.thread, "deploy-check");

  const logB = await runScript(workspaceB, "scripts/ccdm", {
    args: ["agent-messages", "log", "--request", t2tId, "--json"],
    env: { CCDM_ROUTER_STATE_DIR: workspaceB.routerStateDir },
  });
  assert.equal(logB.exitCode, 0, logB.stderr || logB.stdout);
  assert.equal(logB.stderr.trim(), "", logB.stderr);
  const parsedLogB = JSON.parse(logB.stdout);
  assert.equal(parsedLogB.length, 1);
  assert.equal(parsedLogB[0].outcome, "replied");
  assert.equal(parsedLogB[0].from.machine, "mac");
  assert.equal(parsedLogB[0].from.thread_id, "alpha-t1");
  assert.equal(parsedLogB[0].to.thread_id, "beta-t2");
});

test("invalid/unmatched peer thread targets get ❓ unknown_target, duplicate live names get 🔀 ambiguous_target, and target checks run before limits", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    winProjects: {
      "gamma-win": { channel_id: "gamma-win-channel", type: "claude", transport: "router" },
    },
    winExtra: {
      agent_message_limits: { max_characters: 60 },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  writeProjectKey(workspaceB, "gamma-win", "gamma-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win", "gamma-win"]);
  seedThreads(workspaceA, {
    "beta-private": { type: 12, parentId: "beta-win-channel", name: "Secret Thread" },
    "gamma-thread": { type: 11, parentId: "gamma-win-channel", name: "Gamma Thread" },
    "beta-offline-named": { type: 11, parentId: "beta-win-channel", name: "Offline Name" },
    "beta-dup-1": { type: 11, parentId: "beta-win-channel", name: "Shared Name" },
    "beta-dup-2": { type: 11, parentId: "beta-win-channel", name: "Shared Name" },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaDup1 = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-dup-1", provider: "codex" });
  const betaDup2 = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-dup-2", provider: "claude" });
  const gammaThread = await connectAgentThread(workspaceB, { project: "gamma-win", threadId: "gamma-thread", provider: "claude" });
  assert.equal(betaDup1.hello.type, "hello_ok");
  assert.equal(betaDup2.hello.type, "hello_ok");
  assert.equal(gammaThread.hello.type, "hello_ok");

  // Empty thread part on granted peer target is rejected locally on A without posting in Peer Channel.
  const emptyThread = await alpha.request("agent_request", {
    target: "win:beta-win/",
    text: "Empty thread spec",
    idempotency_key: "peer-empty-thread-spec",
  });
  assert.equal(emptyThread.ok, false);
  assert.equal(emptyThread.error.code, "unknown_target");

  const cases = [
    ["private-thread-id", "win:beta-win/beta-private", "check private", "❓", "unknown_target"],
    ["other-project-thread-id", "win:beta-win/gamma-thread", "check other project", "❓", "unknown_target"],
    ["channel-id-as-thread", "win:beta-win/beta-win-channel", "check channel id", "❓", "unknown_target"],
    ["missing-thread-id", "win:beta-win/no-such-thread-id", "check missing id", "❓", "unknown_target"],
    ["missing-thread-name", "win:beta-win/No Such Name", "check missing name", "❓", "unknown_target"],
    ["offline-thread-by-name", "win:beta-win/Offline Name", "check offline name", "❓", "unknown_target"],
    ["duplicate-live-name", "win:beta-win/Shared Name", "check duplicate name", "🔀", "ambiguous_target"],
    // Target check must run BEFORE limits (even when text exceeds B's max_characters=60 and spans 2 parts).
    ["unknown-before-length", "win:beta-win/No Such Name", "x".repeat(2200), "❓", "unknown_target"],
  ];

  for (const [label, target, text, expectedEmoji, expectedCode] of cases) {
    const sent = await alpha.request("agent_request", {
      target,
      text,
      idempotency_key: `target-err-${label}`,
    });
    assert.equal(sent.ok, true, `${label}: ${JSON.stringify(sent)}`);
    const reqId = sent.result.request_id;

    const notice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId),
      () => `${label} notice: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(notice.outcome, "failed", `${label}: ${JSON.stringify(notice)}`);
    assert.equal(notice.code, expectedCode, `${label}: ${JSON.stringify(notice)}`);
    assert.match(notice.text, /win/);
    assert.ok(notice.text.includes(expectedCode), `${label}: ${notice.text}`);

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const peerPart1 = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(reqId) && !m.content.includes("· part "),
      );
      const hasPeerMark = peerPart1 && (discord.reactions ?? []).some(
        (r) => r.channelId === PEER_CHANNEL_ID && r.messageId === peerPart1.id
          && r.authorization === `Bot ${WIN_TOKEN}` && decodeURIComponent(r.emoji) === expectedEmoji,
      );
      const senderPost = (discord.messages ?? []).find(
        (m) => m.channelId === "alpha-channel" && m.webhookId && m.content.includes(reqId) && !m.content.includes("· part "),
      );
      const hasWarn = senderPost && (discord.reactions ?? []).some(
        (r) => r.channelId === "alpha-channel" && r.messageId === senderPost.id
          && r.authorization === `Bot ${MAC_TOKEN}` && decodeURIComponent(r.emoji) === "⚠️",
      );
      return hasPeerMark && hasWarn ? true : null;
    }, () => `${label} marks: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord)}`);
  }

  // Nothing was posted in any project channel or thread on B, and B's live thread sessions got no agent_message.
  await fenceOwnerMessage(workspaceB, betaDup1, "beta-dup-1", "fence-dup-1");
  await fenceOwnerMessage(workspaceB, betaDup2, "beta-dup-2", "fence-dup-2");
  await fenceOwnerMessage(workspaceB, gammaThread, "gamma-thread", "fence-gamma");
  assert.deepEqual(betaDup1.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(betaDup2.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(gammaThread.events.filter((e) => e.event === "agent_message"), []);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(
    discord.messages.filter((m) => !["alpha-channel", PEER_CHANNEL_ID].includes(m.channelId)),
    [],
  );
});

test("archived target threads get 🔒 target_closed (staying archived) and offline/incapable target threads get 💤 target_offline", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces();
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "beta-archived-idle": { type: 11, parentId: "beta-win-channel", name: "Old Task", archived: true },
    "beta-archived-live": { type: 11, parentId: "beta-win-channel", name: "Closing Task", archived: false },
    "beta-offline": { type: 11, parentId: "beta-win-channel", name: "Quiet Task", archived: false },
    "beta-incapable": { type: 11, parentId: "beta-win-channel", name: "Old Client", archived: false },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const archivedLive = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-archived-live",
    provider: "codex",
  });
  const incapable = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-incapable",
    provider: "claude",
    capabilities: [],
  });
  assert.equal(archivedLive.hello.type, "hello_ok");
  assert.equal(incapable.hello.type, "hello_ok");

  // Archive beta-archived-live after its listener connected.
  updateState(workspaceA.stateDir, (state) => {
    state.fixtures.discord.threads["beta-archived-live"].archived = true;
  });

  const cases = [
    ["archived-idle", "win:beta-win/beta-archived-idle", "🔒", "target_closed"],
    ["archived-live", "win:beta-win/beta-archived-live", "🔒", "target_closed"],
    ["offline-thread", "win:beta-win/beta-offline", "💤", "target_offline"],
    ["incapable-thread", "win:beta-win/beta-incapable", "💤", "target_offline"],
  ];

  for (const [label, target, expectedEmoji, expectedCode] of cases) {
    const sent = await alpha.request("agent_request", {
      target,
      text: `ping ${label}`,
      idempotency_key: `liveness-${label}`,
    });
    assert.equal(sent.ok, true, `${label}: ${JSON.stringify(sent)}`);
    const reqId = sent.result.request_id;

    const notice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId),
      () => `${label} notice: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(notice.outcome, "failed");
    assert.equal(notice.code, expectedCode, `${label}: ${JSON.stringify(notice)}`);

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const peerPart1 = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(reqId),
      );
      return peerPart1 && (discord.reactions ?? []).some(
        (r) => r.channelId === PEER_CHANNEL_ID && r.messageId === peerPart1.id
          && r.authorization === `Bot ${WIN_TOKEN}` && decodeURIComponent(r.emoji) === expectedEmoji,
      ) ? true : null;
    }, () => `${label} peer mark ${expectedEmoji}`);
  }

  await fenceOwnerMessage(workspaceB, archivedLive, "beta-archived-live", "fence-arch-live");
  await fenceOwnerMessage(workspaceB, incapable, "beta-incapable", "fence-incapable");
  assert.deepEqual(archivedLive.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(incapable.events.filter((e) => e.event === "agent_message"), []);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  // Both archived threads stayed archived, and nothing was posted into any target thread on B.
  assert.equal(discord.threads["beta-archived-idle"].archived, true);
  assert.equal(discord.threads["beta-archived-live"].archived, true);
  assert.deepEqual(
    discord.messages.filter((m) => !["alpha-channel", PEER_CHANNEL_ID].includes(m.channelId)),
    [],
  );
});

test("Discord thread links and unlabelled project/<thread> targets stay local and never post in the Peer Channel", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    // Local project on A shares the name `beta-win` with the peer project on B.
    macProjects: {
      "beta-win": { channel_id: "local-beta-channel", type: "codex", transport: "router" },
    },
    macTargets: ["beta-win", "win:beta-win"],
    winAccepts: ["mac:alpha"],
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceA, "beta-win", "local-beta-key");
  writeProjectKey(workspaceB, "beta-win", "peer-beta-key");
  await ensureWebhooks(workspaceA, ["alpha", "beta-win"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "local-beta-thread": { type: 11, parentId: "local-beta-channel", name: "fix: login" },
    "peer-beta-thread": { type: 11, parentId: "beta-win-channel", name: "fix: login" },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const localBetaThread = await connectAgentThread(workspaceA, {
    project: "beta-win",
    threadId: "local-beta-thread",
    provider: "codex",
  });
  const peerBetaThread = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "peer-beta-thread",
    provider: "codex",
  });
  assert.equal(localBetaThread.hello.type, "hello_ok");
  assert.equal(peerBetaThread.hello.type, "hello_ok");

  // 1. Local Discord thread link -> delivers locally, nothing in Peer Channel.
  const byLink = await alpha.request("agent_request", {
    target: "https://discord.com/channels/guild-id/local-beta-thread",
    text: "Local via Discord link",
    idempotency_key: "local-link-1",
  });
  assert.equal(byLink.ok, true, JSON.stringify(byLink));
  await waitFor(
    () => localBetaThread.events.some((e) => e.event === "agent_message" && e.request_id === byLink.result.request_id),
    () => `localBetaThread link delivery`,
  );

  // 2. Discord thread link pointing to a thread on B -> resolved locally as not_granted, never posted in Peer Channel.
  const peerLink = await alpha.request("agent_request", {
    target: "https://discord.com/channels/guild-id/peer-beta-thread",
    text: "Should not cross via link",
    idempotency_key: "peer-link-1",
  });
  assert.equal(peerLink.ok, false);
  assert.equal(peerLink.error.code, "not_granted");

  // 3. Unlabelled project/<thread id> -> stays local even with a peer project of the same name.
  const localById = await alpha.request("agent_request", {
    target: "beta-win/local-beta-thread",
    text: "Local via project/id",
    idempotency_key: "local-id-1",
  });
  assert.equal(localById.ok, true, JSON.stringify(localById));
  await waitFor(
    () => localBetaThread.events.some((e) => e.event === "agent_message" && e.request_id === localById.result.request_id),
    () => `localBetaThread id delivery`,
  );

  // 4. Unlabelled project/<thread name> containing a colon (`beta-win/fix: login`) -> stays local!
  const localByColonName = await alpha.request("agent_request", {
    target: "beta-win/fix: login",
    text: "Local via colon thread name",
    idempotency_key: "local-colon-name-1",
  });
  assert.equal(localByColonName.ok, true, JSON.stringify(localByColonName));
  await waitFor(
    () => localBetaThread.events.some((e) => e.event === "agent_message" && e.request_id === localByColonName.result.request_id),
    () => `localBetaThread colon-name delivery`,
  );

  await fenceOwnerMessage(workspaceB, peerBetaThread, "peer-beta-thread", "fence-peer-beta-local-only");
  assert.deepEqual(peerBetaThread.events.filter((e) => e.event === "agent_message"), []);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(discord.messages.filter((m) => m.channelId === PEER_CHANNEL_ID), []);
});

test("a request without Accept always gets 🚫 not_accepted whatever its thread part says, revealing nothing about B's threads", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win"],
    winAccepts: [],
    winExtra: {
      agent_message_limits: { max_characters: 50 },
    },
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "beta-live": { type: 11, parentId: "beta-win-channel", name: "Live Thread" },
    "beta-archived": { type: 11, parentId: "beta-win-channel", name: "Archived Thread", archived: true },
    "beta-dup-a": { type: 11, parentId: "beta-win-channel", name: "Shared Name" },
    "beta-dup-b": { type: 11, parentId: "beta-win-channel", name: "Shared Name" },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaLive = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-live", provider: "codex" });
  const betaDupA = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-dup-a", provider: "codex" });
  const betaDupB = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-dup-b", provider: "claude" });
  assert.equal(betaLive.hello.type, "hello_ok");
  assert.equal(betaDupA.hello.type, "hello_ok");
  assert.equal(betaDupB.hello.type, "hello_ok");

  const probes = [
    ["live-id", "win:beta-win/beta-live", "probe live id"],
    ["live-name", "win:beta-win/Live Thread", "probe live name"],
    ["archived-id", "win:beta-win/beta-archived", "probe archived id"],
    ["ambiguous-name", "win:beta-win/Shared Name", "probe ambiguous name"],
    ["unknown-id", "win:beta-win/does-not-exist", "probe unknown id"],
    ["over-length-multipart", "win:beta-win/does-not-exist", "z".repeat(2200)],
  ];

  for (const [label, target, text] of probes) {
    const sent = await alpha.request("agent_request", {
      target,
      text,
      idempotency_key: `no-accept-${label}`,
    });
    assert.equal(sent.ok, true, `${label}: ${JSON.stringify(sent)}`);
    const reqId = sent.result.request_id;

    const notice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqId),
      () => `${label} not_accepted notice: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(notice.outcome, "failed");
    assert.equal(notice.code, "not_accepted", `${label}: ${JSON.stringify(notice)}`);

    await waitFor(() => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const peerPart1 = (discord.messages ?? []).find(
        (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(reqId) && !m.content.includes("· part "),
      );
      return peerPart1 && (discord.reactions ?? []).some(
        (r) => r.channelId === PEER_CHANNEL_ID && r.messageId === peerPart1.id
          && r.authorization === `Bot ${WIN_TOKEN}` && decodeURIComponent(r.emoji) === "🚫",
      ) ? true : null;
    }, () => `${label} 🚫 mark`);
  }

  await fenceOwnerMessage(workspaceB, betaLive, "beta-live", "fence-no-accept-live");
  assert.deepEqual(betaLive.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(betaDupA.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(betaDupB.events.filter((e) => e.event === "agent_message"), []);
});

test("Session Scope is unchanged for thread sessions on both machines, and thread-to-thread exchanges work symmetrically in reverse", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win"],
    macAccepts: ["win:beta-win"],
    winTargets: ["mac:alpha"],
    winAccepts: ["mac:alpha"],
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);
  seedThreads(workspaceA, {
    "alpha-t1": { type: 11, parentId: "alpha-channel", name: "mac-thread" },
    "alpha-sib": { type: 11, parentId: "alpha-channel", name: "mac-sibling" },
    "beta-t1": { type: 11, parentId: "beta-win-channel", name: "win-thread" },
    "beta-sib": { type: 11, parentId: "beta-win-channel", name: "win-sibling" },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alphaThread = await connectAgentThread(workspaceA, { project: "alpha", threadId: "alpha-t1", provider: "claude" });
  const alphaSibling = await connectAgentThread(workspaceA, { project: "alpha", threadId: "alpha-sib", provider: "claude" });
  const betaThread = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-t1", provider: "codex" });
  const betaSibling = await connectAgentThread(workspaceB, { project: "beta-win", threadId: "beta-sib", provider: "codex" });
  assert.equal(alphaThread.hello.type, "hello_ok");
  assert.equal(betaThread.hello.type, "hello_ok");

  // Reverse direction: B's thread sends to A's thread by name, A's thread replies.
  const sent = await betaThread.request("agent_request", {
    target: "mac:alpha/mac-thread",
    text: "Win thread asking Mac thread",
    idempotency_key: "reverse-t2t-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const reqId = sent.result.request_id;

  const reqOnA = await waitFor(
    () => alphaThread.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId),
    () => `alphaThread reverse request: ${JSON.stringify(alphaThread.events)}`,
  );
  assert.deepEqual(reqOnA.from, {
    project: "beta-win",
    provider: "codex",
    conversation_id: "beta-t1",
    machine: "win",
    thread_id: "beta-t1",
    thread_name: "win-thread",
  });
  assert.equal(reqOnA.post?.channel_id, "alpha-t1");

  const replied = await alphaThread.request("agent_reply", {
    request_id: reqId,
    text: "Mac thread answering Win thread",
    idempotency_key: "reverse-t2t-reply-1",
  });
  assert.equal(replied.ok, true, JSON.stringify(replied));

  const replyOnB = await waitFor(
    () => betaThread.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqId),
    () => `betaThread reverse reply: ${JSON.stringify(betaThread.events)}`,
  );
  assert.deepEqual(replyOnB.from, {
    project: "alpha",
    provider: "claude",
    conversation_id: "alpha-t1",
    machine: "mac",
    thread_id: "alpha-t1",
    thread_name: "mac-thread",
  });
  assert.equal(replyOnB.post?.channel_id, "beta-t1");

  // Seed ordinary messages in sibling threads so we can test cross-channel message_id probes.
  const aSibPost = await alphaSibling.request("reply", { channel_id: "alpha-sib", text: "Mac sibling msg" });
  const bSibPost = await betaSibling.request("reply", { channel_id: "beta-sib", text: "Win sibling msg" });
  assert.equal(aSibPost.ok, true);
  assert.equal(bSibPost.ok, true);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  const peerMsg = discord.messages.find((m) => m.channelId === PEER_CHANNEL_ID);
  assert.ok(peerMsg);

  // Thread on A can only act in alpha-t1.
  const aAttempts = [
    ["A fetch Peer Channel", "fetch_messages", { channel_id: PEER_CHANNEL_ID, limit: 5 }, "scope_violation"],
    ["A read_last Peer Channel", "read_last_x_messages_in_channel", { channel_id: PEER_CHANNEL_ID, count: 5 }, "scope_violation"],
    ["A reply Peer Channel", "reply", { channel_id: PEER_CHANNEL_ID, text: "nope" }, "scope_violation"],
    ["A react Peer Channel", "react", { channel_id: PEER_CHANNEL_ID, message_id: peerMsg.id, emoji: "👍" }, "scope_violation"],
    ["A react Peer msg via own thread", "react", { channel_id: "alpha-t1", message_id: peerMsg.id, emoji: "👍" }, "scope_violation"],
    ["A fetch parent", "fetch_messages", { channel_id: "alpha-channel", limit: 5 }, "scope_violation"],
    ["A fetch sibling", "fetch_messages", { channel_id: "alpha-sib", limit: 5 }, "scope_violation"],
    ["A react sibling via own thread", "react", { channel_id: "alpha-t1", message_id: aSibPost.result.message_id, emoji: "👍" }, "scope_violation"],
    ["A fetch B channel", "fetch_messages", { channel_id: "beta-win-channel", limit: 5 }, "scope_violation"],
    ["A fetch B thread", "fetch_messages", { channel_id: "beta-t1", limit: 5 }, "scope_violation"],
    ["A react B record via own thread", "react", { channel_id: "alpha-t1", message_id: replyOnB.post.message_id, emoji: "👍" }, "scope_violation"],
    ["A edit own root-bot request record", "edit_message", { channel_id: "alpha-t1", message_id: reqOnA.post.message_id, text: "nope" }, "scope_violation"],
  ];
  for (const [label, op, args, expectedCode] of aAttempts) {
    const res = await alphaThread.request(op, args);
    assert.equal(res.ok, false, `${label} should fail`);
    assert.equal(res.error.code, expectedCode, `${label}: ${JSON.stringify(res)}`);
  }

  // Thread on B can only act in beta-t1.
  const bAttempts = [
    ["B fetch Peer Channel", "fetch_messages", { channel_id: PEER_CHANNEL_ID, limit: 5 }, "scope_violation"],
    ["B read_last Peer Channel", "read_last_x_messages_in_channel", { channel_id: PEER_CHANNEL_ID, count: 5 }, "scope_violation"],
    ["B reply Peer Channel", "reply", { channel_id: PEER_CHANNEL_ID, text: "nope" }, "scope_violation"],
    ["B react Peer Channel", "react", { channel_id: PEER_CHANNEL_ID, message_id: peerMsg.id, emoji: "👍" }, "scope_violation"],
    ["B react Peer msg via own thread", "react", { channel_id: "beta-t1", message_id: peerMsg.id, emoji: "👍" }, "scope_violation"],
    ["B fetch parent", "fetch_messages", { channel_id: "beta-win-channel", limit: 5 }, "scope_violation"],
    ["B fetch sibling", "fetch_messages", { channel_id: "beta-sib", limit: 5 }, "scope_violation"],
    ["B react sibling via own thread", "react", { channel_id: "beta-t1", message_id: bSibPost.result.message_id, emoji: "👍" }, "scope_violation"],
    ["B fetch A channel", "fetch_messages", { channel_id: "alpha-channel", limit: 5 }, "scope_violation"],
    ["B fetch A thread", "fetch_messages", { channel_id: "alpha-t1", limit: 5 }, "scope_violation"],
    ["B react A record via own thread", "react", { channel_id: "beta-t1", message_id: reqOnA.post.message_id, emoji: "👍" }, "scope_violation"],
    ["B edit own root-bot reply record", "edit_message", { channel_id: "beta-t1", message_id: replyOnB.post.message_id, text: "nope" }, "scope_violation"],
  ];
  for (const [label, op, args, expectedCode] of bAttempts) {
    const res = await betaThread.request(op, args);
    assert.equal(res.ok, false, `${label} should fail`);
    assert.equal(res.error.code, expectedCode, `${label}: ${JSON.stringify(res)}`);
  }

  // Both thread sessions can still act normally inside their own thread.
  const aOwn = await alphaThread.request("reply", { channel_id: "alpha-t1", text: "Mac own thread ok" });
  const bOwn = await betaThread.request("reply", { channel_id: "beta-t1", text: "Win own thread ok" });
  assert.equal(aOwn.ok, true, JSON.stringify(aOwn));
  assert.equal(bOwn.ok, true, JSON.stringify(bOwn));
});

test("peer thread names with control characters or over 100 characters are refused immediately on A as unknown_target without posting", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win"],
    winAccepts: ["mac:alpha"],
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  assert.equal(alpha.hello.type, "hello_ok");

  const badTargets = [
    ["newline", "win:beta-win/foo\nbar"],
    ["carriage return", "win:beta-win/foo\rbar"],
    ["tab", "win:beta-win/foo\tbar"],
    ["nul", "win:beta-win/foo\u0000bar"],
    ["del", "win:beta-win/foo\u007fbar"],
    ["c1 control", "win:beta-win/foo\u0085bar"],
    ["101 chars", `win:beta-win/${"a".repeat(101)}`],
    ["2000 chars", `win:beta-win/${"x".repeat(2000)}`],
  ];

  for (const [label, target] of badTargets) {
    const res = await alpha.request("agent_request", {
      target,
      text: `Bad thread test: ${label}`,
      idempotency_key: `k5-bad-${label}`,
    });
    assert.equal(res.ok, false, `${label} should be refused`);
    assert.equal(res.error.code, "unknown_target", `${label}: ${JSON.stringify(res)}`);
    assert.equal(res.error.message, `unknown target: ${target}`, `${label}: ${JSON.stringify(res)}`);
  }

  // Ungranted peer project still gets not_granted before thread validation.
  const ungranted = await alpha.request("agent_request", {
    target: "win:other/foo\nbar",
    text: "Ungranted bad thread",
    idempotency_key: "k5-ungranted",
  });
  assert.equal(ungranted.ok, false);
  assert.equal(ungranted.error.code, "not_granted", JSON.stringify(ungranted));

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(
    discord.messages.filter((m) => m.channelId === PEER_CHANNEL_ID),
    [],
    "nothing should be posted to the Peer Channel",
  );
  assert.deepEqual(
    discord.messages.filter((m) => m.channelId === "alpha-channel"),
    [],
    "nothing should be posted to alpha-channel",
  );
});

test("peer thread names with spaces, non-ASCII letters, and up to 100 characters deliver and reply normally", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macTargets: ["win:beta-win"],
    winAccepts: ["mac:alpha"],
  });
  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const unicodeName = "Café résumé — über 日本語 thread";
  const maxLenName = "t".repeat(100);
  seedThreads(workspaceB, {
    "beta-unicode": { type: 11, parentId: "beta-win-channel", name: unicodeName },
    "beta-maxlen": { type: 11, parentId: "beta-win-channel", name: maxLenName },
  });

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const unicodeThread = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-unicode",
    provider: "codex",
  });
  const maxLenThread = await connectAgentThread(workspaceB, {
    project: "beta-win",
    threadId: "beta-maxlen",
    provider: "codex",
  });
  assert.equal(alpha.hello.type, "hello_ok");
  assert.equal(unicodeThread.hello.type, "hello_ok");
  assert.equal(maxLenThread.hello.type, "hello_ok");

  const sentUnicode = await alpha.request("agent_request", {
    target: `win:beta-win/${unicodeName}`,
    text: "Hello unicode peer thread",
    idempotency_key: "k5-unicode-1",
  });
  assert.equal(sentUnicode.ok, true, JSON.stringify(sentUnicode));
  const unicodeReqId = sentUnicode.result.request_id;

  const reqOnUnicode = await waitFor(
    () => unicodeThread.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === unicodeReqId),
    () => `unicode thread request: ${JSON.stringify(unicodeThread.events)}`,
  );
  assert.equal(reqOnUnicode.text, "Hello unicode peer thread");
  assert.equal(reqOnUnicode.post?.channel_id, "beta-unicode");

  const repliedUnicode = await unicodeThread.request("agent_reply", {
    request_id: unicodeReqId,
    text: "Bonjour from unicode thread",
    idempotency_key: "k5-unicode-reply-1",
  });
  assert.equal(repliedUnicode.ok, true, JSON.stringify(repliedUnicode));

  const replyOnAlpha = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === unicodeReqId),
    () => `alpha reply from unicode thread: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyOnAlpha.text, "Bonjour from unicode thread");
  assert.equal(replyOnAlpha.from.thread_name, unicodeName);

  const sentMaxLen = await alpha.request("agent_request", {
    target: `win:beta-win/${maxLenName}`,
    text: "Hello 100-char peer thread",
    idempotency_key: "k5-maxlen-1",
  });
  assert.equal(sentMaxLen.ok, true, JSON.stringify(sentMaxLen));
  const maxLenReqId = sentMaxLen.result.request_id;

  const reqOnMaxLen = await waitFor(
    () => maxLenThread.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === maxLenReqId),
    () => `100-char thread request: ${JSON.stringify(maxLenThread.events)}`,
  );
  assert.equal(reqOnMaxLen.text, "Hello 100-char peer thread");
});
