import assert from "node:assert/strict";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import {
  OWNER_ID,
  createRouterWorkspace,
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
const WIN_BOT_ID = "999888777666555444";

function peerRegistry(overrides = {}) {
  const { projects: projectOverrides, ...topOverrides } = overrides;
  return {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: {
      win: { bot_user_id: WIN_BOT_ID },
    },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
      },
      ...projectOverrides,
    },
    ...topOverrides,
  };
}

async function ensureWebhooks(workspace, projects) {
  for (const project of projects) {
    const result = await runRouterCli(workspace, ["ensure-webhook", project]);
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
}

async function connectAgentProject(workspace, project, key) {
  const socket = await rawRouterSocket(workspace);
  socket.send({
    type: "hello",
    v: 1,
    role: "project",
    project,
    key,
    capabilities: ["agent_messages"],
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

function parsePeerPart1(content) {
  const firstNl = content.indexOf("\n");
  assert.ok(firstNl > 0, `expected header line in part 1: ${JSON.stringify(content)}`);
  const secondNl = content.indexOf("\n", firstNl + 1);
  assert.ok(secondNl > firstNl, `expected JSON envelope line in part 1: ${JSON.stringify(content)}`);
  const header = content.slice(0, firstNl);
  const envelopeLine = content.slice(firstNl + 1, secondNl);
  const body = content.slice(secondNl + 1);
  return { header, envelopeLine, envelope: JSON.parse(envelopeLine), body };
}

test("granted peer agent_request returns at once, posts linked sender record and Peer Channel envelope, and caps timeout_minutes at 120", async () => {
  const workspace = createRouterWorkspace(peerRegistry());
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  await startRouter(workspace);
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  assert.equal(alpha.hello.type, "hello_ok");

  const beforeSend = Date.now();
  const res = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Check Windows build status",
    idempotency_key: "peer-req-1",
  });
  const afterSend = Date.now();

  assert.equal(res.ok, true, JSON.stringify(res));
  const { request_id: requestId, expires_at: expiresAt, depth } = res.result;
  assert.match(requestId, /^req-[0-9a-f]{12}$/);
  assert.equal(depth, 1);
  const expiresMs = Date.parse(expiresAt);
  assert.ok(
    expiresMs >= beforeSend + 30 * 60_000 - 2000 && expiresMs <= afterSend + 30 * 60_000 + 2000,
    `expected ~30m estimate, got ${expiresAt}`,
  );

  // Wait for sender record, Peer Channel post, and counterpart link edit on the sender record.
  const done = await waitFor(() => {
    const discord = readState(workspace.stateDir).fixtures.discord;
    const msgs = discord.messages ?? [];
    const senderPost = msgs.find((m) => m.channelId === "alpha-channel" && m.webhookId);
    const peerPost = msgs.find((m) => m.channelId === PEER_CHANNEL_ID && !m.webhookId);
    const linked = (discord.webhookEdits ?? []).find((e) => senderPost && e.messageId === senderPost.id);
    if (senderPost && peerPost && linked) return { senderPost, peerPost, linked, discord };
    return null;
  }, () => `peer request posts: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord.messages)}`);

  const { senderPost, peerPost, linked, discord } = done;
  assert.equal(senderPost.username, "alpha-claude");
  assert.ok(
    senderPost.content.startsWith(`-# ⇄ Agent Request to **beta-win @ win** · ${requestId} · [counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerPost.id})\n`),
    `unexpected sender record content: ${senderPost.content}`,
  );
  assert.ok(senderPost.content.endsWith("\nCheck Windows build status"));
  assert.equal(linked.messageId, senderPost.id);

  // Peer Channel message from root bot: header, single-line JSON envelope, text.
  assert.equal(peerPost.authorId, "fixture-bot-user-id");
  assert.equal(peerPost.webhookId, undefined);
  assert.deepEqual(peerPost.allowedMentions, { parse: [] });
  const parsed = parsePeerPart1(peerPost.content);
  assert.ok(parsed.header.startsWith("-# ⇄ Agent Request "), parsed.header);
  assert.ok(parsed.header.includes("alpha-claude @ mac"), parsed.header);
  assert.ok(parsed.header.includes("beta-win @ win"), parsed.header);
  assert.ok(parsed.header.includes(requestId), parsed.header);
  assert.equal(parsed.body, "Check Windows build status");
  // Independent literal SHA-256 of "Check Windows build status" (26 chars).
  assert.deepEqual(parsed.envelope, {
    v: 1,
    kind: "request",
    id: requestId,
    from_machine: "mac",
    to_machine: "win",
    from: {
      project: "alpha",
      provider: "claude",
      conversation_id: "alpha-channel",
    },
    target: {
      project: "beta-win",
    },
    depth: 1,
    timeout_minutes: 30,
    parts: 1,
    chars: 26,
    sha256: "04833400031050044b7a251eaa12f9f8ccbeb60253fcfc834130f344698bb15d",
    sender_post: {
      channel_id: "alpha-channel",
      message_id: senderPost.id,
    },
  });

  // Every POST and PATCH write carried empty allowed_mentions.
  const writeLogs = (discord.requestLog ?? []).filter(
    (entry) => (entry.method === "POST" || entry.method === "PATCH") && entry.body,
  );
  assert.ok(writeLogs.length >= 3, `expected at least 3 REST writes, got ${writeLogs.length}`);
  for (const entry of writeLogs) {
    assert.deepEqual(JSON.parse(entry.body).allowed_mentions, { parse: [] }, `${entry.method} ${entry.path}`);
  }

  // timeout_minutes above 120 is sent as 120.
  const res2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Long wait",
    timeout_minutes: 250,
    idempotency_key: "peer-req-2",
  });
  assert.equal(res2.ok, true, JSON.stringify(res2));
  const peerPost2 = await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.id !== peerPost.id,
    ),
    () => `second peer post: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord.messages)}`,
  );
  const parsed2 = parsePeerPart1(peerPost2.content);
  assert.equal(parsed2.envelope.id, res2.result.request_id);
  assert.equal(parsed2.envelope.timeout_minutes, 120);
  assert.equal(parsed2.body, "Long wait");
});

