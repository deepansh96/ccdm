import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import {
  OWNER_ID,
  connectSession,
  rawRouterSocket,
  routerEnv,
  createRouterWorkspace,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
  writeRootKey,
} from "./support/router.js";
import { runNodeEntrypoint } from "./support/runner.js";
import { replaceFile } from "./support/platform.js";
import { readState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

const RELOAD_ENV = { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" };

test.afterEach(async () => {
  await cleanup();
});

// Atomic replace, the way editors and structured rewrites land a registry.
function replaceRegistry(workspace, registry) {
  const file = path.join(workspace.repoDir, "registry.json");
  replaceFile(file, `${JSON.stringify(registry, null, 2)}\n`);
}

// Runs a registry change and waits for the reload it causes. Earlier writes
// settle first so their own reloads are not mistaken for this one.
async function afterReload(router, change) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const reloads = () => router.stdout.split("registry reloaded").length - 1;
  const before = reloads();
  const result = await change();
  await waitFor(() => reloads() > before, () => `registry reload:\n${router.stdout}\n${router.stderr}`);
  return result;
}

function injectMessage(workspace, id, author, channelId = "demo-channel") {
  injectDiscordMessage(workspace, { id, channelId, content: `from ${id}`, author });
}

async function waitForDelivered(workspace, id) {
  await waitFor(() => readState(workspace.stateDir).fixtures.discord.deliveredMessages.some(entry => entry.id === id),
    () => `gateway delivery of ${id}`);
  // Classification is asynchronous to the gateway emit.
  await new Promise((resolve) => setTimeout(resolve, 150));
}

test("a guest added by a registry edit reaches the connected session, and stops once removed", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router" },
  }));
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const guest = { id: "new-guest-id", username: "NewGuest" };

  injectMessage(workspace, "before-grant", guest);
  await waitForDelivered(workspace, "before-grant");
  await afterReload(router, () => replaceRegistry(workspace, routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", guest_user_ids: ["new-guest-id"] },
  })));
  injectMessage(workspace, "after-grant", guest);
  await waitFor(() => demo.events.length > 0, () => `guest message; router:\n${router.stdout}\n${router.stderr}`);

  await afterReload(router, () => replaceRegistry(workspace, routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", guest_user_ids: [] },
  })));
  injectMessage(workspace, "after-revoke", guest);
  await waitForDelivered(workspace, "after-revoke");

  assert.deepEqual(demo.events.map(event => event.message_id), ["after-grant"]);
});

test("an invalid registry keeps the last good routing table and shows in router status until fixed", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const loadedBefore = (await runRouterCli(workspace, ["status"])).stdout.match(/registry loaded: (\S+)/)[1];
  const file = path.join(workspace.repoDir, "registry.json");

  replaceFile(file, "{ not json");
  await router.waitForOutput(/registry_reload_failed error=/);
  injectMessage(workspace, "while-invalid", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => demo.events.length > 0, () => `owner message while invalid:\n${router.stdout}`);
  const failed = await runRouterCli(workspace, ["status"]);

  assert.equal(failed.exitCode, 0, failed.stderr || failed.stdout);
  assert.match(failed.stdout, new RegExp(`registry loaded: ${loadedBefore}\n`));
  assert.match(failed.stdout, /registry error: \d{4}-\d{2}-\d{2}T\S+ .*JSON/);

  await afterReload(router, () => replaceRegistry(workspace, routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", guest_user_ids: ["restored-guest"] },
  })));
  injectMessage(workspace, "after-restore", { id: "restored-guest", username: "Restored" });
  await waitFor(() => demo.events.length > 1, () => `guest message after restore:\n${router.stdout}`);
  const restored = await runRouterCli(workspace, ["status"]);

  assert.deepEqual(demo.events.map(event => event.message_id), ["while-invalid", "after-restore"]);
  assert.doesNotMatch(restored.stdout, /registry error/);
  assert.doesNotMatch(restored.stdout, new RegExp(`registry loaded: ${loadedBefore}\n`));
});

