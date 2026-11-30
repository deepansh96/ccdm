import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import { replaceFile } from "./support/platform.js";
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
import { readState } from "./support/state.js";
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
} = {}) {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { win: { bot_user_id: WIN_BOT_ID } },
    projects: macProjects,
    ...macExtra,
  }, { token: MAC_TOKEN, botUser: { id: MAC_BOT_ID, username: "mac-bot" } });

  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "win" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { mac: { bot_user_id: MAC_BOT_ID } },
    projects: winProjects,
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
  assert.equal(hello.type, "hello_ok", JSON.stringify(hello));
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

function readRegistry(workspace) {
  return JSON.parse(fs.readFileSync(path.join(workspace.repoDir, "registry.json"), "utf8"));
}

async function afterReload(router, change) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const reloads = () => router.stdout.split("registry reloaded").length - 1;
  const before = reloads();
  await change();
  await waitFor(() => reloads() > before, () => `registry reload:\n${router.stdout}\n${router.stderr}`);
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

function peerChannelEnvelopes(workspace) {
  const messages = readState(workspace.stateDir).fixtures.discord.messages ?? [];
  const results = [];
  for (const msg of messages) {
    if (msg.channelId !== PEER_CHANNEL_ID) continue;
    const lines = String(msg.content ?? "").split("\n");
    if (lines.length < 3) continue;
    try {
      const envelope = JSON.parse(lines[1]);
      if (envelope && typeof envelope === "object") {
        results.push({ message: msg, envelope });
      }
    } catch {
      // Continuation part or non-envelope line.
    }
  }
  return results;
}

function peerChannelMessages(workspace) {
  return (readState(workspace.stateDir).fixtures.discord.messages ?? [])
    .filter((msg) => msg.channelId === PEER_CHANNEL_ID);
}

