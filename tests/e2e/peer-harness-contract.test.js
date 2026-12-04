import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage, injectDiscordReaction, runPreloadProbe } from "./support/bridge.js";
import {
  OWNER_ID,
  ROOT_TOKEN,
  connectRoot,
  connectSession,
  createPeerWorkspace,
  createRouterWorkspace,
  registerBotUser,
  routerRegistry,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
  writeRootKey,
} from "./support/router.js";
import { readState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

test.afterEach(cleanup);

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

test("two Routers on one fake both report a ready gateway as distinct bot users and route only their own project channels", async () => {
  const workspaceA = createRouterWorkspace(routerRegistry({
    alpha: { channel_id: "alpha-channel", type: "claude", transport: "router" },
  }));
  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    },
  });

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta", "beta-key");
  writeSpecialKey(workspaceA, ".supervisor.key", "sup-a-key");
  writeSpecialKey(workspaceB, ".supervisor.key", "sup-b-key");

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const statusA = await runRouterCli(workspaceA, ["status", "--json"]);
  const statusB = await runRouterCli(workspaceB, ["status", "--json"]);
  assert.equal(statusA.exitCode, 0, statusA.stderr || statusA.stdout);
  assert.equal(statusB.exitCode, 0, statusB.stderr || statusB.stdout);
  assert.equal(JSON.parse(statusA.stdout).gateway, "ready");
  assert.equal(JSON.parse(statusB.stdout).gateway, "ready");

  const supA = await connectRole(workspaceA, "supervisor", "sup-a-key");
  const supB = await connectRole(workspaceB, "supervisor", "sup-b-key");
  assert.equal(supA.hello.bot_user_id, "fixture-bot-user-id");
  assert.equal(supB.hello.bot_user_id, "fixture-bot-user-id-2");
  assert.notEqual(supA.hello.bot_user_id, supB.hello.bot_user_id);

  const alpha = await connectSession(workspaceA, "alpha", "alpha-key");
  const beta = await connectSession(workspaceB, "beta", "beta-key");

  injectDiscordMessage(workspaceA, {
    id: "owner-to-a",
    channelId: "alpha-channel",
    content: "hello alpha",
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => alpha.events.some((event) => event.event === "message" && event.message_id === "owner-to-a"),
    () => `alpha message: ${JSON.stringify(alpha.events)}`,
  );

  // Fence on B: once B receives its own message, any delivery for owner-to-a would have arrived.
  injectDiscordMessage(workspaceB, {
    id: "owner-to-b",
    channelId: "beta-channel",
    content: "hello beta",
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => beta.events.some((event) => event.event === "message" && event.message_id === "owner-to-b"),
    () => `beta message: ${JSON.stringify(beta.events)}`,
  );
  assert.deepEqual(
    beta.events.filter((event) => event.event === "message").map((event) => event.message_id),
    ["owner-to-b"],
  );

  // Fence on A: proves A received nothing for owner-to-b.
  injectDiscordMessage(workspaceA, {
    id: "owner-to-a-fence",
    channelId: "alpha-channel",
    content: "fence alpha",
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => alpha.events.some((event) => event.event === "message" && event.message_id === "owner-to-a-fence"),
    () => `alpha fence: ${JSON.stringify(alpha.events)}`,
  );
  assert.deepEqual(
    alpha.events.filter((event) => event.event === "message").map((event) => event.message_id),
    ["owner-to-a", "owner-to-a-fence"],
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.equal(discord.ready.length, 2);
  assert.deepEqual(
    discord.ready.map((entry) => entry.userId).sort(),
    ["fixture-bot-user-id", "fixture-bot-user-id-2"],
  );
});

test("bot posts and reactions from Router A cross once to Router B with A's bot user and never echo back to A", async () => {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      shared: { channel_id: "shared-channel", type: "claude", transport: "router" },
    },
  });
  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      shared: { channel_id: "shared-channel", type: "codex", transport: "router" },
    },
  });

  writeRootKey(workspaceA, "root-a-key");
  writeProjectKey(workspaceA, "shared", "shared-a-key");
  writeSpecialKey(workspaceA, ".observer.key", "obs-a-key");
  writeSpecialKey(workspaceB, ".observer.key", "obs-b-key");
  const webhookSetup = await runRouterCli(workspaceA, ["ensure-webhook", "shared"]);
  assert.equal(webhookSetup.exitCode, 0, webhookSetup.stderr || webhookSetup.stdout);

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const rootA = await connectRoot(workspaceA, "root-a-key");
  const projectA = await connectSession(workspaceA, "shared", "shared-a-key");
  const obsA = await connectRole(workspaceA, "observer", "obs-a-key");
  const obsB = await connectRole(workspaceB, "observer", "obs-b-key");

  // Router A's root bot posts a channel message (not through a webhook).
  const posted = await rootA.client.request("reply", { channel_id: "shared-channel", text: "peer envelope from A" });
  assert.ok(posted.message_id, JSON.stringify(posted));

  // Router B's observer receives it once, authored by A's bot user, with no webhook_id.
  const crossedMsg = await waitFor(
    () => obsB.events.find((event) => event.event === "message" && event.message_id === posted.message_id),
    () => `B observer message: ${JSON.stringify(obsB.events)}`,
  );
  assert.deepEqual(crossedMsg.author, { id: "fixture-bot-user-id", bot: true });
  assert.equal(crossedMsg.webhook_id, null);
  assert.equal(crossedMsg.content, "peer envelope from A");

  // Router A's root bot adds a reaction on its post; B receives it once, A does not.
  await rootA.client.request("react", { channel_id: "shared-channel", message_id: posted.message_id, emoji: "📥" });
  await waitFor(
    () => readState(workspaceA.stateDir).fixtures.discord.deliveredReactions.some(
      (entry) => entry.clientUserId === "fixture-bot-user-id-2" && entry.messageId === posted.message_id && entry.emoji === "📥",
    ),
    () => `B delivered bot reaction: ${JSON.stringify(readState(workspaceA.stateDir).fixtures.discord.deliveredReactions)}`,
  );

  // A webhook post from A's project session does NOT cross as a bot gateway post.
  const webhookReply = await projectA.client.request("reply", { channel_id: "shared-channel", text: "webhook post from A" });
  assert.ok(webhookReply.message_id);

  // Fence on BOTH A and B: once both observe this later owner message, any earlier
  // echo or duplicate would already have arrived.
  injectDiscordMessage(workspaceA, {
    id: "fence-after-bot-post",
    channelId: "shared-channel",
    content: "fence",
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => obsA.events.some((event) => event.event === "message" && event.message_id === "fence-after-bot-post")
      && obsB.events.some((event) => event.event === "message" && event.message_id === "fence-after-bot-post"),
    () => `fence on A and B: A=${JSON.stringify(obsA.events)} B=${JSON.stringify(obsB.events)}`,
  );

  // A never received its own bot post back, and B received it exactly once (and never the webhook post).
  assert.deepEqual(
    obsA.events.filter((event) => event.event === "message").map((event) => event.message_id),
    ["fence-after-bot-post"],
  );
  assert.deepEqual(
    obsB.events.filter((event) => event.event === "message").map((event) => event.message_id),
    [posted.message_id, "fence-after-bot-post"],
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.deepEqual(
    discord.deliveredMessages.filter((entry) => entry.id === posted.message_id),
    [{
      id: posted.message_id,
      clientUserId: "fixture-bot-user-id-2",
      channelId: "shared-channel",
      authorId: "fixture-bot-user-id",
      webhookId: null,
    }],
  );
  assert.deepEqual(
    discord.deliveredReactions.filter((entry) => entry.messageId === posted.message_id),
    [{
      id: "bot-reaction-1",
      clientUserId: "fixture-bot-user-id-2",
      channelId: "shared-channel",
      messageId: posted.message_id,
      emoji: "📥",
      userId: "fixture-bot-user-id",
    }],
  );
});