test("a registry with valid JSON but an invalid schema keeps the last good routes and revokes no session", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const loadedBefore = (await runRouterCli(workspace, ["status"])).stdout.match(/registry loaded: (\S+)/)[1];
  const good = routerRegistry();
  const invalid = [
    [{ ...good, projects: "demo" }, /projects must be an object/],
    [{ ...good, discord_user_id: undefined }, /discord_user_id \(the owner\) must be a Discord ID/],
    [{ ...good, projects: { ...good.projects, demo: { type: "claude" } } }, /project demo: channel_id must be a Discord ID/],
    [{ ...good, projects: { ...good.projects, beta: { ...good.projects.beta, channel_id: "demo-channel" } } },
      /project beta: channel_id is already project demo's channel/],
    [{ ...good, root_channels: ["demo-channel"] }, /project demo: channel_id is already a root channel/],
    [{ ...good, projects: { ...good.projects, demo: { ...good.projects.demo, guest_user_ids: "guest-id" } } },
      /project demo: guest_user_ids must be a list/],
  ];

  for (const [registry, message] of invalid) {
    const failures = () => router.stdout.split("registry_reload_failed").length - 1;
    const before = failures();
    await new Promise((resolve) => setTimeout(resolve, 100));
    replaceRegistry(workspace, registry);
    await waitFor(() => failures() > before, () => `schema failure for ${message}:\n${router.stdout}`);
    const status = await runRouterCli(workspace, ["status"]);
    assert.match(status.stdout, new RegExp(`registry loaded: ${loadedBefore}\n`));
    assert.match(status.stdout, new RegExp(`registry error: \\S+ invalid registry: .*${message.source}`));
  }
  injectMessage(workspace, "while-invalid", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => demo.events.length > 0, () => `owner message while invalid:\n${router.stdout}`);

  assert.deepEqual(demo.events.map(event => event.event === "revoked" ? "revoked" : event.message_id), ["while-invalid"]);
  assert.doesNotMatch(router.stdout, /registry reloaded/);
});

test("registering a new project starts routing its channel without a restart", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "newbie", "newbie-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  await assert.rejects(connectSession(workspace, "newbie", "newbie-key"), { code: "unauthorized" });

  // A newly registered project needs no `transport` field.
  replaceRegistry(workspace, routerRegistry({
    newbie: { channel_id: "newbie-channel", type: "claude" },
  }));
  await router.waitForOutput(/registry reloaded: 4 router project/);
  const newbie = await connectSession(workspace, "newbie", "newbie-key");
  injectMessage(workspace, "now-routed", { id: OWNER_ID, username: "Owner" }, "newbie-channel");
  await waitFor(() => newbie.events.length > 0, () => `newbie message:\n${router.stdout}`);

  assert.deepEqual(newbie.events.map(event => [event.message_id, event.channel_id]), [["now-routed", "newbie-channel"]]);
  assert.match(router.stdout, /router ready/);
  assert.equal(router.stdout.split("router ready").length - 1, 1);
});

test("guest-access.js grant and revoke change who reaches a connected session with no restart", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router" },
  }));
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const guest = { id: "cli-guest-id", username: "CliGuest" };
  const guestAccess = (action) => runNodeEntrypoint(workspace, "scripts/guest-access.js", {
    args: [action, "demo", "cli-guest-id"], env: routerEnv(workspace),
  });

  const granted = await afterReload(router, () => guestAccess("grant"));
  assert.equal(granted.exitCode, 0, granted.stderr || granted.stdout);
  injectMessage(workspace, "after-cli-grant", guest);
  await waitFor(() => demo.events.length > 0, () => `guest message; router:\n${router.stdout}\n${router.stderr}`);

  const revoked = await afterReload(router, () => guestAccess("revoke"));
  assert.equal(revoked.exitCode, 0, revoked.stderr || revoked.stdout);
  injectMessage(workspace, "after-cli-revoke", guest);
  await waitForDelivered(workspace, "after-cli-revoke");

  assert.deepEqual(demo.events.map(event => event.message_id), ["after-cli-grant"]);
  assert.equal(router.stdout.split("router ready").length - 1, 1);
});

