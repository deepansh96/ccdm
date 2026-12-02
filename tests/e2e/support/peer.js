// Shared helpers for cross-machine Peer Agent Message E2E suites.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { injectDiscordMessage } from "./bridge.js";
import {
  OWNER_ID,
  createPeerWorkspace,
  createRouterWorkspace,
  routerEnv,
  routerSocketPath,
  runRouterCli,
  waitFor,
  writeProjectKey,
  writeThreadKey,
} from "./router.js";
import { startFakeHost } from "./session-fixture.js";
import { readState, updateState } from "./state.js";
import { registerTeardownCallback } from "./teardown.js";
import { supervisorStatus } from "./thread-supervisor.js";

export const PEER_CHANNEL_ID = "peer-channel-1";
export const MAC_TOKEN = "mac-bot-token";
export const WIN_TOKEN = "win-bot-token";
export const MAC_BOT_ID = "111222333444555666";
export const WIN_BOT_ID = "999888777666555444";

function setWorkspaceProjectPaths(workspace) {
  const regFile = path.join(workspace.repoDir, "registry.json");
  const reg = JSON.parse(fs.readFileSync(regFile, "utf8"));
  for (const project of Object.values(reg.projects)) project.path = workspace.tmpDir;
  fs.writeFileSync(regFile, `${JSON.stringify(reg, null, 2)}\n`);
}

// Creates a paired `mac` (workspaceA) and `win` (workspaceB) Router workspace
// sharing one Contract-Checking Fake Discord, with distinct bot identities and
// a configured Peer Channel.
export function createMacAndWinWorkspaces({
  macProjects = {},
  winProjects = {},
  macExtra = {},
  winExtra = {},
  macTargets = ["win:beta-win"],
  macAccepts = undefined,
  winTargets = undefined,
  winAccepts = ["mac:alpha"],
  extraMacPeers = {},
  extraWinPeers = {},
  alphaType = "claude",
  betaWinType = "codex",
  alphaExtra = {},
  betaWinExtra = {},
  setProjectPaths = false,
  createCodexDirs = false,
} = {}) {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { win: { bot_user_id: WIN_BOT_ID }, ...extraMacPeers },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: alphaType,
        transport: "router",
        ...(macTargets ? { agent_message_targets: macTargets } : {}),
        ...(macAccepts ? { agent_message_accepts: macAccepts } : {}),
        ...alphaExtra,
      },
      ...macProjects,
    },
    ...macExtra,
  }, { token: MAC_TOKEN, botUser: { id: MAC_BOT_ID, username: "mac-bot" } });

  if (setProjectPaths) setWorkspaceProjectPaths(workspaceA);
  if (createCodexDirs) fs.mkdirSync(path.join(workspaceA.homeDir, ".codex"), { recursive: true });

  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "win" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { mac: { bot_user_id: MAC_BOT_ID }, ...extraWinPeers },
    projects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: betaWinType,
        transport: "router",
        ...(winTargets ? { agent_message_targets: winTargets } : {}),
        ...(winAccepts ? { agent_message_accepts: winAccepts } : {}),
        ...betaWinExtra,
      },
      ...winProjects,
    },
    ...winExtra,
  }, { token: WIN_TOKEN, botUser: { id: WIN_BOT_ID, username: "win-bot" } });

  if (setProjectPaths) setWorkspaceProjectPaths(workspaceB);
  if (createCodexDirs) fs.mkdirSync(path.join(workspaceB.homeDir, ".codex"), { recursive: true });

  return { workspaceA, workspaceB };
}

export async function ensureWebhooks(workspace, projects) {
  for (const project of projects) {
    const result = await runRouterCli(workspace, ["ensure-webhook", project]);
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
}

// Raw Router socket client for Agent Message tests: exposes `.close()`,
// `.hello`, `.events`, and `.request(op, args, timeoutMs)`.
export async function connectAgentClient(workspace, hello, { assertHelloOk = true } = {}) {
  const socket = net.connect(routerSocketPath(workspace));
  registerTeardownCallback(() => socket.destroy());
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const frames = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  const closed = new Promise((resolve) => socket.once("close", resolve));
  const send = (frame) => socket.write(typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`);
  send({ type: "hello", v: 1, ...hello });
  const answer = await waitFor(
    () => frames.find((frame) => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `${hello.role} hello: ${JSON.stringify(frames)}`,
  );
  if (assertHelloOk) assert.equal(answer.type, "hello_ok", JSON.stringify(answer));
  let requests = 0;
  return {
    frames,
    closed,
    send,
    close() {
      socket.destroy();
      return closed;
    },
    hello: answer,
    get events() {
      return frames.filter((frame) => frame.type === "event");
    },
    async request(op, args = {}, timeoutMs = 5000) {
      const id = `request-${++requests}`;
      send({ type: "request", id, op, args });
      return waitFor(
        () => frames.find((frame) => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(frames)}`,
        timeoutMs,
      );
    },
  };
}

