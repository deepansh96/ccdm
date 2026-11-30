import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";

import { bridgeChildEnv, collectProcess, createBridgeWorkspace } from "./bridge.js";
import { spawnWithCtrlBreak } from "./platform.js";
import { runNodeEntrypoint, scaledTimeout } from "./runner.js";
import { seedRegistry, updateState } from "./state.js";
import { registerTeardownCallback } from "./teardown.js";

const WIN32 = process.platform === "win32";
const { nextPeerToken, registerBotUserInState, resolveBotUser } = createRequire(import.meta.url)("./fake-discord-bots.cjs");

export const OWNER_ID = "owner-id";
export const ROOT_TOKEN = "root-bot-token";

function readRootToken(workspace) {
  const envFile = path.join(workspace.homeDir, ".claude/channels/discord/.env");
  if (!fs.existsSync(envFile)) return null;
  const match = /^DISCORD_BOT_TOKEN=(.+)$/m.exec(fs.readFileSync(envFile, "utf8"));
  return match ? match[1].trim() : null;
}

// A router-transport Claude project, a router-transport Codex project, and an
// unmigrated Claude project that still names its former pool bot. Neither
// Claude nor Codex has a pool mode, so the Router routes all three.
export function routerRegistry(overrides = {}) {
  return {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    pool: [{ id: "bot2", token: "pool-bot-token", app_id: "pool-app-id" }],
    projects: {
      demo: { channel_id: "demo-channel", type: "claude", transport: "router", guest_user_ids: ["guest-id"] },
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
      legacy: { channel_id: "legacy-channel", type: "claude", bot_id: "bot2" },
      ...overrides,
    },
  };
}

// Root's Discord state holds the only bot token, which the Router reads.
export function writeRootToken(workspace, token = ROOT_TOKEN) {
  const rootStateDir = path.join(workspace.homeDir, ".claude/channels/discord");
  fs.mkdirSync(rootStateDir, { recursive: true, mode: 0o700 });
  const envFile = path.join(rootStateDir, ".env");
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, `DISCORD_BOT_TOKEN=${token}\n`, { mode: 0o600 });
}

export function registerBotUser(workspace, token, botUser) {
  const discordStateDir = workspace.discordStateDir ?? workspace.stateDir;
  let registered;
  updateState(discordStateDir, (state) => {
    registered = registerBotUserInState(state, token, botUser);
  });
  return registered;
}

export function createRouterWorkspace(registry = routerRegistry(), options = {}) {
  const workspace = createBridgeWorkspace(options);
  const token = options.token ?? ROOT_TOKEN;
  writeRootToken(workspace, token);
  if (options.botUser) registerBotUser(workspace, token, options.botUser);
  seedRegistry(workspace, registry);
  return workspace;
}

// Creates a second isolated Test Workspace (own repo, registry, home, bot token,
// and Router state) that shares `baseWorkspace`'s Contract-Checking Fake Discord
// as a distinct bot user. Each Router starts and stops on its own through
// `startRouter(workspace)` and `running.stop()`.
export function createPeerWorkspace(baseWorkspace, registry = routerRegistry(), options = {}) {
  const discordStateDir = baseWorkspace.discordStateDir ?? baseWorkspace.stateDir;
  const workspace = createBridgeWorkspace({ ...options, discordStateDir });
  let token = options.token;
  let botUser;
  updateState(discordStateDir, (state) => {
    // Ensure the base workspace's token claims its identity first, even if the
    // peer Router starts before the base Router.
    const baseToken = readRootToken(baseWorkspace);
    if (baseToken) resolveBotUser(state, baseToken);
    token ||= nextPeerToken(state);
    botUser = options.botUser
      ? registerBotUserInState(state, token, options.botUser)
      : resolveBotUser(state, token);
  });
  writeRootToken(workspace, token);
  seedRegistry(workspace, registry);
  return Object.freeze({ ...workspace, botToken: token, botUser: Object.freeze(botUser) });
}

const ipc = () => createRequire(import.meta.url)("../../../scripts/platform/ipc.js");

// The path a raw socket connects to right now.
export function routerSocketPath(workspace) {
  return typeof workspace.socketPath === "function" ? workspace.socketPath().path : workspace.socketPath;
}

// Makes `server` the workspace's Router: on Windows it publishes a pipe name and
// a secret as the real one does. Returns the secret (null on POSIX).
export async function listenAsRouter(workspace, server) {
  fs.mkdirSync(workspace.routerStateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await new Promise((resolve) => server.listen(workspace.socketPath, resolve));
    return null;
  }
  const { pipe, secret } = ipc().publishPipe(workspace.routerStateDir, "router");
  await new Promise((resolve) => server.listen(pipe, resolve));
  return secret;
}

