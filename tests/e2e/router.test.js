import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertPrivate } from "./support/platform.js";
import { injectDiscordMessage, injectDiscordReaction, runPreloadProbe } from "./support/bridge.js";
import {
  OWNER_ID,
  ROOT_TOKEN,
  connectSession,
  createRouterWorkspace,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
} from "./support/router.js";
import { readState, updateState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

test.afterEach(async () => {
  await cleanup();
});

test("an owner message in a router project channel reaches only that project's session", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  writeProjectKey(workspace, "beta", "beta-key");
  const router = await startRouter(workspace);
  const demo = await connectSession(workspace, "demo", "demo-key");
  const beta = await connectSession(workspace, "beta", "beta-key");

  injectDiscordMessage(workspace, {
    id: "owner-message-1",
    channelId: "demo-channel",
    content: "please run the tests",
    createdTimestamp: Date.parse("2026-09-29T10:00:00.000Z"),
    replyTo: "earlier-message",
    author: { id: OWNER_ID, username: "Owner" },
    attachments: [{ id: "att-1", name: "notes.txt", contentType: "text/plain", size: 12,
      url: "https://cdn.discordapp.com/attachments/demo-channel/att-1/notes.txt" }],
  });

  await waitFor(() => demo.events.length > 0, () => `demo message event; router:\n${router.stdout}\n${router.stderr}`);
  assert.deepEqual(demo.events, [{
    type: "event",
    event: "message",
    message_id: "owner-message-1",
    channel_id: "demo-channel",
    author: { id: OWNER_ID, name: "Owner", is_owner: true },
    content: "please run the tests",
    attachments: [{ id: "att-1", name: "notes.txt", content_type: "text/plain", size: 12,
      url: "https://cdn.discordapp.com/attachments/demo-channel/att-1/notes.txt" }],
    reply_to: "earlier-message",
    ts: "2026-09-29T10:00:00.000Z",
  }]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(beta.events, []);
});

test("a registry with no transport fields and no pool routes every project through the Router", async () => {
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      demo: { channel_id: "demo-channel", type: "claude" },
      beta: { channel_id: "beta-channel", type: "codex" },
    },
  });
  writeProjectKey(workspace, "demo", "demo-key");
  writeProjectKey(workspace, "beta", "beta-key");
  const router = await startRouter(workspace);
  const demo = await connectSession(workspace, "demo", "demo-key");
  const beta = await connectSession(workspace, "beta", "beta-key");

  for (const [id, channelId] of [["demo-message", "demo-channel"], ["beta-message", "beta-channel"]]) {
    injectDiscordMessage(workspace, {
      id, channelId, content: `hello ${channelId}`, author: { id: OWNER_ID, username: "Owner" },
    });
  }

  await waitFor(() => demo.events.length > 0 && beta.events.length > 0,
    () => `both project events; router:\n${router.stdout}\n${router.stderr}`);
  assert.deepEqual(demo.events.map(({ message_id, channel_id }) => ({ message_id, channel_id })),
    [{ message_id: "demo-message", channel_id: "demo-channel" }]);
  assert.deepEqual(beta.events.map(({ message_id, channel_id }) => ({ message_id, channel_id })),
    [{ message_id: "beta-message", channel_id: "beta-channel" }]);
});