test("4000-character text with tabs, CRLF, and outer whitespace splits across Peer Channel parts with exact join, chars, and sha256", async () => {
  const workspace = createRouterWorkspace(peerRegistry());
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  await startRouter(workspace);
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const expectedTrimmed = `${"alpha\tbeta\r\n".repeat(332)}end123`;
  const rawInput = `  \t\r\n${expectedTrimmed}\r\n\t  `;
  assert.equal(rawInput.length, 4000);
  assert.equal(expectedTrimmed.length, 3990);

  const res = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: rawInput,
    idempotency_key: "peer-long-1",
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const requestId = res.result.request_id;

  const done = await waitFor(() => {
    const discord = readState(workspace.stateDir).fixtures.discord;
    const peerPosts = (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID && !m.webhookId);
    if (peerPosts.length === 0) return null;
    const part1 = parsePeerPart1(peerPosts[0].content);
    const linked = (discord.webhookEdits ?? []).find((e) => e.messageId === part1.envelope.sender_post?.message_id);
    if (peerPosts.length === part1.envelope.parts && linked) {
      return { peerPosts, part1, linked, discord };
    }
    return null;
  }, () => `long peer posts: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord.messages)}`);

  const { peerPosts, part1, linked, discord } = done;
  assert.ok(part1.envelope.parts >= 3, `expected >= 3 parts, got ${part1.envelope.parts}`);
  assert.equal(part1.envelope.chars, 3990);
  // Independent literal SHA-256 of expectedTrimmed.
  assert.equal(part1.envelope.sha256, "2586f2371ceabba46b44918b0f5b9cca81c4ea4d270328331b1bd8daee6c4cff");

  const bodyPieces = [];
  for (let i = 0; i < peerPosts.length; i += 1) {
    const msg = peerPosts[i];
    assert.ok(msg.content.length <= 2000, `part ${i + 1} exceeded 2000 chars: ${msg.content.length}`);
    assert.ok(!/\s$/.test(msg.content), `part ${i + 1} must not end with whitespace`);
    assert.deepEqual(msg.allowedMentions, { parse: [] });
    if (i === 0) {
      bodyPieces.push(part1.body);
    } else {
      const nl = msg.content.indexOf("\n");
      assert.ok(nl > 0, `expected continuation header in part ${i + 1}`);
      assert.equal(
        msg.content.slice(0, nl),
        `-# ⇄ Agent Request · ${requestId} · part ${i + 1}/${peerPosts.length}`,
      );
      bodyPieces.push(msg.content.slice(nl + 1));
    }
  }
  assert.equal(bodyPieces.join(""), expectedTrimmed);
  assert.ok(
    linked.content.includes(`[counterpart](https://discord.com/channels/guild-id/${PEER_CHANNEL_ID}/${peerPosts[0].id})`),
    `sender record should link to part 1: ${linked.content}`,
  );

  // Every write used empty allowed_mentions.
  const writeLogs = (discord.requestLog ?? []).filter(
    (entry) => (entry.method === "POST" || entry.method === "PATCH") && entry.body,
  );
  for (const entry of writeLogs) {
    assert.deepEqual(JSON.parse(entry.body).allowed_mentions, { parse: [] }, `${entry.method} ${entry.path}`);
  }
});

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