test("cross-machine chain stops at default depth 3, envelopes carry depth 1, 2, 3, and answering resets depth to 1", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
      },
      gamma: {
        channel_id: "gamma-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:delta-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["mac:gamma"],
        agent_message_accepts: ["mac:alpha"],
      },
      "delta-win": {
        channel_id: "delta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["mac:alpha"],
        agent_message_accepts: ["mac:gamma"],
      },
    },
  });

  for (const project of ["alpha", "gamma"]) writeProjectKey(workspaceA, project, `${project}-key`);
  for (const project of ["beta-win", "delta-win"]) writeProjectKey(workspaceB, project, `${project}-key`);
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win", "delta-win"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const deltaWin = await connectAgentProject(workspaceB, "delta-win", "delta-win-key");

  // Hop 1: alpha on A -> beta-win on B (depth 1).
  const hop1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "hop 1 from alpha",
    idempotency_key: "chain-hop-1",
  });
  assert.equal(hop1.ok, true, JSON.stringify(hop1));
  assert.equal(hop1.result.depth, 1);
  const req1Id = hop1.result.request_id;

  const hop1Delivered = await waitFor(
    () => betaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req1Id),
    () => `beta-win hop 1 delivery: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(hop1Delivered.from.machine, "mac");
  assert.equal(hop1Delivered.from.project, "alpha");

  // Hop 2: beta-win on B -> gamma on A (depth 2).
  const hop2 = await betaWin.request("agent_request", {
    target: "mac:gamma",
    text: "hop 2 from beta-win",
    idempotency_key: "chain-hop-2",
  });
  assert.equal(hop2.ok, true, JSON.stringify(hop2));
  assert.equal(hop2.result.depth, 2);
  const req2Id = hop2.result.request_id;

  await waitFor(
    () => gamma.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req2Id),
    () => `gamma hop 2 delivery: ${JSON.stringify(gamma.events)}`,
  );

  // Hop 3: gamma on A -> delta-win on B (depth 3).
  const hop3 = await gamma.request("agent_request", {
    target: "win:delta-win",
    text: "hop 3 from gamma",
    idempotency_key: "chain-hop-3",
  });
  assert.equal(hop3.ok, true, JSON.stringify(hop3));
  assert.equal(hop3.result.depth, 3);
  const req3Id = hop3.result.request_id;

  await waitFor(
    () => deltaWin.events.find((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req3Id),
    () => `delta-win hop 3 delivery: ${JSON.stringify(deltaWin.events)}`,
  );

  // Envelopes in the Peer Channel carry depth 1, 2, and 3.
  const envelopes = peerChannelEnvelopes(workspaceA).filter((item) => item.envelope.kind === "request");
  const byId = new Map(envelopes.map((item) => [item.envelope.id, item.envelope]));
  assert.equal(byId.get(req1Id)?.depth, 1, JSON.stringify(envelopes));
  assert.equal(byId.get(req2Id)?.depth, 2, JSON.stringify(envelopes));
  assert.equal(byId.get(req3Id)?.depth, 3, JSON.stringify(envelopes));

  const peerCountBeforeBlocked = peerChannelMessages(workspaceA).length;
  const totalCountBeforeBlocked = (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length;

  // Hop 4: delta-win on B -> alpha on A is refused at once with depth_exceeded and posts nothing.
  const hop4 = await deltaWin.request("agent_request", {
    target: "mac:alpha",
    text: "hop 4 should be refused",
    idempotency_key: "chain-hop-4",
  });
  assert.equal(hop4.ok, false, JSON.stringify(hop4));
  assert.equal(hop4.error.code, "depth_exceeded");
  assert.match(hop4.error.message, /depth/);
  assert.match(hop4.error.message, /\b3\b/);

  await fenceOwnerMessage(workspaceB, deltaWin, "delta-win-channel", "fence-after-depth-4");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBeforeBlocked);
  assert.equal((readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length, totalCountBeforeBlocked);

  // Answering the first request of the chain lets its target (beta-win) start again at depth 1.
  const reply1 = await betaWin.request("agent_reply", {
    request_id: req1Id,
    text: "answer to hop 1",
    idempotency_key: "chain-reply-1",
  });
  assert.equal(reply1.ok, true, JSON.stringify(reply1));

  const fresh = await betaWin.request("agent_request", {
    target: "mac:gamma",
    text: "fresh request after answering hop 1",
    idempotency_key: "chain-fresh-1",
  });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.result.depth, 1);
  const freshId = fresh.result.request_id;

  await waitFor(
    () => peerChannelEnvelopes(workspaceA).some((item) => item.envelope.kind === "request" && item.envelope.id === freshId),
    () => `fresh envelope for ${freshId}: ${JSON.stringify(peerChannelEnvelopes(workspaceA))}`,
  );
  const freshEnvelope = peerChannelEnvelopes(workspaceA)
    .find((item) => item.envelope.kind === "request" && item.envelope.id === freshId)?.envelope;
  assert.equal(freshEnvelope?.depth, 1);
});

test("mixed local and peer chains stop at default depth 3", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["local-a", "win:beta-win"],
      },
      "local-a": {
        channel_id: "local-a-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
      },
      gamma: {
        channel_id: "gamma-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
        agent_message_accepts: ["win:local-b"],
      },
    },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["local-b"],
        agent_message_accepts: ["mac:alpha", "mac:local-a"],
      },
      "local-b": {
        channel_id: "local-b-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["mac:gamma", "beta-win"],
      },
    },
  });

  for (const project of ["alpha", "local-a", "gamma"]) writeProjectKey(workspaceA, project, `${project}-key`);
  for (const project of ["beta-win", "local-b"]) writeProjectKey(workspaceB, project, `${project}-key`);
  await ensureWebhooks(workspaceA, ["alpha", "local-a", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win", "local-b"]);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const localA = await connectAgentProject(workspaceA, "local-a", "local-a-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  const localB = await connectAgentProject(workspaceB, "local-b", "local-b-key");

  // Mixed chain 1: local (alpha -> local-a, depth 1) -> peer (local-a -> win:beta-win, depth 2) -> local (beta-win -> local-b, depth 3).
  const r1 = await alpha.request("agent_request", {
    target: "local-a",
    text: "local hop 1",
    idempotency_key: "mix1-1",
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.result.depth, 1);
  await waitFor(
    () => localA.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === r1.result.request_id),
    () => `local-a delivery: ${JSON.stringify(localA.events)}`,
  );

  const r2 = await localA.request("agent_request", {
    target: "win:beta-win",
    text: "peer hop 2",
    idempotency_key: "mix1-2",
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.result.depth, 2);
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === r2.result.request_id),
    () => `beta-win delivery: ${JSON.stringify(betaWin.events)}`,
  );
  const hop2Env = peerChannelEnvelopes(workspaceA)
    .find((item) => item.envelope.kind === "request" && item.envelope.id === r2.result.request_id)?.envelope;
  assert.equal(hop2Env?.depth, 2);

  const r3 = await betaWin.request("agent_request", {
    target: "local-b",
    text: "local hop 3",
    idempotency_key: "mix1-3",
  });
  assert.equal(r3.ok, true, JSON.stringify(r3));
  assert.equal(r3.result.depth, 3);
  await waitFor(
    () => localB.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === r3.result.request_id),
    () => `local-b delivery: ${JSON.stringify(localB.events)}`,
  );

  const peerCountBefore = peerChannelMessages(workspaceA).length;
  const blockedPeer = await localB.request("agent_request", {
    target: "mac:gamma",
    text: "peer hop 4 blocked",
    idempotency_key: "mix1-4-peer",
  });
  assert.equal(blockedPeer.ok, false, JSON.stringify(blockedPeer));
  assert.equal(blockedPeer.error.code, "depth_exceeded");
  assert.match(blockedPeer.error.message, /\b3\b/);

  const blockedLocal = await localB.request("agent_request", {
    target: "beta-win",
    text: "local hop 4 blocked",
    idempotency_key: "mix1-4-local",
  });
  assert.equal(blockedLocal.ok, false, JSON.stringify(blockedLocal));
  assert.equal(blockedLocal.error.code, "depth_exceeded");
  assert.match(blockedLocal.error.message, /\b3\b/);

  await fenceOwnerMessage(workspaceB, localB, "local-b-channel", "fence-after-mix1-blocked");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBefore);

  // Close mix 1 on B so we can verify peer -> local -> peer -> blocked on A.
  assert.equal((await localB.request("agent_reply", { request_id: r3.result.request_id, text: "done 3", idempotency_key: "mix1-rep-3" })).ok, true);
  assert.equal((await betaWin.request("agent_reply", { request_id: r2.result.request_id, text: "done 2", idempotency_key: "mix1-rep-2" })).ok, true);

  // Mixed chain 2: peer (alpha -> win:beta-win, depth 1) -> local (beta-win -> local-b, depth 2) -> peer (local-b -> mac:gamma, depth 3).
  const p1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "peer hop 1",
    idempotency_key: "mix2-1",
  });
  assert.equal(p1.ok, true, JSON.stringify(p1));
  assert.equal(p1.result.depth, 1);
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === p1.result.request_id),
    () => `beta-win mix2 delivery: ${JSON.stringify(betaWin.events)}`,
  );

  const p2 = await betaWin.request("agent_request", {
    target: "local-b",
    text: "local hop 2",
    idempotency_key: "mix2-2",
  });
  assert.equal(p2.ok, true, JSON.stringify(p2));
  assert.equal(p2.result.depth, 2);
  await waitFor(
    () => localB.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === p2.result.request_id),
    () => `local-b mix2 delivery: ${JSON.stringify(localB.events)}`,
  );

  const p3 = await localB.request("agent_request", {
    target: "mac:gamma",
    text: "peer hop 3",
    idempotency_key: "mix2-3",
  });
  assert.equal(p3.ok, true, JSON.stringify(p3));
  assert.equal(p3.result.depth, 3);
  await waitFor(
    () => gamma.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === p3.result.request_id),
    () => `gamma mix2 delivery: ${JSON.stringify(gamma.events)}`,
  );
  const p3Env = peerChannelEnvelopes(workspaceA)
    .find((item) => item.envelope.kind === "request" && item.envelope.id === p3.result.request_id)?.envelope;
  assert.equal(p3Env?.depth, 3);

  const peerCountBeforeMix2Blocked = peerChannelMessages(workspaceA).length;
  const p4 = await gamma.request("agent_request", {
    target: "win:beta-win",
    text: "peer hop 4 blocked on A",
    idempotency_key: "mix2-4",
  });
  assert.equal(p4.ok, false, JSON.stringify(p4));
  assert.equal(p4.error.code, "depth_exceeded");
  assert.match(p4.error.message, /\b3\b/);

  await fenceOwnerMessage(workspaceA, gamma, "gamma-channel", "fence-after-mix2-blocked");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBeforeMix2Blocked);
});

test("peer sends share requests_per_hour with local sends and succeed again after the rate window slides", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["local-a", "win:beta-win"],
      },
      "local-a": {
        channel_id: "local-a-channel",
        type: "claude",
        transport: "router",
      },
    },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
    },
    macExtra: {
      agent_message_limits: { requests_per_hour: 3, open_requests: 10, depth: 3, max_characters: 4000 },
    },
  });

  for (const project of ["alpha", "local-a"]) writeProjectKey(workspaceA, project, `${project}-key`);
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "local-a"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const windowMs = 1500;
  await startRouter(workspaceA, {
    env: { CCDM_ROUTER_AGENT_MESSAGE_RATE_WINDOW_MS: String(windowMs) },
  });
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const localA = await connectAgentProject(workspaceA, "local-a", "local-a-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // 1 local send + 2 peer sends fill the shared requests_per_hour limit of 3.
  const firstAt = Date.now();
  const s1 = await alpha.request("agent_request", {
    target: "local-a",
    text: "rate local 1",
    idempotency_key: "rate-1",
  });
  assert.equal(s1.ok, true, JSON.stringify(s1));

  const s2 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "rate peer 2",
    idempotency_key: "rate-2",
  });
  assert.equal(s2.ok, true, JSON.stringify(s2));

  const s3 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "rate peer 3",
    idempotency_key: "rate-3",
  });
  assert.equal(s3.ok, true, JSON.stringify(s3));

  await waitFor(
    () => localA.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === s1.result.request_id)
      && betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === s2.result.request_id)
      && betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === s3.result.request_id),
    () => `expected initial 3 requests delivered`,
  );

  const peerCountBefore = peerChannelMessages(workspaceA).length;
  const totalCountBefore = (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length;

  // 4th send (peer) is refused with request_rate_exceeded and posts nothing.
  const overPeer = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "rate peer 4 over limit",
    idempotency_key: "rate-4-peer",
  });
  assert.equal(overPeer.ok, false, JSON.stringify(overPeer));
  assert.equal(overPeer.error.code, "request_rate_exceeded");
  assert.match(overPeer.error.message, /requests_per_hour/);
  assert.match(overPeer.error.message, /\b3\b/);

  // Local send is also refused because peer sends counted toward the same project counter.
  const overLocal = await alpha.request("agent_request", {
    target: "local-a",
    text: "rate local 4 over limit",
    idempotency_key: "rate-4-local",
  });
  assert.equal(overLocal.ok, false, JSON.stringify(overLocal));
  assert.equal(overLocal.error.code, "request_rate_exceeded");
  assert.match(overLocal.error.message, /requests_per_hour/);
  assert.match(overLocal.error.message, /\b3\b/);

  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-after-rate-refusals");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBefore);
  assert.equal((readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length, totalCountBefore);

  // After the sliding window passes, a peer send succeeds again.
  const remainingMs = firstAt + windowMs + 150 - Date.now();
  if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, remainingMs));

  const afterWindow = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "rate peer after window",
    idempotency_key: "rate-5-after-window",
  });
  assert.equal(afterWindow.ok, true, JSON.stringify(afterWindow));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === afterWindow.result.request_id),
    () => `beta-win after-window delivery: ${JSON.stringify(betaWin.events)}`,
  );
});

test("open peer requests share open_requests with local ones and free a slot after reply, refusal mark, and expiry", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["local-a", "win:beta-win", "win:no-accept"],
      },
      "local-a": {
        channel_id: "local-a-channel",
        type: "claude",
        transport: "router",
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
    },
    macExtra: {
      agent_message_limits: { open_requests: 2, requests_per_hour: 20, depth: 3, max_characters: 4000 },
    },
  });

  for (const project of ["alpha", "local-a"]) writeProjectKey(workspaceA, project, `${project}-key`);
  for (const project of ["beta-win", "no-accept"]) writeProjectKey(workspaceB, project, `${project}-key`);
  await ensureWebhooks(workspaceA, ["alpha", "local-a"]);
  await ensureWebhooks(workspaceB, ["beta-win", "no-accept"]);

  const timerEnv = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: "500",
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "50",
  };
  await startRouter(workspaceA, { env: timerEnv });
  await startRouter(workspaceB, { env: timerEnv });

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const localA = await connectAgentProject(workspaceA, "local-a", "local-a-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");
  await connectAgentProject(workspaceB, "no-accept", "no-accept-key");

  // 1 open local request + 1 open peer request fill open_requests = 2.
  const openLocal = await alpha.request("agent_request", {
    target: "local-a",
    text: "open local slot 1",
    timeout_minutes: 60,
    idempotency_key: "open-local-1",
  });
  assert.equal(openLocal.ok, true, JSON.stringify(openLocal));

  const openPeerReply = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "open peer slot 2 (to be answered)",
    timeout_minutes: 60,
    idempotency_key: "open-peer-reply",
  });
  assert.equal(openPeerReply.ok, true, JSON.stringify(openPeerReply));

  await waitFor(
    () => localA.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === openLocal.result.request_id)
      && betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === openPeerReply.result.request_id),
    () => `expected both open requests delivered`,
  );

  const peerCountBefore = peerChannelMessages(workspaceA).length;
  const blockedPeer1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "over open limit peer",
    idempotency_key: "open-blocked-peer-1",
  });
  assert.equal(blockedPeer1.ok, false, JSON.stringify(blockedPeer1));
  assert.equal(blockedPeer1.error.code, "open_requests_exceeded");
  assert.match(blockedPeer1.error.message, /open_requests/);
  assert.match(blockedPeer1.error.message, /\b2\b/);

  const blockedLocal1 = await alpha.request("agent_request", {
    target: "local-a",
    text: "over open limit local",
    idempotency_key: "open-blocked-local-1",
  });
  assert.equal(blockedLocal1.ok, false, JSON.stringify(blockedLocal1));
  assert.equal(blockedLocal1.error.code, "open_requests_exceeded");
  assert.match(blockedLocal1.error.message, /\b2\b/);

  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-after-open-blocked-1");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBefore);

  // 1. Slot freed after a reply.
  const rep = await betaWin.request("agent_reply", {
    request_id: openPeerReply.result.request_id,
    text: "answering slot 2",
    idempotency_key: "open-peer-reply-ans",
  });
  assert.equal(rep.ok, true, JSON.stringify(rep));
  await waitFor(
    () => alpha.events.some((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === openPeerReply.result.request_id),
    () => `alpha reply event: ${JSON.stringify(alpha.events)}`,
  );

  // Send a peer request to win:no-accept (refills slot 2, will be refused by B with 🚫).
  const openPeerRefused = await alpha.request("agent_request", {
    target: "win:no-accept",
    text: "open peer slot 2 (to be refused)",
    timeout_minutes: 60,
    idempotency_key: "open-peer-refused",
  });
  assert.equal(openPeerRefused.ok, true, JSON.stringify(openPeerRefused));

  // 2. Slot freed after a refusal mark from B (🚫 not_accepted -> failed notice on A).
  const refusalNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === openPeerRefused.result.request_id),
    () => `alpha refusal notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(refusalNotice.outcome, "failed");
  assert.equal(refusalNotice.code, "not_accepted");

  // Send a short-timeout peer request (refills slot 2, will expire unanswered).
  const openPeerExpire = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "open peer slot 2 (to expire)",
    timeout_minutes: 1,
    idempotency_key: "open-peer-expire",
  });
  assert.equal(openPeerExpire.ok, true, JSON.stringify(openPeerExpire));

  // While that request is open, slot 2 is occupied again.
  const blockedWhileWaitingExpiry = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "over open limit before expiry",
    idempotency_key: "open-blocked-before-expiry",
  });
  assert.equal(blockedWhileWaitingExpiry.ok, false, JSON.stringify(blockedWhileWaitingExpiry));
  assert.equal(blockedWhileWaitingExpiry.error.code, "open_requests_exceeded");

  // 3. Slot freed after expiry.
  const expiryNotice = await waitFor(
    () => alpha.events.find((e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === openPeerExpire.result.request_id),
    () => `alpha expiry notice: ${JSON.stringify(alpha.events)}`,
  );
  assert.equal(expiryNotice.outcome, "expired");

  const afterExpiry = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "slot 2 free again after expiry",
    timeout_minutes: 60,
    idempotency_key: "open-peer-after-expiry",
  });
  assert.equal(afterExpiry.ok, true, JSON.stringify(afterExpiry));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === afterExpiry.result.request_id),
    () => `beta-win after-expiry delivery: ${JSON.stringify(betaWin.events)}`,
  );
});