test("the network guard permits Unix sockets inside the Test Workspace and blocks other egress", async () => {
  const workspace = createRouterWorkspace();
  const windowsPipe = process.platform === "win32";
  const inside = windowsPipe ? `\\\\.\\pipe\\ccdm-probe-${process.pid}-inside` : path.join(workspace.tmpRoot, "probe.sock");
  const outside = windowsPipe ? `\\\\.\\pipe\\ccdm-probe-${process.pid}-outside` : path.join(os.tmpdir(), `ralph-127-outside-${process.pid}.sock`);
  if (windowsPipe) {
    // The guard allows only pipe names the workspace published.
    fs.mkdirSync(workspace.routerStateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workspace.routerStateDir, "probe.pipe"), inside);
  }
  const result = await runPreloadProbe(workspace, `
    const net = require("node:net");
    const server = net.createServer(socket => socket.end("pong"));
    server.listen(${JSON.stringify(inside)}, () => {
      const client = net.connect(${JSON.stringify(inside)});
      client.on("data", data => {
        console.log("inside:" + data);
        for (const target of [${JSON.stringify(outside)}, { path: ${JSON.stringify(outside)} }]) {
          try { net.connect(target); } catch (error) { console.log(error.message); }
        }
        try { net.connect(443, "example.com"); } catch (error) { console.log(error.message); }
        server.close();
      });
    });
  `);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /inside:pong/);
  assert.equal(result.stdout.split(`Blocked unexpected net egress: unix:${outside}`).length - 1, 2);
  assert.match(result.stdout, /Blocked unexpected net egress: example\.com:443/);
  assert.deepEqual(readState(workspace.stateDir).fixtures.network.blocked.map(entry => entry.target),
    [`unix:${outside}`, `unix:${outside}`, "example.com:443"]);
});

test("ensure-webhook creates the project webhook once, reuses it, and keeps its token out of the registry", async () => {
  const workspace = createRouterWorkspace();

  const first = await runRouterCli(workspace, ["ensure-webhook", "demo"]);
  const second = await runRouterCli(workspace, ["ensure-webhook", "demo"]);

  assert.equal(first.exitCode, 0, first.stderr || first.stdout);
  assert.equal(second.exitCode, 0, second.stderr || second.stdout);
  assert.match(first.stdout, /created webhook ccdm-demo id=fake-webhook-1/);
  assert.match(second.stdout, /reused webhook ccdm-demo id=fake-webhook-1/);
  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.webhookCreates, [
    { authorization: `Bot ${ROOT_TOKEN}`, channelId: "demo-channel", name: "ccdm-demo" },
  ]);
  const registryText = fs.readFileSync(path.join(workspace.repoDir, "registry.json"), "utf8");
  assert.equal(JSON.parse(registryText).projects.demo.webhook_id, "fake-webhook-1");
  for (const text of [registryText, first.stdout, first.stderr, second.stdout, second.stderr]) {
    assert.doesNotMatch(text, /fake-webhook-token/);
  }
});


test("a session's reply posts through its project webhook under its Project Identity", async () => {
  const workspace = createRouterWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);
  const demo = await connectSession(workspace, "demo", "demo-key");

  const withPct = await demo.client.request("reply", { channel_id: "demo-channel", text: "done", context_pct: 42 });
  const withoutPct = await demo.client.request("reply", { channel_id: "demo-channel", text: "still done" });

  const messages = readState(workspace.stateDir).fixtures.discord.messages;
  assert.deepEqual(messages.map(({ id, channelId, content, username, webhookId }) => ({ id, channelId, content, username, webhookId })), [
    { id: "fake-message-1", channelId: "demo-channel", content: "done", username: "demo-claude · 42%", webhookId: "fake-webhook-1" },
    { id: "fake-message-2", channelId: "demo-channel", content: "still done", username: "demo-claude", webhookId: "fake-webhook-1" },
  ]);
  assert.deepEqual([withPct, withoutPct], [
    { message_id: "fake-message-1", message_ids: ["fake-message-1"] },
    { message_id: "fake-message-2", message_ids: ["fake-message-2"] },
  ]);
});

test("project names Discord would refuse get a sanitized username that keeps the context suffix", async () => {
  const longName = "a".repeat(90);
  const workspace = createRouterWorkspace(routerRegistry({
    "discord-root-agent": { channel_id: "dra-channel", type: "claude", transport: "router" },
    [longName]: { channel_id: "long-channel", type: "codex", transport: "router" },
  }));
  await routerWithWebhooks(workspace, ["discord-root-agent", longName]);
  const agent = await connectSession(workspace, "discord-root-agent", "discord-root-agent-key");
  const long = await connectSession(workspace, longName, `${longName}-key`);

  await agent.client.request("reply", { channel_id: "dra-channel", text: "hi", context_pct: 42 });
  await long.client.request("reply", { channel_id: "long-channel", text: "hi", context_pct: 7 });

  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.webhookRejections ?? [], []);
  assert.deepEqual(discord.messages.map(message => message.username), [
    "dc-root-agent-claude · 42%",
    `${"a".repeat(69)}-codex · 7%`,
  ]);
});