test("not_granted refuses missing entry, unknown label, own label, and remote: sender without posting anywhere", async () => {
  const workspace = createRouterWorkspace(peerRegistry({
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win", "unknown:other", "mac:alpha"],
      },
      vmproj: {
        channel_id: "vmproj-channel",
        type: "claude",
        transport: "router",
        path: "remote:vm-host:/srv/vmproj",
        agent_message_targets: ["win:beta-win"],
      },
    },
  }));
  writeProjectKey(workspace, "alpha", "alpha-key");
  writeProjectKey(workspace, "vmproj", "vmproj-key");
  await ensureWebhooks(workspace, ["alpha", "vmproj"]);
  await startRouter(workspace);

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const vmproj = await connectAgentProject(workspace, "vmproj", "vmproj-key");

  // 1. Missing exact entry on a known peer label.
  const noEntry = await alpha.request("agent_request", {
    target: "win:not-listed",
    text: "hello",
    idempotency_key: "ng-1",
  });
  assert.equal(noEntry.ok, false);
  assert.equal(noEntry.error.code, "not_granted");

  // 2. Unknown peer label even though listed in agent_message_targets.
  const unknownLabel = await alpha.request("agent_request", {
    target: "unknown:other",
    text: "hello",
    idempotency_key: "ng-2",
  });
  assert.equal(unknownLabel.ok, false);
  assert.equal(unknownLabel.error.code, "not_granted");

  // 3. Own machine label even though listed in agent_message_targets.
  const ownLabel = await alpha.request("agent_request", {
    target: "mac:alpha",
    text: "hello",
    idempotency_key: "ng-3",
  });
  assert.equal(ownLabel.ok, false);
  assert.equal(ownLabel.error.code, "not_granted");

  // 4. remote: project as sender even with exact peer entry.
  const remoteSender = await vmproj.request("agent_request", {
    target: "win:beta-win",
    text: "hello",
    idempotency_key: "ng-4",
  });
  assert.equal(remoteSender.ok, false);
  assert.equal(remoteSender.error.code, "not_granted");

  await fenceOwnerMessage(workspace, alpha, "alpha-channel", "fence-ng");
  assert.deepEqual(readState(workspace.stateDir).fixtures.discord.messages ?? [], []);
});