test("sending machine max_characters refuses overlong peer sends without posting and labelled-target check order returns the earlier code", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["mac:alpha"],
        agent_message_accepts: ["mac:alpha"],
      },
      "ungranted-win": {
        channel_id: "ungranted-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
    },
    macExtra: {
      agent_message_limits: { max_characters: 20, requests_per_hour: 1, open_requests: 1, depth: 2 },
    },
  });

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  for (const project of ["beta-win", "ungranted-win"]) writeProjectKey(workspaceB, project, `${project}-key`);
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceB, ["beta-win", "ungranted-win"]);

  const routerA = await startRouter(workspaceA, {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" },
  });
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // Over sending machine's max_characters (20) -> text_too_long, posting nothing on A or Peer Channel.
  const tooLong = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "a".repeat(21),
    idempotency_key: "len-peer-21",
  });
  assert.equal(tooLong.ok, false, JSON.stringify(tooLong));
  assert.equal(tooLong.error.code, "text_too_long");
  assert.match(tooLong.error.message, /max_characters/);
  assert.match(tooLong.error.message, /\b20\b/);

  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-after-peer-too-long");
  assert.equal(peerChannelMessages(workspaceA).length, 0);
  assert.equal((readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length, 0);

  // Exact 20-char peer send succeeds (and occupies alpha's 1/1 rate and 1/1 open_requests slots).
  const exact20 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "b".repeat(20),
    idempotency_key: "len-peer-20",
  });
  assert.equal(exact20.ok, true, JSON.stringify(exact20));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === exact20.result.request_id),
    () => `beta-win exact 20 delivery: ${JSON.stringify(betaWin.events)}`,
  );

  // Send an inbound peer request from beta-win to alpha so alpha holds an open depth-1 request (next depth would be 2).
  const holdDepth1 = await betaWin.request("agent_request", {
    target: "mac:alpha",
    text: "hold depth 1",
    idempotency_key: "ord-hold-depth-1",
  });
  assert.equal(holdDepth1.ok, true, JSON.stringify(holdDepth1));
  await waitFor(
    () => alpha.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === holdDepth1.result.request_id),
    () => `alpha inbound depth-1 delivery: ${JSON.stringify(alpha.events)}`,
  );

  const setLimitsA = async (limits) => {
    await afterReload(routerA, () => {
      const next = readRegistry(workspaceA);
      next.agent_message_limits = limits;
      replaceFile(path.join(workspaceA.repoDir, "registry.json"), `${JSON.stringify(next, null, 2)}\n`);
    });
  };

  // Lower depth to 1 so alpha simultaneously violates rate (1/1), open_requests (1/1), and depth (next 2 > 1).
  await setLimitsA({ max_characters: 20, requests_per_hour: 1, open_requests: 1, depth: 1 });
  const peerCountBefore = peerChannelMessages(workspaceA).length;
  const totalCountBefore = (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length;

  // 1. invalid_args beats not_granted, text_too_long, request_rate_exceeded, open_requests_exceeded, depth_exceeded.
  const rInvalidTimeout = await alpha.request("agent_request", {
    target: "win:ungranted-win",
    text: "x".repeat(21),
    timeout_minutes: 0,
    idempotency_key: "ord-peer-1a",
  });
  assert.equal(rInvalidTimeout.ok, false);
  assert.equal(rInvalidTimeout.error.code, "invalid_args");

  const rInvalidEmpty = await alpha.request("agent_request", {
    target: "win:ungranted-win",
    text: "   ",
    idempotency_key: "ord-peer-1b",
  });
  assert.equal(rInvalidEmpty.ok, false);
  assert.equal(rInvalidEmpty.error.code, "invalid_args");

  // 2. not_granted beats text_too_long, request_rate_exceeded, open_requests_exceeded, depth_exceeded.
  const rNotGranted = await alpha.request("agent_request", {
    target: "win:ungranted-win",
    text: "x".repeat(21),
    idempotency_key: "ord-peer-2a",
  });
  assert.equal(rNotGranted.ok, false);
  assert.equal(rNotGranted.error.code, "not_granted");

  const rUnknownPeer = await alpha.request("agent_request", {
    target: "other:beta-win",
    text: "x".repeat(21),
    idempotency_key: "ord-peer-2b",
  });
  assert.equal(rUnknownPeer.ok, false);
  assert.equal(rUnknownPeer.error.code, "not_granted");

  const rOwnLabel = await alpha.request("agent_request", {
    target: "mac:alpha",
    text: "x".repeat(21),
    idempotency_key: "ord-peer-2c",
  });
  assert.equal(rOwnLabel.ok, false);
  assert.equal(rOwnLabel.error.code, "not_granted");

  // 3. text_too_long beats request_rate_exceeded, open_requests_exceeded, depth_exceeded.
  const rTooLong = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "x".repeat(21),
    idempotency_key: "ord-peer-3",
  });
  assert.equal(rTooLong.ok, false);
  assert.equal(rTooLong.error.code, "text_too_long");

  // 4. request_rate_exceeded beats open_requests_exceeded, depth_exceeded.
  const rRate = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "short",
    idempotency_key: "ord-peer-4",
  });
  assert.equal(rRate.ok, false);
  assert.equal(rRate.error.code, "request_rate_exceeded");

  // 5. Raise rate limit -> open_requests_exceeded beats depth_exceeded.
  await setLimitsA({ max_characters: 20, requests_per_hour: 10, open_requests: 1, depth: 1 });
  const rOpen = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "short",
    idempotency_key: "ord-peer-5",
  });
  assert.equal(rOpen.ok, false);
  assert.equal(rOpen.error.code, "open_requests_exceeded");

  // 6. Raise open_requests -> depth_exceeded fires.
  await setLimitsA({ max_characters: 20, requests_per_hour: 10, open_requests: 5, depth: 1 });
  const rDepth = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "short",
    idempotency_key: "ord-peer-6",
  });
  assert.equal(rDepth.ok, false);
  assert.equal(rDepth.error.code, "depth_exceeded");

  // None of those refusals posted anything to Discord.
  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-after-peer-check-order");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBefore);
  assert.equal((readState(workspaceA.stateDir).fixtures.discord.messages ?? []).length, totalCountBefore);
});