test("messages injected as owner, third bot, webhook, and named bot are delivered once to each client", async () => {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      shared: { channel_id: "shared-channel", type: "claude", transport: "router" },
    },
  });
  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      shared: { channel_id: "shared-channel", type: "codex", transport: "router" },
    },
  });
  registerBotUser(workspaceA, "named-bot-token", { id: "named-bot-id", username: "NamedBot" });

  writeSpecialKey(workspaceA, ".observer.key", "obs-a-key");
  writeSpecialKey(workspaceB, ".observer.key", "obs-b-key");

  await startRouter(workspaceA);
  await startRouter(workspaceB);

  const obsA = await connectRole(workspaceA, "observer", "obs-a-key");
  const obsB = await connectRole(workspaceB, "observer", "obs-b-key");

  injectDiscordMessage(workspaceA, {
    id: "inj-owner",
    channelId: "shared-channel",
    content: "from owner",
    author: { id: OWNER_ID, username: "Owner" },
  });
  injectDiscordMessage(workspaceA, {
    id: "inj-third-bot",
    channelId: "shared-channel",
    content: "from third bot",
    author: { id: "third-bot-id", username: "ThirdBot", bot: true },
  });
  injectDiscordMessage(workspaceA, {
    id: "inj-webhook",
    channelId: "shared-channel",
    content: "from webhook",
    webhookId: "external-webhook-1",
  });
  injectDiscordMessage(workspaceA, {
    id: "inj-named-bot",
    channelId: "shared-channel",
    content: "from named bot",
    asBot: "named-bot-token",
  });
  injectDiscordReaction(workspaceA, {
    id: "inj-react-third-bot",
    channelId: "shared-channel",
    messageId: "inj-owner",
    emoji: "👀",
    user: { id: "third-bot-id", username: "ThirdBot", bot: true },
  });
  injectDiscordMessage(workspaceA, {
    id: "inj-fence",
    channelId: "shared-channel",
    content: "fence",
    author: { id: OWNER_ID, username: "Owner" },
  });

  await waitFor(
    () => obsA.events.some((event) => event.event === "message" && event.message_id === "inj-fence")
      && obsB.events.some((event) => event.event === "message" && event.message_id === "inj-fence"),
    () => `both observers finished: A=${JSON.stringify(obsA.events)} B=${JSON.stringify(obsB.events)}`,
  );

  const summarize = (events) => events
    .filter((event) => event.event === "message")
    .map(({ message_id, author, webhook_id, content }) => ({ message_id, author, webhook_id, content }));

  const expected = [
    { message_id: "inj-owner", author: { id: OWNER_ID, bot: false }, webhook_id: null, content: "from owner" },
    { message_id: "inj-third-bot", author: { id: "third-bot-id", bot: true }, webhook_id: null, content: "from third bot" },
    { message_id: "inj-webhook", author: { id: "external-webhook-1", bot: true }, webhook_id: "external-webhook-1", content: "from webhook" },
    { message_id: "inj-named-bot", author: { id: "named-bot-id", bot: true }, webhook_id: null, content: "from named bot" },
    { message_id: "inj-fence", author: { id: OWNER_ID, bot: false }, webhook_id: null, content: "fence" },
  ];
  assert.deepEqual(summarize(obsA.events), expected);
  assert.deepEqual(summarize(obsB.events), expected);

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  for (const id of ["inj-owner", "inj-third-bot", "inj-webhook", "inj-named-bot"]) {
    assert.deepEqual(
      discord.deliveredMessages.filter((entry) => entry.id === id).map((entry) => entry.clientUserId).sort(),
      ["fixture-bot-user-id", "fixture-bot-user-id-2"],
    );
  }
  assert.deepEqual(
    discord.deliveredReactions.filter((entry) => entry.id === "inj-react-third-bot").map((entry) => entry.clientUserId).sort(),
    ["fixture-bot-user-id", "fixture-bot-user-id-2"],
  );
});