test("limits (text_too_long, request_rate_exceeded, open_requests_exceeded, depth_exceeded) refuse peer sends with nothing posted in Peer Channel", async () => {
  const workspace = createRouterWorkspace(peerRegistry({
    agent_message_limits: {
      max_characters: 20,
      open_requests: 1,
      requests_per_hour: 2,
      depth: 2,
    },
  }));
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  await startRouter(workspace);

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");

  // 1. text_too_long
  const tooLong = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "x".repeat(21),
    idempotency_key: "lim-long",
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error.code, "text_too_long");

  // 2. open_requests_exceeded (limit is 1)
  const firstOpen = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "first open",
    idempotency_key: "lim-open-1",
  });
  assert.equal(firstOpen.ok, true, JSON.stringify(firstOpen));
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? []).some((m) => m.channelId === PEER_CHANNEL_ID),
    () => "first peer post",
  );
  const secondOpen = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "second open",
    idempotency_key: "lim-open-2",
  });
  assert.equal(secondOpen.ok, false);
  assert.equal(secondOpen.error.code, "open_requests_exceeded");

  await fenceOwnerMessage(workspace, alpha, "alpha-channel", "fence-lim-1");
  const peerPostsAfterOpen = (readState(workspace.stateDir).fixtures.discord.messages ?? [])
    .filter((m) => m.channelId === PEER_CHANNEL_ID);
  assert.equal(peerPostsAfterOpen.length, 1);

  // 3. depth_exceeded and 4. request_rate_exceeded in a workspace with higher open_requests.
  const workspace2 = createRouterWorkspace(peerRegistry({
    agent_message_limits: {
      max_characters: 4000,
      open_requests: 5,
      requests_per_hour: 2,
      depth: 2,
    },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win", "gamma"],
      },
      gamma: {
        channel_id: "gamma-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["delta"],
      },
      delta: {
        channel_id: "delta-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
      },
    },
  }));
  writeProjectKey(workspace2, "alpha", "alpha-key");
  writeProjectKey(workspace2, "gamma", "gamma-key");
  writeProjectKey(workspace2, "delta", "delta-key");
  await ensureWebhooks(workspace2, ["alpha", "gamma", "delta"]);
  await startRouter(workspace2);

  const alpha2 = await connectAgentProject(workspace2, "alpha", "alpha-key");
  const gamma2 = await connectAgentProject(workspace2, "gamma", "gamma-key");
  const delta2 = await connectAgentProject(workspace2, "delta", "delta-key");

  // Build chain: alpha2 -> gamma2 (depth 1) -> delta2 (depth 2).
  const hop1 = await alpha2.request("agent_request", {
    target: "gamma",
    text: "hop 1",
    idempotency_key: "hop-1",
  });
  assert.equal(hop1.ok, true, JSON.stringify(hop1));
  assert.equal(hop1.result.depth, 1);

  const hop2 = await gamma2.request("agent_request", {
    target: "delta",
    text: "hop 2",
    idempotency_key: "hop-2",
  });
  assert.equal(hop2.ok, true, JSON.stringify(hop2));
  assert.equal(hop2.result.depth, 2);

  // delta2 -> win:beta-win would be depth 3 > 2 -> depth_exceeded, nothing posted in Peer Channel.
  const hop3 = await delta2.request("agent_request", {
    target: "win:beta-win",
    text: "hop 3 peer",
    idempotency_key: "hop-3",
  });
  assert.equal(hop3.ok, false);
  assert.equal(hop3.error.code, "depth_exceeded");

  // request_rate_exceeded: alpha2 already sent 1 (hop1), send 1 peer request (2nd), then 3rd is refused.
  const rate2 = await alpha2.request("agent_request", {
    target: "win:beta-win",
    text: "peer within rate",
    idempotency_key: "rate-2",
  });
  assert.equal(rate2.ok, true, JSON.stringify(rate2));
  await waitFor(
    () => (readState(workspace2.stateDir).fixtures.discord.messages ?? []).some((m) => m.channelId === PEER_CHANNEL_ID),
    () => "rate-2 peer post",
  );

  const rate3 = await alpha2.request("agent_request", {
    target: "win:beta-win",
    text: "peer over rate",
    idempotency_key: "rate-3",
  });
  assert.equal(rate3.ok, false);
  assert.equal(rate3.error.code, "request_rate_exceeded");

  await fenceOwnerMessage(workspace2, alpha2, "alpha-channel", "fence-lim-2");
  const peerPosts2 = (readState(workspace2.stateDir).fixtures.discord.messages ?? [])
    .filter((m) => m.channelId === PEER_CHANNEL_ID);
  assert.equal(peerPosts2.length, 1);
});