function injectMessage(workspace, id, author, extra = {}) {
  injectDiscordMessage(workspace, { id, channelId: "demo-channel", content: `from ${id}`, author, ...extra });
}

async function waitForDelivered(workspace, id) {
  await waitFor(() => readState(workspace.stateDir).fixtures.discord.deliveredMessages.some(entry => entry.id === id),
    () => `gateway delivery of ${id}`);
  // Classification is asynchronous to the gateway emit.
  await new Promise((resolve) => setTimeout(resolve, 150));
}

test("bot, webhook, and stranger messages are never forwarded, while a registered guest's is", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  await startRouter(workspace);
  const demo = await connectSession(workspace, "demo", "demo-key");

  // Author IDs the filter would otherwise allow, so only the bot/webhook check can drop them.
  injectMessage(workspace, "from-bot", { id: "guest-id", username: "Bot", bot: true });
  injectMessage(workspace, "from-webhook", { id: OWNER_ID, username: "demo-claude" }, { webhookId: "fake-webhook-1" });
  injectMessage(workspace, "from-stranger", { id: "stranger-id", username: "Stranger" });
  injectMessage(workspace, "from-guest", { id: "guest-id", username: "Guest" });
  await waitForDelivered(workspace, "from-guest");

  assert.deepEqual(demo.events.map(event => [event.message_id, event.author]), [
    ["from-guest", { id: "guest-id", name: "Guest", is_owner: false }],
  ]);
  assert.deepEqual(readState(workspace.stateDir).fixtures.discord.reactions, []);
});

test("a message to a router channel with no session gets 💤 and is not replayed to a later session", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", webhook_id: "demo-webhook" },
  }));
  writeProjectKey(workspace, "demo", "demo-key");
  await startRouter(workspace);

  injectMessage(workspace, "while-offline", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => readState(workspace.stateDir).fixtures.discord.reactions.length > 0, () => "offline reaction");
  const demo = await connectSession(workspace, "demo", "demo-key");
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.deepEqual(readState(workspace.stateDir).fixtures.discord.reactions, [{
    authorization: `Bot ${ROOT_TOKEN}`, channelId: "demo-channel", emoji: encodeURIComponent("💤"), messageId: "while-offline",
  }]);
  assert.deepEqual(demo.events, []);
});

test("a message to an unmigrated project (no webhook_id) with no session is dropped without 💤 but still observed", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", webhook_id: "demo-webhook" },
  }));
  const keysDir = path.join(workspace.routerStateDir, "keys");
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(keysDir, ".observer.key"), "observer-key\n", { mode: 0o600 });
  await startRouter(workspace);
  const { RouterClient } = (await import("node:module")).createRequire(import.meta.url)(
    path.join(workspace.repoDir, "scripts/router/client.js"));
  const observer = new RouterClient({ socketPath: workspace.socketPath, key: "observer-key", role: "observer" });
  const observed = [];
  observer.on("event", (event) => observed.push(event));
  await observer.connect();

  injectDiscordMessage(workspace, { id: "legacy-message", channelId: "legacy-channel", content: "still on the pool bot",
    author: { id: OWNER_ID, username: "Owner" } });
  injectMessage(workspace, "migrated-message", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => readState(workspace.stateDir).fixtures.discord.reactions.length > 0, () => "offline reaction");
  await waitFor(() => observed.length >= 2, () => `observer events: ${JSON.stringify(observed)}`);
  await new Promise((resolve) => setTimeout(resolve, 200));
  observer.close();

  assert.deepEqual(readState(workspace.stateDir).fixtures.discord.reactions.map(row => [row.channelId, row.messageId]),
    [["demo-channel", "migrated-message"]]);
  assert.deepEqual(observed.map(event => [event.event, event.message_id, event.channel_id]).sort(),
    [["message", "legacy-message", "legacy-channel"], ["message", "migrated-message", "demo-channel"]]);
});