test("stopping and restarting one Router leaves the other connected and logs back in as the same bot user", async () => {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      alpha: { channel_id: "alpha-channel", type: "claude", transport: "router" },
    },
  }, { token: "mac-bot-token", botUser: { id: "mac-bot-id", username: "mac-bot" } });
  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    },
  }, { token: "win-bot-token", botUser: { id: "win-bot-id", username: "win-bot" } });

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta", "beta-key");
  writeSpecialKey(workspaceA, ".supervisor.key", "sup-a-key");

  const routerA1 = await startRouter(workspaceA);
  await startRouter(workspaceB);

  const supA1 = await connectRole(workspaceA, "supervisor", "sup-a-key");
  assert.equal(supA1.hello.bot_user_id, "mac-bot-id");
  const beta = await connectSession(workspaceB, "beta", "beta-key");

  // Stop Router A on its own; Router B stays connected and keeps routing.
  await routerA1.stop();
  const statusBWhileADown = await runRouterCli(workspaceB, ["status", "--json"]);
  assert.equal(statusBWhileADown.exitCode, 0, statusBWhileADown.stderr);
  assert.equal(JSON.parse(statusBWhileADown.stdout).gateway, "ready");

  injectDiscordMessage(workspaceB, {
    id: "while-a-down",
    channelId: "beta-channel",
    content: "still alive",
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => beta.events.some((event) => event.event === "message" && event.message_id === "while-a-down"),
    () => `B while A down: ${JSON.stringify(beta.events)}`,
  );

  // Restart Router A; it logs in as the same bot user and does not replay events from while it was down.
  await startRouter(workspaceA);
  const statusA2 = await runRouterCli(workspaceA, ["status", "--json"]);
  assert.equal(statusA2.exitCode, 0, statusA2.stderr);
  assert.equal(JSON.parse(statusA2.stdout).gateway, "ready");

  const supA2 = await connectRole(workspaceA, "supervisor", "sup-a-key");
  assert.equal(supA2.hello.bot_user_id, "mac-bot-id");

  const alpha = await connectSession(workspaceA, "alpha", "alpha-key");
  injectDiscordMessage(workspaceA, {
    id: "after-a-restart",
    channelId: "alpha-channel",
    content: "welcome back",
    author: { id: OWNER_ID, username: "Owner" },
  });
  await waitFor(
    () => alpha.events.some((event) => event.event === "message" && event.message_id === "after-a-restart"),
    () => `alpha after restart: ${JSON.stringify(alpha.events)}`,
  );

  const discord = readState(workspaceA.stateDir).fixtures.discord;
  assert.equal(
    discord.deliveredMessages.some((entry) => entry.id === "while-a-down" && entry.clientUserId === "mac-bot-id"),
    false,
  );
  assert.equal(
    discord.ready.filter((entry) => entry.userId === "mac-bot-id").length,
    2,
  );
});