// An op-only client (`listener: false`), as a Codex bridge's scoped MCP server connects.
async function connectOpOnly(workspace, options) {
  const { RouterClient } = createRequire(import.meta.url)(path.join(workspace.repoDir, "scripts/router/client.js"));
  const client = new RouterClient({ socketPath: workspace.socketPath, listener: false, ...options });
  const events = [];
  client.on("event", (event) => events.push(event));
  await client.connect();
  registerTeardownCallback(() => client.close());
  return { client, events, ended: new Promise((resolve) => client.once("end", resolve)) };
}

test("deregistering a project revokes its listener and op-only connections while other projects and root keep working", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  writeProjectKey(workspace, "beta", "beta-key");
  writeRootKey(workspace, "root-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const demoEnded = new Promise((resolve) => demo.client.once("end", resolve));
  const demoOps = await connectOpOnly(workspace, { project: "demo", key: "demo-key", role: "project" });
  const beta = await connectSession(workspace, "beta", "beta-key");
  const rootOps = await connectOpOnly(workspace, { key: "root-key", role: "root" });

  // The project's key stays behind; only its registry entry goes.
  const { demo: _removed, ...remaining } = routerRegistry().projects;
  await afterReload(router, () => replaceRegistry(workspace, { ...routerRegistry(), projects: remaining }));
  await waitFor(() => demo.events.some(event => event.event === "revoked")
    && demoOps.events.some(event => event.event === "revoked"), () => `revoked events:\n${router.stdout}`);
  await Promise.all([demoEnded, demoOps.ended]);

  await assert.rejects(demoOps.client.request("fetch_messages", { channel_id: "demo-channel", limit: 5 }));
  await assert.rejects(connectSession(workspace, "demo", "demo-key"), { code: "unauthorized" });
  assert.deepEqual([...demo.events, ...demoOps.events].map(event => [event.event, event.reason]),
    [["revoked", "deregistered"], ["revoked", "deregistered"]]);
  assert.deepEqual(await beta.client.request("fetch_messages", { channel_id: "beta-channel", limit: 5 }),
    await rootOps.client.request("fetch_messages", { channel_id: "beta-channel", limit: 5 }));
  await assert.rejects(rootOps.client.request("fetch_messages", { channel_id: "demo-channel", limit: 5 }),
    { code: "scope_violation" });
  assert.deepEqual(beta.events, []);
});

test("shared_root_channels must list Discord IDs that are root channels", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const good = { ...routerRegistry(), root_channels: ["root-channel", "shared-channel"] };
  const invalid = [
    [{ ...good, shared_root_channels: ["demo-channel"] }, /shared_root_channels: demo-channel is not in root_channels/],
    [{ ...good, shared_root_channels: [""] }, /shared_root_channels must be a list of Discord IDs/],
    [{ ...good, shared_root_channels: [{ id: "shared-channel" }] }, /shared_root_channels must be a list of Discord IDs/],
    [{ ...good, shared_root_channels: "shared-channel" }, /shared_root_channels must be a list of Discord IDs/],
  ];

  for (const [registry, message] of invalid) {
    const failures = () => router.stdout.split("registry_reload_failed").length - 1;
    const before = failures();
    await new Promise((resolve) => setTimeout(resolve, 100));
    replaceRegistry(workspace, registry);
    await waitFor(() => failures() > before, () => `schema failure for ${message}:\n${router.stdout}`);
    const status = await runRouterCli(workspace, ["status"]);
    assert.match(status.stdout, new RegExp(`registry error: \\S+ invalid registry: .*${message.source}`));
  }

  await afterReload(router, () => replaceRegistry(workspace, { ...good, shared_root_channels: ["shared-channel"] }));
  const status = await runRouterCli(workspace, ["status"]);
  assert.doesNotMatch(status.stdout, /registry error/);
});