test("an unregistered channel is ignored entirely", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  await startRouter(workspace);
  const demo = await connectSession(workspace, "demo", "demo-key");

  injectDiscordMessage(workspace, { id: "stray-message", channelId: "unregistered-channel", content: "hi",
    author: { id: OWNER_ID, username: "Owner" } });
  await waitForDelivered(workspace, "stray-message");

  assert.deepEqual(readState(workspace.stateDir).fixtures.discord.reactions, []);
  assert.deepEqual(demo.events, []);
});

test("the five plain management commands arrive as command events", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  await startRouter(workspace);
  const demo = await connectSession(workspace, "demo", "demo-key");

  for (const command of ["/pause", "/unpause", "/compact", "/clear", "/restart"]) {
    injectMessage(workspace, `cmd-${command.slice(1)}`, { id: OWNER_ID, username: "Owner" }, { content: command });
  }
  await waitForDelivered(workspace, "cmd-restart");

  assert.deepEqual(demo.events.map(event => [event.event, event.command, event.message_id]), [
    ["command", "pause", "cmd-pause"],
    ["command", "unpause", "cmd-unpause"],
    ["command", "compact", "cmd-compact"],
    ["command", "clear", "cmd-clear"],
    ["command", "restart", "cmd-restart"],
  ]);
});

test("owner reactions in the channel reach the session as reaction events", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  await startRouter(workspace);
  const demo = await connectSession(workspace, "demo", "demo-key");

  injectDiscordReaction(workspace, { id: "bot-reaction", channelId: "demo-channel", emoji: "🤖", messageId: "reply-1",
    user: { id: "some-bot", username: "Bot", bot: true } });
  injectDiscordReaction(workspace, { id: "owner-reaction", channelId: "demo-channel", emoji: "👍", messageId: "reply-1",
    user: { id: OWNER_ID, username: "Owner" } });
  await waitFor(() => demo.events.length > 0, () => "reaction event");
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.deepEqual(demo.events.map(({ ts, ...event }) => event), [{
    type: "event", event: "reaction", message_id: "reply-1", channel_id: "demo-channel", emoji: "👍",
    message_webhook_id: null, message_author_id: "fixture-bot-user-id", message_from_bot: true,
    message_content: "", user: { id: OWNER_ID, name: "Owner", is_owner: true },
  }]);
});

test("a reply aimed at another channel is rejected as a scope violation and logged", async () => {
  const workspace = createRouterWorkspace();
  const router = await routerWithWebhooks(workspace, ["demo"]);
  const demo = await connectSession(workspace, "demo", "demo-key");

  await assert.rejects(demo.client.request("reply", { channel_id: "beta-channel", text: "sneaky" }),
    { code: "scope_violation" });

  await router.waitForOutput(/scope_violation project=demo op=reply target=beta-channel/);
  assert.deepEqual(readState(workspace.stateDir).fixtures.discord.messages ?? [], []);
});