test("the fake stays contract-checking on multi-bot paths and never echoes a single Router's own posts", async () => {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      demo: { channel_id: "demo-channel", type: "claude", transport: "router" },
    },
  });
  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    projects: {
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    },
  });

  // Malformed REST and Gateway requests are rejected and recorded in malformedRequests.
  const probe = await runPreloadProbe(workspaceA, `
    (async () => {
      const noAuthMe = await fetch("https://discord.com/api/v10/users/@me");
      const meA = await (await fetch("https://discord.com/api/v10/users/@me", {
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
      })).json();
      const meB = await (await fetch("https://discord.com/api/v10/users/@me", {
        headers: { Authorization: "Bot ${workspaceB.botToken}" },
      })).json();
      const noAuthPost = await fetch("https://discord.com/api/v10/channels/demo-channel/messages", {
        method: "POST",
        body: JSON.stringify({ content: "hi" }),
      });
      const badJsonPost = await fetch("https://discord.com/api/v10/channels/demo-channel/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
        body: "{not-json",
      });
      const emptyPost = await fetch("https://discord.com/api/v10/channels/demo-channel/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
        body: JSON.stringify({ content: "" }),
      });
      const overlongPost = await fetch("https://discord.com/api/v10/channels/demo-channel/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
        body: JSON.stringify({ content: "x".repeat(2001) }),
      });
      const noAuthReact = await fetch("https://discord.com/api/v10/channels/demo-channel/messages/m1/reactions/%F0%9F%93%A5/@me", {
        method: "PUT",
      });
      const badEmojiReact = await fetch("https://discord.com/api/v10/channels/demo-channel/messages/m1/reactions/%20/@me", {
        method: "PUT",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
      });
      const { Client } = require("discord.js");
      let loginRejected = false;
      try {
        await new Client().login("");
      } catch {
        loginRejected = true;
      }
      console.log(JSON.stringify({
        noAuthMe: noAuthMe.status,
        meA,
        meB,
        noAuthPost: noAuthPost.status,
        badJsonPost: badJsonPost.status,
        emptyPost: emptyPost.status,
        overlongPost: overlongPost.status,
        noAuthReact: noAuthReact.status,
        badEmojiReact: badEmojiReact.status,
        loginRejected,
      }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `, { CCDM_ROUTER_STATE_DIR: workspaceA.routerStateDir });
  assert.equal(probe.exitCode, 0, probe.stderr || probe.stdout);
  const checked = JSON.parse(probe.stdout.trim());
  assert.deepEqual(checked, {
    noAuthMe: 401,
    meA: { id: "fixture-bot-user-id", username: "fixture-bot", bot: true },
    meB: { id: "fixture-bot-user-id-2", username: "fixture-bot-2", bot: true },
    noAuthPost: 401,
    badJsonPost: 400,
    emptyPost: 400,
    overlongPost: 400,
    noAuthReact: 401,
    badEmojiReact: 400,
    loginRejected: true,
  });

  const malformed = readState(workspaceA.stateDir).fixtures.discord.malformedRequests;
  assert.equal(malformed.length, 8, JSON.stringify(malformed));

  // Verify direct gateway Client payload for bot-to-bot message & reaction crossing,
  // and that a single client never gets its own post/reaction echoed back.
  const crossProbe = await runPreloadProbe(workspaceB, `
    (async () => {
      const { Client } = require("discord.js");
      const clientB = new Client();
      const gotMessages = [];
      const gotReactions = [];
      clientB.on("messageCreate", (msg) => {
        gotMessages.push({
          id: msg.id,
          channelId: msg.channelId,
          content: msg.content,
          author: { id: msg.author.id, username: msg.author.username, bot: msg.author.bot },
          webhookId: msg.webhookId,
        });
      });
      clientB.on("messageReactionAdd", (reaction, user) => {
        gotReactions.push({
          channelId: reaction.message.channelId,
          messageId: reaction.message.id,
          messageAuthorId: reaction.message.author.id,
          emoji: reaction.emoji.name,
          user: { id: user.id, username: user.username, bot: user.bot },
        });
      });
      const ready = new Promise((resolve) => clientB.once("clientReady", resolve));
      await clientB.login("${workspaceB.botToken}");
      await ready;

      // Bot A posts a message and reacts to it.
      const sentRes = await fetch("https://discord.com/api/v10/channels/peer-channel/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
        body: JSON.stringify({ content: "cross-bot payload" }),
      });
      const sent = await sentRes.json();
      await fetch("https://discord.com/api/v10/channels/peer-channel/messages/" + sent.id + "/reactions/" + encodeURIComponent("📥") + "/@me", {
        method: "PUT",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
      });
      // Bot B posts its own message and reacts to it — must NOT echo back to clientB.
      const ownRes = await fetch("https://discord.com/api/v10/channels/peer-channel/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${workspaceB.botToken}" },
        body: JSON.stringify({ content: "own post from B" }),
      });
      const own = await ownRes.json();
      await fetch("https://discord.com/api/v10/channels/peer-channel/messages/" + own.id + "/reactions/" + encodeURIComponent("✅") + "/@me", {
        method: "PUT",
        headers: { Authorization: "Bot ${workspaceB.botToken}" },
      });
      // Wait for A's message and reaction, then wait for a later message from A as fence.
      const fenceRes = await fetch("https://discord.com/api/v10/channels/peer-channel/messages", {
        method: "POST",
        headers: { Authorization: "Bot ${ROOT_TOKEN}" },
        body: JSON.stringify({ content: "fence from A" }),
      });
      const fence = await fenceRes.json();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !gotMessages.some((m) => m.id === fence.id)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      clientB.destroy();
      console.log(JSON.stringify({ sentId: sent.id, fenceId: fence.id, gotMessages, gotReactions }));
    })().catch((error) => { console.error(error); process.exit(1); });
  `, { CCDM_ROUTER_STATE_DIR: workspaceB.routerStateDir });
  assert.equal(crossProbe.exitCode, 0, crossProbe.stderr || crossProbe.stdout);
  const crossed = JSON.parse(crossProbe.stdout.trim());
  assert.deepEqual(crossed.gotMessages, [
    {
      id: crossed.sentId,
      channelId: "peer-channel",
      content: "cross-bot payload",
      author: { id: "fixture-bot-user-id", username: "fixture-bot", bot: true },
      webhookId: null,
    },
    {
      id: crossed.fenceId,
      channelId: "peer-channel",
      content: "fence from A",
      author: { id: "fixture-bot-user-id", username: "fixture-bot", bot: true },
      webhookId: null,
    },
  ]);
  assert.deepEqual(crossed.gotReactions, [
    {
      channelId: "peer-channel",
      messageId: crossed.sentId,
      messageAuthorId: "fixture-bot-user-id",
      emoji: "📥",
      user: { id: "fixture-bot-user-id", username: "fixture-bot", bot: true },
    },
  ]);
});