test("invalid peer settings fail reload, report the problem in router status, and keep routing owner messages", async () => {
  const workspace = createRouterWorkspace();
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const beforeStatus = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const loadedBefore = beforeStatus.registry_loaded_at;
  const good = routerRegistry();
  const validPeerBase = {
    ...good,
    machine: { label: "mac" },
    peer_channel_id: "2345678901",
    peers: { win: { bot_user_id: "1234567890" } },
  };
  const label33 = "a".repeat(33);
  const invalid = [
    [{ ...good, machine: "mac" }, /machine must be an object/],
    [{ ...good, machine: null }, /machine must be an object/],
    [{ ...validPeerBase, machine: { label: "Mac" } }, /machine\.label/],
    [{ ...validPeerBase, machine: { label: "-mac" } }, /machine\.label/],
    [{ ...validPeerBase, machine: { label: label33 } }, /machine\.label/],
    [{ ...good, peer_channel_id: "2345678901" }, /machine\.label/],
    [{
      ...good,
      projects: { ...good.projects, demo: { ...good.projects.demo, agent_message_accepts: ["mac:alpha"] } },
    }, /machine\.label/],
    [{ ...good, machine: { id: "win", label: "Windows" }, peer_channel_id: "2345678901" }, /machine\.label/],
    [{ ...good, machine: { id: "win", label: "Studio PC" }, peer_channel_id: "2345678901" }, /machine\.label/],
    [{
      ...good,
      machine: { id: "win", label: "Windows" },
      projects: { ...good.projects, demo: { ...good.projects.demo, agent_message_accepts: ["mac:alpha"] } },
    }, /machine\.label/],
    [{ ...validPeerBase, peers: { Win: { bot_user_id: "1234567890" } } }, /peers\.Win/],
    [{ ...validPeerBase, peers: { "-win": { bot_user_id: "1234567890" } } }, /peers\.-win/],
    [{ ...validPeerBase, peers: { [label33]: { bot_user_id: "1234567890" } } }, new RegExp(`peers\\.${label33}`)],
    [{ ...validPeerBase, peers: { mac: { bot_user_id: "1234567890" } } }, /peers\.mac.*machine\.label/],
    [{ ...validPeerBase, peers: ["win"] }, /peers must be an object/],
    [{ ...validPeerBase, peers: { win: "1234567890" } }, /peers\.win must be an object/],
    [{ ...validPeerBase, peers: { win: {} } }, /peers\.win.*bot_user_id must be a Discord ID/],
    [{ ...validPeerBase, peers: { win: { bot_user_id: "not an id" } } }, /peers\.win.*bot_user_id must be a Discord ID/],
    [{
      ...validPeerBase,
      peers: {
        win: { bot_user_id: "1234567890" },
        linux: { bot_user_id: "1234567890" },
      },
    }, /peers\.linux.*bot_user_id.*win/],
    [{ ...good, peer_channel_id: "" }, /peer_channel_id must be a Discord ID/],
    [{ ...good, peer_channel_id: "not an id" }, /peer_channel_id must be a Discord ID/],
    [{ ...good, peer_channel_id: null }, /peer_channel_id must be a Discord ID/],
    [{ ...good, peer_channel_id: "demo-channel" }, /peer_channel_id is already project demo's channel/],
    [{ ...good, root_channels: ["root-channel"], peer_channel_id: "root-channel" }, /peer_channel_id is already a root channel/],
    [{ ...good, peer_channel_id: "2345678901", peers: { win: { bot_user_id: "1234567890" } } }, /peers.*machine\.label/],
    [{ ...good, machine: { label: "mac" }, peers: { win: { bot_user_id: "1234567890" } } }, /peers.*peer_channel_id/],
    [{ ...good, projects: { ...good.projects, demo: { ...good.projects.demo, agent_message_accepts: "win:beta-win" } } },
      /project demo: agent_message_accepts must be a list of non-empty strings/],
    [{ ...good, projects: { ...good.projects, demo: { ...good.projects.demo, agent_message_accepts: [""] } } },
      /project demo: agent_message_accepts must be a list of non-empty strings/],
    [{ ...good, projects: { ...good.projects, demo: { ...good.projects.demo, agent_message_accepts: [123] } } },
      /project demo: agent_message_accepts must be a list of non-empty strings/],
  ];

  for (const [registry, pattern] of invalid) {
    const failures = () => router.stdout.split("registry_reload_failed").length - 1;
    const before = failures();
    await new Promise((resolve) => setTimeout(resolve, 60));
    replaceRegistry(workspace, registry);
    await waitFor(() => failures() > before, () => `peer schema failure for ${pattern}:\n${router.stdout}`);
    const statusJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
    assert.equal(statusJson.registry_loaded_at, loadedBefore);
    assert.match(statusJson.registry_error.message, pattern);
  }

  injectMessage(workspace, "owner-while-peer-invalid", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => demo.events.length > 0, () => `owner message while peer config invalid:\n${router.stdout}`);
  assert.deepEqual(demo.events.map(event => event.event === "revoked" ? "revoked" : event.message_id),
    ["owner-while-peer-invalid"]);
  assert.doesNotMatch(router.stdout, /registry reloaded/);
});

test("router status reports peer settings, extra keys, hot-reloaded edits, and an ignored own-bot peer", async () => {
  const workspace = createRouterWorkspace(routerRegistry(), {
    botUser: { id: "9000000001", username: "mac-root-bot" },
  });
  const router = await startRouter(workspace, { env: RELOAD_ENV });

  // No peer settings: empty peer block, existing fields unchanged.
  const unsetJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const unsetText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.equal(unsetJson.gateway, "ready");
  assert.deepEqual(unsetJson.peer, {
    label: null,
    channel_id: null,
    channel_exists: null,
    missing_permissions: null,
    everyone_can_view: null,
    peers: [],
    last_catch_up_at: null,
  });
  assert.doesNotMatch(unsetText, /^peer:/m);

  // Label-only peer setting prints the peer: line even before channel or peers are set.
  const base = routerRegistry();
  await afterReload(router, () => replaceRegistry(workspace, {
    ...base,
    machine: { label: "mac" },
  }));
  const labelOnlyText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.match(labelOnlyText, /\npeer: label=mac channel=none peers=0\n/);

  // Valid PRD settings plus extra keys inside `machine` and a peer entry.
  await afterReload(router, () => replaceRegistry(workspace, {
    ...base,
    machine: { label: "mac", id: "machine-uuid-1", category_ids: ["cat-1"] },
    peers: {
      win: { bot_user_id: "1234567890", id: "peer-uuid-2", link: { host: "win.ts.net" } },
    },
    peer_channel_id: "2345678901",
    projects: {
      ...base.projects,
      demo: {
        ...base.projects.demo,
        agent_message_targets: ["beta", "win:beta-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
  }));

  const setJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const setText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.equal(setJson.registry_error, null);
  assert.deepEqual(setJson.peer, {
    label: "mac",
    channel_id: "2345678901",
    channel_exists: true,
    missing_permissions: [],
    everyone_can_view: false,
    peers: [{ label: "win", bot_user_id: "1234567890", ignored: false }],
    last_catch_up_at: null,
  });
  assert.match(setText, /\npeer: label=mac channel=2345678901 peers=1\n  win bot_user_id=1234567890\n/);

  // Hot-reload each field with no restart, including a peer whose bot_user_id is this Router's own bot.
  await afterReload(router, () => replaceRegistry(workspace, {
    ...base,
    machine: { label: "mac-studio" },
    peers: {
      win: { bot_user_id: "1234567890" },
      selfpeer: { bot_user_id: "9000000001" },
    },
    peer_channel_id: "2345678902",
    projects: {
      ...base.projects,
      demo: {
        ...base.projects.demo,
        agent_message_accepts: ["win:other-win"],
      },
    },
  }));

  const updatedJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const updatedText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.equal(updatedJson.registry_error, null);
  assert.deepEqual(updatedJson.peer, {
    label: "mac-studio",
    channel_id: "2345678902",
    channel_exists: true,
    missing_permissions: [],
    everyone_can_view: false,
    peers: [
      { label: "win", bot_user_id: "1234567890", ignored: false },
      { label: "selfpeer", bot_user_id: "9000000001", ignored: true },
    ],
    last_catch_up_at: null,
  });
  assert.match(
    updatedText,
    /\npeer: label=mac-studio channel=2345678902 peers=2\n  win bot_user_id=1234567890\n  selfpeer bot_user_id=9000000001 ignored \(own bot\)\n/,
  );

  // Removing peer settings hot-reloads back to empty peer block, omitting the peer: text line, still one Router start.
  await afterReload(router, () => replaceRegistry(workspace, base));
  const clearedJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const clearedText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.deepEqual(clearedJson.peer, {
    label: null,
    channel_id: null,
    channel_exists: null,
    missing_permissions: null,
    everyone_can_view: null,
    peers: [],
    last_catch_up_at: null,
  });
  assert.doesNotMatch(clearedText, /^peer:/m);
  assert.equal(router.stdout.split("router ready").length - 1, 1);
});

async function connectCapableProject(workspace, project, key) {
  const socket = await rawRouterSocket(workspace);
  socket.send({ type: "hello", v: 1, role: "project", project, key, capabilities: ["agent_messages"] });
  const hello = await waitFor(
    () => socket.frames.find((frame) => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `${project} hello: ${JSON.stringify(socket.frames)}`,
  );
  assert.equal(hello.type, "hello_ok", JSON.stringify(hello));
  let seq = 0;
  return {
    ...socket,
    get events() { return socket.frames.filter((frame) => frame.type === "event"); },
    async request(op, args = {}) {
      const id = `req-${++seq}`;
      socket.send({ type: "request", id, op, args });
      return waitFor(
        () => socket.frames.find((frame) => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(socket.frames)}`,
      );
    },
  };
}

test("no-effect target and accept entries load without error while local grants work and invalid targets are refused not_granted", async () => {
  const noEffectTargets = [
    "ghost:beta-win",
    "mac:beta",
    "bad:",
    ":bad",
    "win:a:b",
    "BadLabel:beta-win",
    "far",
  ];
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peers: { win: { bot_user_id: "1234567890" } },
    peer_channel_id: "2345678901",
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["beta", ...noEffectTargets],
        agent_message_accepts: ["win:beta-win", "ghost:beta-win", "mac:beta", "bad:", ":bad", "win:a:b", "no-colon", "far"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "codex",
        transport: "router",
      },
      far: {
        channel_id: "far-channel",
        type: "claude",
        transport: "router",
        path: "remote:vm:/srv/far",
        agent_message_targets: ["beta", "win:beta-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
  });
  await routerWithWebhooks(workspace, ["alpha", "beta"], { env: RELOAD_ENV });

  const statusJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  assert.equal(statusJson.registry_error, null);
  const { last_catch_up_at: lastCatchUpAt, ...peerConfig } = statusJson.peer;
  assert.deepEqual(peerConfig, {
    label: "mac",
    channel_id: "2345678901",
    channel_exists: true,
    missing_permissions: [],
    everyone_can_view: false,
    peers: [{ label: "win", bot_user_id: "1234567890", ignored: false }],
  });
  assert.ok(lastCatchUpAt === null || Number.isFinite(Date.parse(lastCatchUpAt)), `unexpected last_catch_up_at: ${lastCatchUpAt}`);

  const alpha = await connectCapableProject(workspace, "alpha", "alpha-key");
  const beta = await connectCapableProject(workspace, "beta", "beta-key");

  // Local grant beside the no-effect entries still works.
  const localSend = await alpha.request("agent_request", {
    target: "beta",
    text: "hello local beta",
    idempotency_key: "local-ok-1",
  });
  assert.equal(localSend.ok, true, JSON.stringify(localSend));
  await waitFor(
    () => beta.events.some((event) => event.event === "agent_message" && event.request_id === localSend.result.request_id),
    () => `beta agent_message delivery: ${JSON.stringify(beta.events)}`,
  );

  // Every no-effect target entry is still refused `not_granted`.
  for (const [index, target] of noEffectTargets.entries()) {
    const refused = await alpha.request("agent_request", {
      target,
      text: `to ${target}`,
      idempotency_key: `no-effect-${index}`,
    });
    assert.equal(refused.ok, false, `expected not_granted for ${target}`);
    assert.equal(refused.error.code, "not_granted", `wrong code for ${target}: ${JSON.stringify(refused)}`);
  }

  // Only the valid local grant is exposed by `agent_targets`.
  const listed = await alpha.request("agent_targets");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.result.targets, [{ project: "beta", channel_live: true, threads: [] }]);
});

test("loadRoutingTable loads legacy Windows machine labels without peer settings and rejects them when any peer setting is present", async () => {
  const { loadRoutingTable } = createRequire(import.meta.url)("../../scripts/router/registry.js");
  const workspace = createRouterWorkspace();
  const file = path.join(workspace.repoDir, "registry.json");
  const base = routerRegistry();

  for (const machine of [
    { id: "win", label: "Windows" },
    { id: "win", label: "Studio PC" },
  ]) {
    // No peer settings (and empty peer collections count as not set): loads with no peer label.
    for (const emptyPeerShape of [
      {},
      { peers: {} },
      { projects: { ...base.projects, demo: { ...base.projects.demo, agent_message_accepts: [] } } },
    ]) {
      const reg = { ...base, ...emptyPeerShape, machine };
      const raw = `${JSON.stringify(reg, null, 2)}\n`;
      replaceFile(file, raw);
      const table = await loadRoutingTable(file);
      assert.equal(table.machineLabel, null);
      assert.equal(table.legacyMachineLabel, machine.label);
      assert.equal(fs.readFileSync(file, "utf8"), raw, "loading must never rewrite registry.json");
    }

    // Any peer setting present (peer_channel_id, non-empty peers, or non-empty agent_message_accepts): strict rule rejects.
    const withPeerSettings = [
      { ...base, machine, peer_channel_id: "2345678901" },
      { ...base, machine, peers: { mac: { bot_user_id: "1234567890" } } },
      {
        ...base,
        machine,
        projects: { ...base.projects, demo: { ...base.projects.demo, agent_message_accepts: ["mac:alpha"] } },
      },
    ];
    for (const reg of withPeerSettings) {
      replaceFile(file, `${JSON.stringify(reg, null, 2)}\n`);
      await assert.rejects(loadRoutingTable(file), /machine\.label must match/);
    }
  }
});

test("Router starts on a legacy Windows registry, serves messages, reports the hint in status, and rejects hot-reloaded peer settings until the label is fixed", async () => {
  const legacyBase = {
    ...routerRegistry(),
    machine: { id: "win", label: "Windows" },
  };
  const workspace = createRouterWorkspace(legacyBase);
  const file = path.join(workspace.repoDir, "registry.json");
  const rawBefore = fs.readFileSync(file, "utf8");
  writeProjectKey(workspace, "demo", "demo-key");

  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");

  // Normal message routing works unchanged, and registry.json is untouched.
  injectMessage(workspace, "legacy-normal-1", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => demo.events.length > 0, () => `owner message on legacy registry:\n${router.stdout}`);
  assert.deepEqual(demo.events.map(event => event.message_id), ["legacy-normal-1"]);
  assert.equal(fs.readFileSync(file, "utf8"), rawBefore);

  // router status shows no peer label plus the plain hint naming `scripts/ccdm peer label <label>`.
  const statusJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const statusText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.equal(statusJson.registry_error, null);
  assert.deepEqual(statusJson.peer, {
    label: null,
    legacy_label: "Windows",
    channel_id: null,
    channel_exists: null,
    missing_permissions: null,
    everyone_can_view: null,
    peers: [],
    last_catch_up_at: null,
  });
  assert.match(statusText, /\npeer: label=none channel=none peers=0\n/);
  assert.match(statusText, /scripts\/ccdm peer label <label>/);
  assert.match(statusText, /before setting up a peer/i);
  assert.doesNotMatch(statusText, /warning:/i);

  // Hot reload: adding a peer setting while the legacy label is still set keeps the last good table and reports the error.
  const loadedBefore = statusJson.registry_loaded_at;
  const failures = () => router.stdout.split("registry_reload_failed").length - 1;
  const beforeFailures = failures();
  await new Promise((resolve) => setTimeout(resolve, 60));
  replaceRegistry(workspace, { ...legacyBase, peer_channel_id: "2345678901" });
  await waitFor(() => failures() > beforeFailures, () => `legacy hot-reload rejection:\n${router.stdout}`);

  const failedStatus = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  assert.equal(failedStatus.registry_loaded_at, loadedBefore);
  assert.match(failedStatus.registry_error.message, /machine\.label/);

  // The last good table still routes normal messages.
  injectMessage(workspace, "legacy-while-rejected", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => demo.events.length > 1, () => `owner message after failed reload:\n${router.stdout}`);
  assert.deepEqual(demo.events.map(event => event.message_id), ["legacy-normal-1", "legacy-while-rejected"]);

  // Updating machine.label to a valid peer label hot-reloads cleanly and clears the hint and error.
  await afterReload(router, () => replaceRegistry(workspace, {
    ...legacyBase,
    machine: { id: "win", label: "win" },
    peer_channel_id: "2345678901",
  }));
  const fixedJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  const fixedText = (await runRouterCli(workspace, ["status"])).stdout;
  assert.equal(fixedJson.registry_error, null);
  assert.equal(fixedJson.peer.label, "win");
  assert.equal("legacy_label" in fixedJson.peer, false);
  assert.doesNotMatch(fixedText, /scripts\/ccdm peer label <label>/);
});

test("peer settings without a machine object are refused on load and on hot reload, keeping the previous registry", async () => {
  const { loadRoutingTable } = createRequire(import.meta.url)("../../scripts/router/registry.js");
  const base = routerRegistry();
  const initial = {
    ...base,
    machine: { label: "mac" },
    peer_channel_id: "2345678901",
    peers: { win: { bot_user_id: "1234567890" } },
  };
  const workspace = createRouterWorkspace(initial);
  const file = path.join(workspace.repoDir, "registry.json");

  // Direct load refuses peer_channel_id or agent_message_accepts when `machine` is absent.
  const withoutMachine = [
    { ...base, peer_channel_id: "2345678901" },
    {
      ...base,
      projects: { ...base.projects, demo: { ...base.projects.demo, agent_message_accepts: ["win:beta-win"] } },
    },
  ];
  for (const reg of withoutMachine) {
    replaceFile(file, `${JSON.stringify(reg, null, 2)}\n`);
    await assert.rejects(loadRoutingTable(file), /machine\.label must match/);
  }

  // Restore valid peer registry, start Router, and verify hot-reloading to either invalid shape keeps the previous table.
  replaceFile(file, `${JSON.stringify(initial, null, 2)}\n`);
  writeProjectKey(workspace, "demo", "demo-key");
  const router = await startRouter(workspace, { env: RELOAD_ENV });
  const demo = await connectSession(workspace, "demo", "demo-key");
  const beforeStatus = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  assert.equal(beforeStatus.registry_error, null);
  assert.equal(beforeStatus.peer.label, "mac");

  for (const reg of withoutMachine) {
    const failures = () => router.stdout.split("registry_reload_failed").length - 1;
    const before = failures();
    await new Promise((resolve) => setTimeout(resolve, 60));
    replaceRegistry(workspace, reg);
    await waitFor(() => failures() > before, () => `missing-machine reload failure:\n${router.stdout}`);
    const afterStatus = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
    assert.equal(afterStatus.registry_loaded_at, beforeStatus.registry_loaded_at);
    assert.equal(afterStatus.peer.label, "mac");
    assert.equal(afterStatus.peer.channel_id, "2345678901");
    assert.match(afterStatus.registry_error.message, /machine\.label/);
  }

  injectMessage(workspace, "owner-after-missing-machine", { id: OWNER_ID, username: "Owner" });
  await waitFor(() => demo.events.length > 0, () => `owner message after missing-machine reload:\n${router.stdout}`);
  assert.deepEqual(demo.events.map(event => event.message_id), ["owner-after-missing-machine"]);
});