test("B takes more inbound peer requests than its own rate and open limits, and hot-reloaded agent_message_limits apply to the next peer send", async () => {
  const { workspaceA, workspaceB } = createMacAndWinWorkspaces({
    macProjects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win"],
      },
      gamma: {
        channel_id: "gamma-channel",
        type: "claude",
        transport: "router",
        agent_message_accepts: ["win:beta-win"],
      },
    },
    winProjects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["mac:gamma"],
        agent_message_accepts: ["mac:alpha"],
      },
    },
    macExtra: {
      agent_message_limits: { max_characters: 30, requests_per_hour: 20, open_requests: 10, depth: 3 },
    },
    winExtra: {
      agent_message_limits: { max_characters: 4000, requests_per_hour: 1, open_requests: 1, depth: 3 },
    },
  });

  for (const project of ["alpha", "gamma"]) writeProjectKey(workspaceA, project, `${project}-key`);
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "gamma"]);
  await ensureWebhooks(workspaceB, ["beta-win"]);

  const routerA = await startRouter(workspaceA, {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" },
  });
  await startRouter(workspaceB);

  const alpha = await connectAgentProject(workspaceA, "alpha", "alpha-key");
  const gamma = await connectAgentProject(workspaceA, "gamma", "gamma-key");
  const betaWin = await connectAgentProject(workspaceB, "beta-win", "beta-win-key");

  // B's own limits allow only requests_per_hour=1 and open_requests=1, yet B accepts 3 concurrent inbound peer requests.
  const inboundIds = [];
  for (let i = 1; i <= 3; i += 1) {
    const res = await alpha.request("agent_request", {
      target: "win:beta-win",
      text: `inbound ${i}`,
      idempotency_key: `b-inbound-${i}`,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    inboundIds.push(res.result.request_id);
  }

  for (const reqId of inboundIds) {
    await waitFor(
      () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === reqId),
      () => `beta-win delivery for ${reqId}: ${JSON.stringify(betaWin.events)}`,
    );
  }

  // All 3 inbound peer requests carry 📥 from B's bot and none failed.
  await waitFor(
    () => {
      const discord = readState(workspaceA.stateDir).fixtures.discord;
      const envelopes = peerChannelEnvelopes(workspaceA)
        .filter((item) => item.envelope.kind === "request" && inboundIds.includes(item.envelope.id));
      if (envelopes.length < 3) return false;
      return envelopes.every((item) => (discord.reactions ?? []).some(
        (r) => r.messageId === item.message.id
          && r.authorization === `Bot ${WIN_TOKEN}`
          && decodeURIComponent(r.emoji) === "📥",
      ));
    },
    () => `expected 3 📥 marks from B: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.reactions)}`,
  );

  // Taking those 3 inbound requests did NOT consume beta-win's own sending quota: its 1st send succeeds, 2nd hits rate limit 1.
  const bOwn1 = await betaWin.request("agent_request", {
    target: "mac:gamma",
    text: "b own send 1",
    idempotency_key: "b-own-1",
  });
  assert.equal(bOwn1.ok, true, JSON.stringify(bOwn1));
  assert.equal(bOwn1.result.depth, 2);
  await waitFor(
    () => gamma.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === bOwn1.result.request_id),
    () => `gamma delivery for b own send 1: ${JSON.stringify(gamma.events)}`,
  );

  const bOwn2 = await betaWin.request("agent_request", {
    target: "mac:gamma",
    text: "b own send 2 blocked",
    idempotency_key: "b-own-2",
  });
  assert.equal(bOwn2.ok, false, JSON.stringify(bOwn2));
  assert.equal(bOwn2.error.code, "request_rate_exceeded");
  assert.match(bOwn2.error.message, /requests_per_hour/);
  assert.match(bOwn2.error.message, /\b1\b/);

  // Even with beta-win's own rate and open_requests exhausted, B still takes another inbound peer request for it.
  const inbound4 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "inbound 4 while b full",
    idempotency_key: "b-inbound-4",
  });
  assert.equal(inbound4.ok, true, JSON.stringify(inbound4));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === inbound4.result.request_id),
    () => `beta-win delivery for inbound 4: ${JSON.stringify(betaWin.events)}`,
  );

  // Hot-reload agent_message_limits on A with no restart: before change, 25 chars succeeds (limit 30).
  const beforeChange = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "c".repeat(25),
    idempotency_key: "hot-before-25",
  });
  assert.equal(beforeChange.ok, true, JSON.stringify(beforeChange));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === beforeChange.result.request_id),
    () => `beta-win delivery for 25-char request: ${JSON.stringify(betaWin.events)}`,
  );

  // Lower max_characters to 15 with no restart.
  await afterReload(routerA, () => {
    const next = readRegistry(workspaceA);
    next.agent_message_limits = { max_characters: 15, requests_per_hour: 20, open_requests: 10, depth: 3 };
    replaceFile(path.join(workspaceA.repoDir, "registry.json"), `${JSON.stringify(next, null, 2)}\n`);
  });

  const peerCountBefore16 = peerChannelMessages(workspaceA).length;
  const over15 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "d".repeat(16),
    idempotency_key: "hot-over-16",
  });
  assert.equal(over15.ok, false, JSON.stringify(over15));
  assert.equal(over15.error.code, "text_too_long");
  assert.match(over15.error.message, /max_characters/);
  assert.match(over15.error.message, /\b15\b/);

  await fenceOwnerMessage(workspaceA, alpha, "alpha-channel", "fence-after-hot-reload-16");
  assert.equal(peerChannelMessages(workspaceA).length, peerCountBefore16);

  // Exact 15 chars succeeds on the next peer send with no restart.
  const exact15 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "e".repeat(15),
    idempotency_key: "hot-exact-15",
  });
  assert.equal(exact15.ok, true, JSON.stringify(exact15));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === exact15.result.request_id),
    () => `beta-win delivery for 15-char request: ${JSON.stringify(betaWin.events)}`,
  );

  // Lower open_requests below alpha's current open peer count (6 open) with no restart -> next peer send gets open_requests_exceeded.
  await afterReload(routerA, () => {
    const next = readRegistry(workspaceA);
    next.agent_message_limits = { max_characters: 15, requests_per_hour: 20, open_requests: 2, depth: 3 };
    replaceFile(path.join(workspaceA.repoDir, "registry.json"), `${JSON.stringify(next, null, 2)}\n`);
  });

  const blockedAfterLowerOpen = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "short",
    idempotency_key: "hot-lower-open",
  });
  assert.equal(blockedAfterLowerOpen.ok, false, JSON.stringify(blockedAfterLowerOpen));
  assert.equal(blockedAfterLowerOpen.error.code, "open_requests_exceeded");
  assert.match(blockedAfterLowerOpen.error.message, /\b2\b/);

  // Raise open_requests back above 6 -> next peer send succeeds with no restart.
  await afterReload(routerA, () => {
    const next = readRegistry(workspaceA);
    next.agent_message_limits = { max_characters: 15, requests_per_hour: 20, open_requests: 10, depth: 3 };
    replaceFile(path.join(workspaceA.repoDir, "registry.json"), `${JSON.stringify(next, null, 2)}\n`);
  });

  const allowedAfterRaiseOpen = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "short ok",
    idempotency_key: "hot-raise-open",
  });
  assert.equal(allowedAfterRaiseOpen.ok, true, JSON.stringify(allowedAfterRaiseOpen));
  await waitFor(
    () => betaWin.events.some((e) => e.event === "agent_message" && e.kind === "request" && e.request_id === allowedAfterRaiseOpen.result.request_id),
    () => `beta-win delivery after raising open_requests: ${JSON.stringify(betaWin.events)}`,
  );
  assert.equal(alpha.events.some((e) => e.event === "revoked"), false);
});