test("router status reports connected sessions and webhook presence without leaking webhook tokens", async () => {
  const workspace = createRouterWorkspace();
  const router = await routerWithWebhooks(workspace, ["demo"]);
  writeProjectKey(workspace, "beta", "beta-key");
  await connectSession(workspace, "demo", "demo-key");

  const status = await runRouterCli(workspace, ["status"]);

  assert.equal(status.exitCode, 0, status.stderr || status.stdout);
  assert.match(status.stdout, /gateway: ready/);
  assert.match(status.stdout, /registry loaded: \d{4}-\d{2}-\d{2}T/);
  assert.match(status.stdout, /sessions: 1\n  project demo scope=demo-channel connected=\d{4}-/);
  assert.match(status.stdout, /demo channel=demo-channel webhook=present/);
  assert.match(status.stdout, /beta channel=beta-channel webhook=missing/);
  // The unmigrated project is routed too; it has no webhook yet.
  assert.match(status.stdout, /legacy channel=legacy-channel webhook=missing/);

  // The token Discord issued lives only in the Router's private webhook state.
  const [{ token }] = readState(workspace.stateDir).fixtures.discord.webhooks;
  const leaks = [];
  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (file === workspace.stateDir || file === path.join(workspace.routerStateDir, "webhooks")) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory()) scan(file);
      else if (entry.isFile() && fs.readFileSync(file, "utf8").includes(token)) leaks.push(file);
    }
  };
  scan(workspace.tmpRoot);
  assert.deepEqual(leaks, []);
  for (const text of [status.stdout, status.stderr, router.stdout, router.stderr]) {
    assert.equal(text.includes(token), false);
  }
  const secretFile = path.join(workspace.routerStateDir, "webhooks", "demo.json");
  assertPrivate(secretFile);
  assertPrivate(workspace.routerStateDir);
  if (process.platform === "win32") {
    // A pipe is no file: the private things are the name and the secret.
    assertPrivate(path.join(workspace.routerStateDir, "router.pipe"));
    assertPrivate(path.join(workspace.routerStateDir, "router.secret"));
  } else {
    assertPrivate(workspace.socketPath);
  }
});

test("router status names a missing Manage Webhooks permission in a project channel", async () => {
  const workspace = createRouterWorkspace();
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.permissionDenials = { "fixture-bot-user-id": ["ManageWebhooks"] };
  });
  await startRouter(workspace);

  const status = await runRouterCli(workspace, ["status", "--json"]);

  assert.equal(status.exitCode, 0, status.stderr || status.stdout);
  const demo = JSON.parse(status.stdout).projects.find(({ project }) => project === "demo");
  assert.deepEqual(demo.missing_permissions, ["ManageWebhooks"]);
});

test("router status exits non-zero when the Router is not running", async () => {
  const workspace = createRouterWorkspace();

  const status = await runRouterCli(workspace, ["status"]);

  assert.notEqual(status.exitCode, 0);
  assert.match(status.stderr, /router unreachable/);
});

// View Channel is permission bit 10; the guild's @everyone role has the guild's id.
const DENY_EVERYONE_VIEW = { id: "guild-id", type: 0, allow: "0", deny: "1024" };

test("router status warns when @everyone can view a shared root channel and is silent when it cannot", async () => {
  const workspace = createRouterWorkspace({ ...routerRegistry(), root_channels: ["private-roots", "open-roots", "own-root"],
    shared_root_channels: ["private-roots", "open-roots"] });
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.channels = [
      { id: "private-roots", permission_overwrites: [DENY_EVERYONE_VIEW] },
      { id: "open-roots", permission_overwrites: [] },
      { id: "own-root", permission_overwrites: [] },
    ];
    state.fixtures.discord.everyoneCanViewChannels = ["open-roots", "own-root"];
  });
  await startRouter(workspace);

  const text = await runRouterCli(workspace, ["status"]);
  const json = await runRouterCli(workspace, ["status", "--json"]);

  assert.equal(text.exitCode, 0, text.stderr || text.stdout);
  assert.deepEqual(text.stdout.split("\n").filter(line => /shared root channel|@everyone/.test(line)), [
    "warning: @everyone can view shared root channel open-roots; deny View Channel to @everyone there",
  ]);
  assert.deepEqual(JSON.parse(json.stdout).shared_root_channels, [
    { channel_id: "private-roots", everyone_can_view: false },
    { channel_id: "open-roots", everyone_can_view: true },
  ]);
});

test("router status without shared_root_channels reports exactly the fields and lines it always has", async () => {
  const workspace = createRouterWorkspace({ ...routerRegistry(), root_channels: ["open-root"] });
  await startRouter(workspace);

  const text = await runRouterCli(workspace, ["status"]);
  const json = await runRouterCli(workspace, ["status", "--json"]);

  assert.equal(json.exitCode, 0, json.stderr || json.stdout);
  assert.deepEqual(Object.keys(JSON.parse(json.stdout)), ["gateway", "registry_loaded_at", "registry_error", "sessions",
    "supervisor", "projects", "scope_violations", "agent_messages", "peer", "threads_enabled"]);
  // `guild permissions (optional):` shows only while Thread Conversations are enabled on the host.
  assert.deepEqual(text.stdout.split("\n").filter(line => !line.startsWith("guild permissions")).map(line => line.replace(/^(\s*\S+).*$/, "$1")), [
    "gateway:", "registry", "sessions:", "supervisor:", "webhooks:", "  demo", "  beta", "  legacy", "scope", "agent", "open", "recent", "",
  ]);
});