test("unlabelled target stays local even when a local project shares the peer project's name, and local exchanges work unchanged", async () => {
  const workspace = createRouterWorkspace(peerRegistry({
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win", "beta-win"],
      },
      "beta-win": {
        channel_id: "local-beta-win-channel",
        type: "codex",
        transport: "router",
      },
    },
  }));
  writeProjectKey(workspace, "alpha", "alpha-key");
  writeProjectKey(workspace, "beta-win", "beta-win-key");
  await ensureWebhooks(workspace, ["alpha", "beta-win"]);
  await startRouter(workspace);

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const localBeta = await connectAgentProject(workspace, "beta-win", "beta-win-key");

  const sent = await alpha.request("agent_request", {
    target: "beta-win",
    text: "Stay local please",
    idempotency_key: "local-same-name-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));

  const reqEvent = await waitFor(
    () => localBeta.events.find((e) => e.event === "agent_message" && e.kind === "request"),
    () => `local beta-win request: ${JSON.stringify(localBeta.events)}`,
  );
  assert.equal(reqEvent.request_id, sent.result.request_id);
  assert.equal(reqEvent.text, "Stay local please");

  const replied = await localBeta.request("agent_reply", {
    request_id: sent.result.request_id,
    text: "Handled locally",
    idempotency_key: "local-reply-1",
  });
  assert.equal(replied.ok, true, JSON.stringify(replied));

  const replyEvent = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "reply"),
    () => `alpha local reply: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(replyEvent.text, "Handled locally");

  await fenceOwnerMessage(workspace, alpha, "alpha-channel", "fence-local");
  const peerPosts = (readState(workspace.stateDir).fixtures.discord.messages ?? [])
    .filter((m) => m.channelId === PEER_CHANNEL_ID);
  assert.deepEqual(peerPosts, []);
});

test("retried peer send with the same idempotency key returns the same request ID and posts once", async () => {
  const workspace = createRouterWorkspace(peerRegistry());
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  await startRouter(workspace);

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const first = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Idempotent peer send",
    idempotency_key: "idem-peer-1",
  });
  assert.equal(first.ok, true, JSON.stringify(first));

  const second = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Idempotent peer send",
    idempotency_key: "idem-peer-1",
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.result.request_id, first.result.request_id);
  assert.equal(second.result.expires_at, first.result.expires_at);

  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? []).some((m) => m.channelId === PEER_CHANNEL_ID),
    () => "idempotent peer post",
  );
  await fenceOwnerMessage(workspace, alpha, "alpha-channel", "fence-idem");

  const msgs = readState(workspace.stateDir).fixtures.discord.messages ?? [];
  assert.equal(msgs.filter((m) => m.channelId === "alpha-channel" && m.webhookId).length, 1);
  assert.equal(msgs.filter((m) => m.channelId === PEER_CHANNEL_ID).length, 1);
});

test("Peer Channel refusal (404 missing channel, 403 missing permission) marks sender record ⚠️ and sends failed notice", async () => {
  for (const [label, status, body] of [
    ["missing channel", 404, { code: 10003, message: "Unknown Channel" }],
    ["missing permission", 403, { code: 50013, message: "Missing Permissions" }],
  ]) {
    const workspace = createRouterWorkspace(peerRegistry());
    writeProjectKey(workspace, "alpha", "alpha-key");
    await ensureWebhooks(workspace, ["alpha"]);
    await startRouter(workspace);
    updateState(workspace.stateDir, (state) => {
      state.fixtures.discord.restFailures = [
        { method: "POST", path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`, status, body },
      ];
    });

    const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
    const sent = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: `Trigger ${label}`,
      idempotency_key: `fail-${status}`,
    });
    assert.equal(sent.ok, true, `${label}: ${JSON.stringify(sent)}`);
    const requestId = sent.result.request_id;

    const notice = await waitFor(
      () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
      () => `${label} failed notice: ${JSON.stringify(alpha.events)}`,
    );
    assert.equal(notice.outcome, "failed");
    assert.deepEqual(notice.target, {
      project: "beta-win",
      provider: null,
      conversation_id: null,
      machine: "win",
    });
    assert.ok(notice.text.includes("beta-win @ win"), notice.text);
    assert.ok(notice.post && notice.post.channel_id === "alpha-channel", JSON.stringify(notice.post));

    const discord = readState(workspace.stateDir).fixtures.discord;
    const senderPost = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId);
    assert.ok(senderPost, `${label}: expected sender post`);
    assert.equal(notice.post.message_id, senderPost.id);
    assert.equal((discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID).length, 0);
    const warnMark = (discord.reactions ?? []).find(
      (r) => r.channelId === "alpha-channel" && r.messageId === senderPost.id && r.emoji === encodeURIComponent("⚠️"),
    );
    assert.ok(warnMark, `${label}: expected ⚠️ on sender record: ${JSON.stringify(discord.reactions)}`);
    assert.equal((discord.restFailureUses ?? []).length, 1);
  }
});