// A fake Router's answer to the client's proof frame.
export function proofReply(frame, secret) {
  return { type: "server_proof_ok", proof: ipc().serverProof(secret, frame.nonce) };
}

// Hard-stops a Router; the kill a crash looks like.
export function killRouter(running) {
  if (process.platform === "win32") running.child.kill("SIGKILL");
  else process.kill(-running.child.pid, "SIGKILL");
}

// Launchers find node through CCDM_ROUTER_NODE, since the fixture PATH has none.
export function routerEnv(workspace, extraEnv = {}) {
  return bridgeChildEnv(workspace, { CCDM_ROUTER_STATE_DIR: workspace.routerStateDir, CCDM_ROUTER_NODE: process.execPath,
    ...extraEnv });
}

// A launcher writes the per-project key before starting a session.
export function writeProjectKey(workspace, project, key) {
  const keysDir = path.join(workspace.routerStateDir, "keys");
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(keysDir, `${project}.key`), `${key}\n`, { mode: 0o600 });
}

export function runRouterCli(workspace, args, options = {}) {
  return runNodeEntrypoint(workspace, "scripts/router.js", { args, env: routerEnv(workspace), ...options });
}

// Agent Message tests shrink a timeout minute with
// CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS. On a loaded Windows runner a request
// can expire before the Router delivers it (dropped by design), or before the
// test has finished its setup, so there every test minute, and every wait or
// window tied to it, is AGENT_TIME_FACTOR times longer. Elsewhere it is unchanged.
export const AGENT_TIME_FACTOR = WIN32 ? 4 : 1;

// Scales a plain duration in ms tied to the Agent Message test minute.
export function agentScaledMs(ms) {
  return ms * AGENT_TIME_FACTOR;
}

// The CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS value for a test minute of `ms`.
export function agentMinuteMs(ms) {
  return String(agentScaledMs(ms));
}