test("router status reports a healthy Peer Channel with no warning, and reports no channel when peer_channel_id is unset", async () => {
  // Without peer_channel_id: reports no channel, existing fields intact, no warning lines.
  const unsetWorkspace = createRouterWorkspace();
  await startRouter(unsetWorkspace);
  const unsetJsonRes = await runRouterCli(unsetWorkspace, ["status", "--json"]);
  const unsetTextRes = await runRouterCli(unsetWorkspace, ["status"]);
  assert.equal(unsetJsonRes.exitCode, 0, unsetJsonRes.stderr || unsetJsonRes.stdout);
  assert.equal(unsetTextRes.exitCode, 0, unsetTextRes.stderr || unsetTextRes.stdout);
  const unsetJson = JSON.parse(unsetJsonRes.stdout);
  assert.equal(unsetJson.gateway, "ready");
  assert.ok(Array.isArray(unsetJson.projects));
  assert.ok(Array.isArray(unsetJson.sessions));
  assert.ok(Array.isArray(unsetJson.scope_violations));
  assert.deepEqual(unsetJson.peer, {
    label: null,
    channel_id: null,
    channel_exists: null,
    missing_permissions: null,
    everyone_can_view: null,
    peers: [],
    last_catch_up_at: null,
  });
  assert.doesNotMatch(unsetTextRes.stdout, /^peer:/m);
  assert.doesNotMatch(unsetTextRes.stdout, /warning:/i);

  // With a healthy Peer Channel setup: present, no missing permissions, not visible to @everyone, no warning.
  const peerChannelId = "2345678901";
  const peerWorkspace = createRouterWorkspace({
    ...routerRegistry(),
    machine: { label: "mac" },
    peers: { win: { bot_user_id: "1234567890" } },
    peer_channel_id: peerChannelId,
  });
  updateState(peerWorkspace.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });
  await startRouter(peerWorkspace);

  const okJsonRes = await runRouterCli(peerWorkspace, ["status", "--json"]);
  const okTextRes = await runRouterCli(peerWorkspace, ["status"]);
  assert.equal(okJsonRes.exitCode, 0, okJsonRes.stderr || okJsonRes.stdout);
  assert.equal(okTextRes.exitCode, 0, okTextRes.stderr || okTextRes.stdout);
  const okJson = JSON.parse(okJsonRes.stdout);
  assert.equal(okJson.gateway, "ready");
  assert.equal(okJson.peer.label, "mac");
  assert.equal(okJson.peer.channel_id, peerChannelId);
  assert.equal(okJson.peer.channel_exists, true);
  assert.deepEqual(okJson.peer.missing_permissions, []);
  assert.equal(okJson.peer.everyone_can_view, false);
  assert.deepEqual(okJson.peer.peers, [{ label: "win", bot_user_id: "1234567890", ignored: false }]);
  assert.match(okTextRes.stdout, new RegExp(`\npeer: label=mac channel=${peerChannelId} peers=1`));
  assert.doesNotMatch(okTextRes.stdout, /warning:/i);
});