export async function connectAgentProject(
  workspace,
  project,
  key,
  { capabilities = ["agent_messages"], writeKey = false, assertHelloOk = true } = {},
) {
  if (writeKey) writeProjectKey(workspace, project, key);
  return connectAgentClient(workspace, {
    role: "project",
    project,
    key,
    ...(capabilities ? { capabilities } : {}),
  }, { assertHelloOk });
}

export async function connectAgentThread(workspace, {
  project,
  threadId,
  provider = "claude",
  key,
  writeKey = key === undefined,
  capabilities = ["agent_messages"],
  listener,
  assertHelloOk = true,
} = {}) {
  if (key === undefined) key = `${threadId}-key`;
  if (writeKey) writeThreadKey(workspace, threadId, key);
  return connectAgentClient(workspace, {
    role: "thread",
    project,
    thread_id: threadId,
    provider,
    key,
    ...(capabilities ? { capabilities } : {}),
    ...(listener === undefined ? {} : { listener }),
  }, { assertHelloOk });
}

// Decoded reaction emojis placed by `token` on `messageId` (optionally scoped
// to `channelId` when non-null).
export function reactionsByTokenOn(discord, channelId, messageId, token) {
  return (discord.reactions ?? [])
    .filter((r) => (channelId == null || r.channelId === channelId)
      && r.messageId === messageId
      && r.authorization === `Bot ${token}`)
    .map((r) => decodeURIComponent(r.emoji));
}

export function holdGatewayDown(workspace, botUserId) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    state.fixtures.discord.gatewayDown ||= {};
    state.fixtures.discord.gatewayDown[botUserId] = true;
  });
}

export function wakeGateway(workspace, botUserId, event = "shardResume", { timeoutMs = 5000 } = {}) {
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
    () => (readState(workspace.discordStateDir ?? workspace.stateDir).fixtures.discord.deliveredGatewayEvents ?? [])
      .filter((entry) => entry.clientUserId === botUserId && entry.event === event).length > deliveredCountBefore,
    () => `gateway ${event} delivered to ${botUserId}`,
    timeoutMs,
  );
}

export async function fenceOwnerMessage(workspace, client, channelId, id) {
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

export function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function parsePeerPart1(content) {
  const firstNl = content.indexOf("\n");
  assert.ok(firstNl > 0, `expected header line in part 1: ${JSON.stringify(content)}`);
  const secondNl = content.indexOf("\n", firstNl + 1);
  assert.ok(secondNl > firstNl, `expected JSON envelope line in part 1: ${JSON.stringify(content)}`);
  const header = content.slice(0, firstNl);
  const envelopeLine = content.slice(firstNl + 1, secondNl);
  const body = content.slice(secondNl + 1);
  return { header, envelopeLine, envelope: JSON.parse(envelopeLine), body };
}

const fakeHosts = new WeakMap();

export async function launcherEnv(workspace, extraEnv = {}) {
  if (process.platform !== "win32") return routerEnv(workspace, extraEnv);
  if (!fakeHosts.has(workspace)) {
    fakeHosts.set(workspace, await startFakeHost(workspace, { env: routerEnv(workspace) }));
  }
  return routerEnv(workspace, { ...fakeHosts.get(workspace).env, ...extraEnv });
}

export function createThread(workspace, thread = {}) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    (state.fixtures.discord.injectedThreads ||= []).push({
      type: 11,
      parentId: "alpha-channel",
      name: "fix-login",
      ownerId: OWNER_ID,
      autoArchiveDuration: 1440,
      event: "create",
      ...thread,
    });
  });
}

export async function waitForThreadState(workspace, project, threadId, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await supervisorStatus(workspace);
    const row = last.projects?.[project]?.threads?.[threadId];
    if (row && predicate(row)) return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`thread ${project}/${threadId} never matched: ${JSON.stringify(last)}`);
}