test("transient Peer Channel post failures are retried and post the request once", async () => {
  const workspace = createRouterWorkspace(peerRegistry());
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  await startRouter(workspace);
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.restFailures = [
      { method: "POST", path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`, status: 500, body: { message: "Internal Server Error" } },
      { method: "POST", path: `/api/v10/channels/${PEER_CHANNEL_ID}/messages`, status: 503, body: { message: "Service Unavailable" } },
    ];
  });

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Survive transient errors",
    idempotency_key: "transient-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const done = await waitFor(() => {
    const discord = readState(workspace.stateDir).fixtures.discord;
    const peerPosts = (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID);
    const senderPost = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId);
    const linked = (discord.webhookEdits ?? []).find((e) => senderPost && e.messageId === senderPost.id);
    if (peerPosts.length > 0 && linked) return { peerPosts, senderPost, linked, discord };
    return null;
  }, () => `retried peer post: ${JSON.stringify(readState(workspace.stateDir).fixtures.discord)}`);

  await fenceOwnerMessage(workspace, alpha, "alpha-channel", "fence-transient");
  const discord = readState(workspace.stateDir).fixtures.discord;
  const peerPosts = (discord.messages ?? []).filter((m) => m.channelId === PEER_CHANNEL_ID);
  assert.equal(peerPosts.length, 1);
  assert.equal((discord.restFailureUses ?? []).length, 2);
  const parsed = parsePeerPart1(peerPosts[0].content);
  assert.equal(parsed.envelope.id, requestId);
  assert.equal(parsed.body, "Survive transient errors");
  assert.ok(done.linked.content.includes(peerPosts[0].id));
  assert.deepEqual(alpha.events.filter((e) => e.event === "agent_message"), []);
  assert.deepEqual(discord.reactions ?? [], []);
});

test("unanswered peer request expires at its expiry instant with ⚠️ and expiry notice once", async () => {
  const workspace = createRouterWorkspace(peerRegistry());
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  await startRouter(workspace, { env: { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "400" } });

  const alpha = await connectAgentProject(workspace, "alpha", "alpha-key");
  const sent = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "Expire when unanswered",
    timeout_minutes: 1,
    idempotency_key: "expire-peer-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  const notice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `peer expiry notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(notice.outcome, "expired");
  assert.deepEqual(notice.target, {
    project: "beta-win",
    provider: null,
    conversation_id: null,
    machine: "win",
  });
  assert.ok(notice.text.includes("beta-win @ win"), notice.text);
  assert.ok(notice.post && notice.post.channel_id === "alpha-channel", JSON.stringify(notice.post));

  const ack = await alpha.request("agent_message_ack", { delivery_id: notice.delivery_id });
  assert.equal(ack.ok, true, JSON.stringify(ack));

  // Wait past another minute unit and fence to verify expiry happens only once.
  await new Promise((resolve) => setTimeout(resolve, 450));
  await fenceOwnerMessage(workspace, alpha, "alpha-channel", "fence-expire");

  const notices = alpha.events.filter((e) => e.event === "agent_message" && e.request_id === requestId);
  assert.equal(notices.length, 1);

  const discord = readState(workspace.stateDir).fixtures.discord;
  const senderPost = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId);
  assert.ok(senderPost);
  assert.equal(notice.post.message_id, senderPost.id);
  const warnMarks = (discord.reactions ?? []).filter(
    (r) => r.channelId === "alpha-channel" && r.messageId === senderPost.id && r.emoji === encodeURIComponent("⚠️"),
  );
  assert.equal(warnMarks.length, 1);

  const statusRes = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(statusRes.exitCode, 0, statusRes.stderr || statusRes.stdout);
  assert.deepEqual(JSON.parse(statusRes.stdout).agent_messages.open_requests, []);
});

test("router status and ccdm agent-messages log show open peer request; after Router restart ledger stays ok and request still expires", async () => {
  const workspace = createRouterWorkspace(peerRegistry());
  writeProjectKey(workspace, "alpha", "alpha-key");
  await ensureWebhooks(workspace, ["alpha"]);
  const router1 = await startRouter(workspace, { env: { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "2500" } });

  const alpha1 = await connectAgentProject(workspace, "alpha", "alpha-key");
  const sent = await alpha1.request("agent_request", {
    target: "win:beta-win",
    text: "Waiting across restart",
    timeout_minutes: 1,
    idempotency_key: "restart-peer-1",
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const requestId = sent.result.request_id;

  await waitFor(() => {
    const discord = readState(workspace.stateDir).fixtures.discord;
    const senderPost = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId);
    const peerPost = (discord.messages ?? []).find((m) => m.channelId === PEER_CHANNEL_ID);
    const linked = (discord.webhookEdits ?? []).find((e) => senderPost && e.messageId === senderPost.id);
    return senderPost && peerPost && linked;
  }, () => "open peer request published");

  // 1. router status (JSON and text) lists the request as open.
  const statusJsonRes = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(statusJsonRes.exitCode, 0, statusJsonRes.stderr || statusJsonRes.stdout);
  const statusJson = JSON.parse(statusJsonRes.stdout);
  assert.equal(statusJson.agent_messages.ledger.ok, true);
  assert.equal(statusJson.agent_messages.open_requests.length, 1);
  assert.equal(statusJson.agent_messages.open_requests[0].request_id, requestId);
  assert.deepEqual(statusJson.agent_messages.open_requests[0].to, {
    project: "beta-win",
    provider: null,
    conversation_id: null,
    machine: "win",
  });
  assert.equal(statusJson.agent_messages.open_requests[0].peer_state, "not seen");

  const statusTextRes = await runRouterCli(workspace, ["status"]);
  assert.equal(statusTextRes.exitCode, 0, statusTextRes.stderr || statusTextRes.stdout);
  assert.ok(statusTextRes.stdout.includes("agent messages: ledger ok"), statusTextRes.stdout);
  assert.ok(statusTextRes.stdout.includes("open agent requests: 1"), statusTextRes.stdout);
  assert.ok(statusTextRes.stdout.includes(`${requestId} from=alpha to=win:beta-win`), statusTextRes.stdout);
  assert.ok(statusTextRes.stdout.includes("peer_state=not seen"), statusTextRes.stdout);

  // 2. scripts/ccdm agent-messages log prints the exchange (text and JSON).
  const logTextRes = await runScript(workspace, "scripts/ccdm", {
    args: ["agent-messages", "log", "--text"],
    env: { CCDM_ROUTER_STATE_DIR: workspace.routerStateDir },
    timeoutMs: 20000,
  });
  assert.equal(logTextRes.exitCode, 0, `${logTextRes.stderr}\n${logTextRes.stdout}`);
  assert.equal(logTextRes.stderr.trim(), "", logTextRes.stderr);
  assert.ok(logTextRes.stdout.includes(requestId), logTextRes.stdout);
  assert.ok(logTextRes.stdout.includes("alpha -> beta-win @ win"), logTextRes.stdout);
  assert.ok(logTextRes.stdout.includes("open"), logTextRes.stdout);
  assert.ok(logTextRes.stdout.includes("peer_state=not seen"), logTextRes.stdout);
  assert.ok(logTextRes.stdout.includes("Waiting across restart"), logTextRes.stdout);

  const logJsonRes = await runScript(workspace, "scripts/ccdm", {
    args: ["agent-messages", "log", "--json", "--text"],
    env: { CCDM_ROUTER_STATE_DIR: workspace.routerStateDir },
    timeoutMs: 20000,
  });
  assert.equal(logJsonRes.exitCode, 0, `${logJsonRes.stderr}\n${logJsonRes.stdout}`);
  const logEntries = JSON.parse(logJsonRes.stdout);
  assert.equal(logEntries.length, 1);
  assert.equal(logEntries[0].request_id, requestId);
  assert.equal(logEntries[0].to.machine, "win");
  assert.equal(logEntries[0].to.project, "beta-win");
  assert.equal(logEntries[0].outcome, "open");
  assert.equal(logEntries[0].peer_state, "not seen");
  assert.equal(logEntries[0].text, "Waiting across restart");

  // 3. Restart the Router: ledger stays ok and the request still expires.
  await router1.stop();
  await startRouter(workspace, { env: { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "2500" } });

  const afterRestartStatus = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(afterRestartStatus.exitCode, 0, afterRestartStatus.stderr || afterRestartStatus.stdout);
  const afterRestartJson = JSON.parse(afterRestartStatus.stdout);
  assert.equal(afterRestartJson.agent_messages.ledger.ok, true);

  // Reconnect the sender's same launch key and observe the expiry notice.
  const alpha2 = await connectAgentProject(workspace, "alpha", "alpha-key");
  const expiredNotice = await waitFor(
    () => alpha2.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === requestId),
    () => `post-restart peer expiry notice: ${JSON.stringify(alpha2.events)}`,
    10000,
  );
  assert.equal(expiredNotice.outcome, "expired");

  const discord = readState(workspace.stateDir).fixtures.discord;
  const senderPost = (discord.messages ?? []).find((m) => m.channelId === "alpha-channel" && m.webhookId);
  assert.ok(
    (discord.reactions ?? []).some(
      (r) => r.channelId === "alpha-channel" && r.messageId === senderPost.id && r.emoji === encodeURIComponent("⚠️"),
    ),
    `expected ⚠️ after restart expiry: ${JSON.stringify(discord.reactions)}`,
  );

  const postExpiryLog = await runScript(workspace, "scripts/ccdm", {
    args: ["agent-messages", "log", "--json"],
    env: { CCDM_ROUTER_STATE_DIR: workspace.routerStateDir },
    timeoutMs: 20000,
  });
  assert.equal(postExpiryLog.exitCode, 0, `${postExpiryLog.stderr}\n${postExpiryLog.stdout}`);
  const postExpiryEntries = JSON.parse(postExpiryLog.stdout);
  assert.equal(postExpiryEntries.length, 1);
  assert.equal(postExpiryEntries[0].outcome, "expired");
});