test("router status warns when the Peer Channel does not exist in Discord and sends no permission change", async () => {
  const peerChannelId = "2345678901";
  const workspace = createRouterWorkspace({
    ...routerRegistry(),
    machine: { label: "mac" },
    peers: { win: { bot_user_id: "1234567890" } },
    peer_channel_id: peerChannelId,
  });
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.missingChannels = [peerChannelId];
    state.fixtures.discord.requestLog = [];
  });
  await startRouter(workspace);

  const jsonRes = await runRouterCli(workspace, ["status", "--json"]);
  const textRes = await runRouterCli(workspace, ["status"]);
  assert.equal(jsonRes.exitCode, 0, jsonRes.stderr || jsonRes.stdout);
  assert.equal(textRes.exitCode, 0, textRes.stderr || textRes.stdout);

  const json = JSON.parse(jsonRes.stdout);
  assert.equal(json.peer.channel_id, peerChannelId);
  assert.equal(json.peer.channel_exists, false);
  assert.equal(json.peer.missing_permissions, null);
  assert.equal(json.peer.everyone_can_view, null);
  assert.match(textRes.stdout, new RegExp(`^warning: peer channel ${peerChannelId} does not exist in Discord$`, "m"));
  assert.doesNotMatch(textRes.stdout, /missing root permissions/i);
  assert.doesNotMatch(textRes.stdout, /@everyone/);

  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.permissionOverwrites ?? [], []);
  assert.deepEqual(discord.permissionOverwriteDeletes ?? [], []);
  assert.deepEqual(
    discord.requestLog.filter(req => /\/permissions(\/|$)/.test(req.path) || (req.method === "PATCH" && /\/channels\//.test(req.path))),
    [],
  );
});

test("router status names each missing Peer Channel root permission in JSON and in a warning line", async () => {
  const peerChannelId = "2345678901";
  const workspace = createRouterWorkspace({
    ...routerRegistry(),
    machine: { label: "mac" },
    peers: { win: { bot_user_id: "1234567890" } },
    peer_channel_id: peerChannelId,
  });
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.requestLog = [];
  });
  await startRouter(workspace);

  const required = ["ViewChannel", "SendMessages", "ReadMessageHistory", "AddReactions"];
  for (const flag of required) {
    updateState(workspace.stateDir, (state) => {
      state.fixtures.discord.permissionDenials = { "fixture-bot-user-id": [flag] };
    });
    const json = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
    const text = (await runRouterCli(workspace, ["status"])).stdout;
    assert.equal(json.peer.channel_exists, true);
    assert.deepEqual(json.peer.missing_permissions, [flag]);
    assert.equal(json.peer.everyone_can_view, false);
    assert.match(text, new RegExp(`^warning: peer channel ${peerChannelId} missing root permissions: ${flag}$`, "m"));
  }

  // Multiple missing permissions together, ignoring unrelated permissions such as ManageWebhooks.
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.permissionDenials = {
      "fixture-bot-user-id": ["ViewChannel", "SendMessages", "ReadMessageHistory", "AddReactions", "ManageWebhooks"],
    };
  });
  const allJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const allText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.deepEqual(allJson.peer.missing_permissions, required);
  assert.match(
    allText,
    new RegExp(`^warning: peer channel ${peerChannelId} missing root permissions: ViewChannel, SendMessages, ReadMessageHistory, AddReactions$`, "m"),
  );

  // Restoring permissions clears the warning.
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.permissionDenials = { "fixture-bot-user-id": ["ManageWebhooks"] };
  });
  const clearedJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const clearedText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.deepEqual(clearedJson.peer.missing_permissions, []);
  assert.doesNotMatch(clearedText, /warning: peer channel/i);

  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.permissionOverwrites ?? [], []);
  assert.deepEqual(discord.permissionOverwriteDeletes ?? [], []);
  assert.deepEqual(
    discord.requestLog.filter(req => /\/permissions(\/|$)/.test(req.path) || (req.method === "PATCH" && /\/channels\//.test(req.path))),
    [],
  );
});