// `env` adds to the Router's environment (rate-limit bounds).
export async function startRouter(workspace, { env: extraEnv = {}, waitForReady = true } = {}) {
  const env = routerEnv(workspace, extraEnv);
  const command = [process.execPath, path.join(workspace.repoDir, "scripts/router.js"), "serve"];
  const child = spawn(command[0], command.slice(1), {
    cwd: workspace.repoDir,
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const running = collectProcess(child, { command, cwd: workspace.repoDir, detached: true, env }, workspace);
  registerTeardownCallback(() => running.stop(), () => running.stopSync());
  if (waitForReady) {
    await running.waitForOutput(/router ready/);
  } else {
    await waitFor(
      async () => {
        const res = await runRouterCli(workspace, ["status", "--json"]);
        return res.exitCode === 0 ? res : null;
      },
      () => `router socket listening:\n${running.stdout}\n${running.stderr}`,
      10000,
    );
  }
  return running;
}

// Each project gets its webhook and key, then the Router starts.
export async function routerWithWebhooks(workspace, projects, options = {}) {
  for (const project of projects) {
    const result = await runRouterCli(workspace, ["ensure-webhook", project]);
    if (result.exitCode !== 0) throw new Error(`ensure-webhook ${project} failed: ${result.stderr || result.stdout}`);
    writeProjectKey(workspace, project, `${project}-key`);
  }
  return startRouter(workspace, options);
}

// A scripted session: the shared client library, loaded from the Test Workspace.
// `env` stands in for the session process environment (reconnect backoff bounds).
export async function connectSession(workspace, project, key, { env = {} } = {}) {
  const { RouterClient } = createRequire(import.meta.url)(path.join(workspace.repoDir, "scripts/router/client.js"));
  const client = new RouterClient({ socketPath: workspace.socketPath, project, key, role: "project", env });
  const events = [];
  client.on("event", (event) => events.push(event));
  const scope = await client.connect();
  registerTeardownCallback(() => client.close());
  return { client, events, scope };
}

// A raw socket for adversarial frames a well-behaved client can't produce.
// `send` takes a frame object or a literal line; `frames` collects every
// parsed frame the Router sends back; `closed` resolves when the Router hangs up.
export async function rawRouterSocket(workspace) {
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
  return {
    frames,
    closed,
    send(frame) {
      socket.write(typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`);
    },
  };
}

export async function waitFor(predicate, describe, timeoutMs = 5000) {
  const deadline = Date.now() + scaledTimeout(timeoutMs);
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${describe()}`);
}

// Fetches a URL the way a session process would, through the fake CDN.
export function fetchThroughFakeCdn(workspace, url) {
  const script = `fetch(${JSON.stringify(url)}).then(async r => process.stdout.write(JSON.stringify({ status: r.status, body: await r.text() })))`;
  const output = execFileSync(process.execPath, ["-e", script], { cwd: workspace.repoDir, env: routerEnv(workspace), encoding: "utf8", windowsHide: true });
  return JSON.parse(output);
}

// Root's key lives beside the project keys under a name no project can take.
export function writeRootKey(workspace, key) {
  const keysDir = path.join(workspace.routerStateDir, "keys");
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(keysDir, ".root.key"), `${key}\n`, { mode: 0o600 });
}

// The Gateway's view of thread channels: `{ id: { type, parentId, parentType? } }`.
export function seedThreads(workspace, threads) {
  updateState(workspace.discordStateDir ?? workspace.stateDir, (state) => {
    state.fixtures.discord.threads ||= {};
    for (const [id, thread] of Object.entries(threads)) state.fixtures.discord.threads[id] = { id, ...thread };
  });
}

// A thread session's key, `keys/.thread-<thread_id>.key`.
export function writeThreadKey(workspace, threadId, key) {
  const keysDir = path.join(workspace.routerStateDir, "keys");
  fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(keysDir, `.thread-${threadId}.key`), `${key}\n`, { mode: 0o600 });
}

// A raw `thread` hello, writing its key first unless `key` is given. Resolves
// once the Router answers; `hello` is that answer, `events` the pushed events,
// and `request(op, args)` sends a request and resolves with its response.
export async function connectThread(workspace, { project = "demo", threadId, provider = "claude", key, listener } = {}) {
  if (key === undefined) {
    key = `${threadId}-key`;
    writeThreadKey(workspace, threadId, key);
  }
  const socket = await rawRouterSocket(workspace);
  socket.send({ type: "hello", v: 1, role: "thread", project, thread_id: threadId, provider, key,
    ...(listener === undefined ? {} : { listener }) });
  const hello = await waitFor(() => socket.frames.find((frame) => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `thread ${threadId} hello: ${JSON.stringify(socket.frames)}`);
  let requests = 0;
  return {
    ...socket,
    hello,
    get events() { return socket.frames.filter((frame) => frame.type === "event"); },
    async request(op, args) {
      const id = `request-${++requests}`;
      socket.send({ type: "request", id, op, args });
      return waitFor(() => socket.frames.find((frame) => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(socket.frames)}`);
    },
  };
}

// A scripted root session: the shared client library in `role: "root"`.
export async function connectRoot(workspace, key) {
  const { RouterClient } = createRequire(import.meta.url)(path.join(workspace.repoDir, "scripts/router/client.js"));
  const client = new RouterClient({ socketPath: workspace.socketPath, key, role: "root" });
  const events = [];
  client.on("event", (event) => events.push(event));
  const scope = await client.connect();
  registerTeardownCallback(() => client.close());
  return { client, events, scope };
}

// A stand-in Router that answers `router status` but refuses every other
// hello, so a root launch passes its health check and then fails its hello.
export async function startRefusingRouter(workspace) {
  let secret = null;
  const server = net.createServer((socket) => {
    let buffer = "";
    const reply = (frame) => socket.write(`${JSON.stringify(frame)}\n`);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (frame.type === "server_proof") reply(proofReply(frame, secret));
        else if (frame.type === "hello" && frame.role === "status") reply({ type: "hello_ok", v: 1, scope: null });
        else if (frame.type === "hello") {
          reply({ type: "hello_error", v: 1, error: { code: "unauthorized", message: "refused" } });
          socket.end();
        } else if (frame.type === "request") {
          reply({ type: "response", id: frame.id, ok: true, result: {
            gateway: "ready", registry_loaded_at: null, sessions: [], projects: [], scope_violations: [] } });
        }
      }
    });
  });
  secret = await listenAsRouter(workspace, server);
  registerTeardownCallback(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

// A Router that can be sent Ctrl+Break (see sendCtrlBreak in platform.js).
export async function startRouterWithConsole(workspace, { env: extraEnv = {} } = {}) {
  const env = routerEnv(workspace, extraEnv);
  const command = [process.execPath, path.join(workspace.repoDir, "scripts/router.js"), "serve"];
  const child = spawnWithCtrlBreak(command[0], command.slice(1), { cwd: workspace.repoDir, env, stdio: ["pipe", "pipe", "pipe"] });
  const running = collectProcess(child, { command, cwd: workspace.repoDir, env }, workspace);
  registerTeardownCallback(() => running.stop(), () => running.stopSync());
  await running.waitForOutput(/router ready/);
  return running;
}

const bridgeRouters = new WeakMap();

function readWorkspaceRegistry(workspace) {
  const file = path.join(workspace.repoDir, "registry.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

// Every Codex bridge is a Router client. `startBridge` serves `project`
// (default `alpha`, a Codex project in `channelId`) through a Router it starts
// once per Test Workspace: it registers the project (keeping any entry the
// test seeded), ensures its webhook, and writes a fresh launch key, as
// start-codex-session.sh does. The first allowed user is the owner and the
// rest are the project's guests. `root: true` starts root's bridge instead,
// with `channelId` among the registry's root channels. Returns the running
// bridge; `bridge.router` is the running Router.
export async function startBridge(workspace, options = {}) {
  const project = options.project ?? "alpha";
  const channelId = options.channelId ?? "channel-id";
  const allowed = options.allowedUserIds ?? [options.allowedUserId ?? "allowed-user-id"];
  const [owner, ...guests] = allowed;
  const registry = readWorkspaceRegistry(workspace);
  registry.discord_user_id ??= owner;
  registry.guild_id ??= options.guildId ?? "guild-id";
  registry.projects ??= {};
  if (options.root) {
    registry.root_channels = [...new Set([...(registry.root_channels ?? []), channelId])];
    if (options.rootBotAppId) registry.root_bot_app_id ??= options.rootBotAppId;
  } else {
    registry.projects[project] = {
      type: "codex",
      channel_id: channelId,
      path: options.projectDir ?? workspace.repoDir,
      screen_name: `${project}_codex`,
      ...(guests.length ? { guest_user_ids: guests } : {}),
      ...(registry.projects[project] ?? {}),
    };
  }
  seedRegistry(workspace, registry);
  writeRootToken(workspace);

  if (!options.root && !registry.projects[project].webhook_id) {
    const result = await runRouterCli(workspace, ["ensure-webhook", project]);
    if (result.exitCode !== 0) throw new Error(`ensure-webhook ${project} failed: ${result.stderr || result.stdout}`);
  }
  const key = randomBytes(16).toString("hex");
  if (options.root) writeRootKey(workspace, key);
  else writeProjectKey(workspace, project, key);
  if (!bridgeRouters.has(workspace)) bridgeRouters.set(workspace, startRouter(workspace, { env: options.routerEnv }));
  const router = await bridgeRouters.get(workspace);

  const keyFile = path.join(workspace.routerStateDir, "keys", options.root ? ".root.key" : `${project}.key`);
  const env = routerEnv(workspace, {
    ALLOWED_USER_IDS: allowed.join(","),
    CCDM_ROUTER_KEY_FILE: keyFile,
    ...(options.root ? { CCDM_ROUTER_ROLE: "root" } : { CCDM_CODEX_PROJECT: project }),
    CHANNEL_ID: channelId,
    PROJECT_DIR: options.projectDir ?? workspace.repoDir,
    ...(options.botAppId ? { BOT_APP_ID: options.botAppId } : {}),
    ROOT_BOT_APP_ID: options.rootBotAppId ?? "root-bot-app-id",
    WS_PORT: String(options.port),
    // On Windows a fixture on PATH is not a candidate for the Codex resolver.
    ...(WIN32 ? { CCDM_CODEX_PATH: path.join(workspace.fixtureDir, "codex.exe") } : {}),
    ...(options.env ?? {}),
  });
  const command = [process.execPath, path.join(workspace.repoDir, "scripts/codex-bridge.js"), ...(options.args ?? [])];
  // Windows: stdin is a pipe to close, unless the bridge is to get Ctrl+Break,
  // whose launcher keeps its stdin for itself (see spawnWithCtrlBreak).
  const child = WIN32 && options.ctrlBreak
    ? spawnWithCtrlBreak(command[0], command.slice(1), { cwd: workspace.repoDir, env, stdio: ["pipe", "pipe", "pipe"] })
    : spawn(command[0], command.slice(1), {
      cwd: workspace.repoDir,
      detached: true,
      env,
      stdio: [options.stdin ?? (WIN32 ? "pipe" : "ignore"), "pipe", "pipe"],
      windowsHide: true,
    });
  const running = collectProcess(child, { command, cwd: workspace.repoDir, detached: true, env }, workspace);
  if (WIN32 && !options.ctrlBreak) stopByClosingStdin(running);
  registerTeardownCallback(() => running.stop(), () => running.stopSync());
  running.router = router;
  return running;
}

// Windows has no SIGTERM, so `stop` asks as a launcher would: stdin closes. A
// bridge that does not go in time is then killed.
function stopByClosingStdin(running) {
  const kill = running.stop;
  running.stop = async () => {
    const { child, closed } = running;
    if (child.exitCode !== null || child.signalCode) return closed;
    child.stdin.end();
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(true), scaledTimeout(10000)); });
    const late = await Promise.race([closed.then(() => false), timedOut]);
    clearTimeout(timer);
    return late ? kill() : closed;
  };
}