test("router status warns when @everyone can view the Peer Channel and never modifies channel permissions", async () => {
  const peerChannelId = "2345678901";
  const workspace = createRouterWorkspace({
    ...routerRegistry(),
    machine: { label: "mac" },
    peers: { win: { bot_user_id: "1234567890" } },
    peer_channel_id: peerChannelId,
  });
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.everyoneCanViewChannels = [peerChannelId];
    state.fixtures.discord.requestLog = [];
  });
  await startRouter(workspace);

  const jsonRes = await runRouterCli(workspace, ["status", "--json"]);
  const textRes = await runRouterCli(workspace, ["status"]);
  assert.equal(jsonRes.exitCode, 0, jsonRes.stderr || jsonRes.stdout);
  assert.equal(textRes.exitCode, 0, textRes.stderr || textRes.stdout);

  const json = JSON.parse(jsonRes.stdout);
  assert.equal(json.peer.channel_id, peerChannelId);
  assert.equal(json.peer.channel_exists, true);
  assert.deepEqual(json.peer.missing_permissions, []);
  assert.equal(json.peer.everyone_can_view, true);
  assert.match(textRes.stdout, new RegExp(`^warning: peer channel ${peerChannelId} is visible to @everyone$`, "m"));
  assert.doesNotMatch(textRes.stdout, /missing root permissions/i);

  // When both @everyone visibility and a missing permission are present, both warnings print.
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.permissionDenials = { "fixture-bot-user-id": ["AddReactions"] };
  });
  const bothText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.match(bothText, new RegExp(`^warning: peer channel ${peerChannelId} missing root permissions: AddReactions$`, "m"));
  assert.match(bothText, new RegExp(`^warning: peer channel ${peerChannelId} is visible to @everyone$`, "m"));

  // Once the channel is private and permissions are restored, warnings clear.
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.everyoneCanViewChannels = [];
    delete state.fixtures.discord.permissionDenials;
  });
  const fixedJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const fixedText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.equal(fixedJson.peer.everyone_can_view, false);
  assert.deepEqual(fixedJson.peer.missing_permissions, []);
  assert.doesNotMatch(fixedText, /warning: peer channel/i);

  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.permissionOverwrites ?? [], []);
  assert.deepEqual(discord.permissionOverwriteDeletes ?? [], []);
  assert.deepEqual(
    discord.requestLog.filter(req => /\/permissions(\/|$)/.test(req.path) || (req.method === "PATCH" && /\/channels\//.test(req.path))),
    [],
  );
});

test("router status reports Peer Channel checks as unknown with no warning before the gateway is ready", async () => {
  const peerChannelId = "2345678901";
  const workspace = createRouterWorkspace({
    ...routerRegistry(),
    machine: { label: "mac" },
    peers: { win: { bot_user_id: "1234567890" } },
    peer_channel_id: peerChannelId,
  });
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.readyDelayMs = 600000;
    state.fixtures.discord.missingChannels = [peerChannelId];
    state.fixtures.discord.everyoneCanViewChannels = [peerChannelId];
    state.fixtures.discord.permissionDenials = { "fixture-bot-user-id": ["ViewChannel"] };
    state.fixtures.discord.requestLog = [];
  });
  await startRouter(workspace, { waitForReady: false });

  const jsonRes = await runRouterCli(workspace, ["status", "--json"]);
  const textRes = await runRouterCli(workspace, ["status"]);
  assert.equal(jsonRes.exitCode, 0, jsonRes.stderr || jsonRes.stdout);
  assert.equal(textRes.exitCode, 0, textRes.stderr || textRes.stdout);

  const json = JSON.parse(jsonRes.stdout);
  assert.equal(json.gateway, "connecting");
  assert.equal(json.peer.channel_id, peerChannelId);
  assert.equal(json.peer.channel_exists, null);
  assert.equal(json.peer.missing_permissions, null);
  assert.equal(json.peer.everyone_can_view, null);
  const demo = json.projects.find(({ project }) => project === "demo");
  assert.equal(demo.missing_permissions, null);
  assert.doesNotMatch(textRes.stdout, /warning:/i);

  const discord = readState(workspace.stateDir).fixtures.discord;
  assert.deepEqual(discord.permissionOverwrites ?? [], []);
  assert.deepEqual(discord.permissionOverwriteDeletes ?? [], []);
  assert.deepEqual(
    discord.requestLog.filter(req => /\/permissions(\/|$)/.test(req.path) || (req.method === "PATCH" && /\/channels\//.test(req.path))),
    [],
  );
});
