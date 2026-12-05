import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage, waitForState } from "./support/bridge.js";
import { platformGate } from "./support/platform.js";
import { OWNER_ID, createRouterWorkspace, routerEnv, routerRegistry, routerWithWebhooks, runRouterCli } from "./support/router.js";
import { runScript } from "./support/runner.js";
import { startFakeHost } from "./support/session-fixture.js";
import { readState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

test.afterEach(cleanup);

const SESSION_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ROOT_CHANNEL = "root-channel";
const PROJECT_CHANNEL = "demo-channel";

function fakeAgyBin(workspace) {
  const fake = path.join(workspace.repoDir, "tests/e2e/support/fake-agy.cjs");
  if (process.platform === "win32") return fake;
  const bin = path.join(workspace.tmpRoot, "agy-bin", "agy");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nexec /bin/bash -p -c 'exec -a agy "$0" "$@"' '${process.execPath}' '${fake}' "$@"\n`,
  );
  fs.chmodSync(bin, 0o755);
  return bin;
}

function agyPlan(workspace, plan) {
  fs.writeFileSync(path.join(workspace.stateDir, "agy-plan.json"), `${JSON.stringify(plan)}\n`);
}

function agyEvents(workspace) {
  const file = path.join(workspace.stateDir, "agy.ndjson");
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
}

const clientRequests = (workspace, method) => agyEvents(workspace)
  .filter((event) => event.event === "client" && event.message.method === method)
  .map((event) => event.message);

const promptTexts = (workspace) => clientRequests(workspace, "session/prompt")
  .map((message) => message.params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n"));

const botMessages = (state, channelId = null) => (state.fixtures.discord.messages || [])
  .filter((message) => !message.webhookId && (channelId === null || message.channelId === channelId));

const fakeHosts = new WeakMap();
async function backendEnv(workspace) {
  if (process.platform !== "win32") return {};
  if (!fakeHosts.has(workspace)) fakeHosts.set(workspace, await startFakeHost(workspace, { env: routerEnv(workspace) }));
  return fakeHosts.get(workspace).env;
}

function geminiRootWorkspace(extraRegistry = {}) {
  const registry = {
    ...routerRegistry({
      demo: {
        channel_id: PROJECT_CHANNEL,
        type: "claude",
        transport: "router",
        screen_name: "demo_claude",
        session_id: null,
        pid: null,
      },
    }),
    root_channels: [ROOT_CHANNEL],
    root_bot_app_id: "fixture-bot-user-id",
    ...extraRegistry,
  };
  const workspace = createRouterWorkspace(registry);
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const loaded = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  loaded.projects.demo.path = workspace.tmpDir;
  fs.writeFileSync(registryFile, `${JSON.stringify(loaded, null, 2)}\n`);
  return workspace;
}

async function restartRootGemini(workspace, args = [], extraEnv = {}) {
  return runScript(workspace, "restart-root-gemini-agent.sh", {
    args,
    env: routerEnv(workspace, { ...await backendEnv(workspace), CCDM_AGY_BIN: fakeAgyBin(workspace), ...extraEnv }),
    timeoutMs: 30000,
  });
}

test("restart-root --provider gemini serves root channels and project mentions with signed channel scopes and answers /model", async () => {
  const workspace = geminiRootWorkspace({
    root_gemini_model: "gemini-3.8-flash",
    root_gemini_effort: "medium",
  });
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { reply: "root channel answer" },
      { reply: "project mention answer" },
      {
        mcpCalls: [{
          name: "reply",
          withScopeToken: true,
          args: { text: "forged", channel_id: PROJECT_CHANNEL, channel_scope_token: "forged.token" },
        }],
        reply: "valid fallback reply",
      },
    ],
  });
  await routerWithWebhooks(workspace, ["demo"]);

  const started = await restartRootGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);
  assert.match(started.stdout, /Root bridge connected to the Router/);
  assert.match(started.stdout, /Restarted root Gemini agent/);

  const status = await runRouterCli(workspace, ["status"]);
  assert.match(status.stdout, /root root scope=null connected=/);

  const [created] = clientRequests(workspace, "session/new");
  assert.deepEqual(created.params.mcpServers.map((server) => server.name), ["discord-root"]);
  const mcpEnv = Object.fromEntries(created.params.mcpServers[0].env.map(({ name, value }) => [name, value]));
  assert.equal(mcpEnv.CCDM_ROUTER_ROLE, "root");
  assert.equal(mcpEnv.DISCORD_CHANNEL_OVERRIDE, "1");
  assert.ok(mcpEnv.DISCORD_CHANNEL_SCOPE_FILE);
  assert.match(created.params._meta.antigravity.systemPrompt.append, /discord-root/);
  assert.match(created.params._meta.antigravity.systemPrompt.append, /channel_scope_token/);
  assert.doesNotMatch(created.params._meta.antigravity.systemPrompt.append, /send_agent_request|create_thread/);

  await waitForState(workspace, () => Boolean(agyEvents(workspace).find((e) => e.event === "mcp-tools")), 15000);
  const mcpTools = agyEvents(workspace).find((e) => e.event === "mcp-tools");
  assert.ok(mcpTools.tools.includes("reply"));
  assert.equal(mcpTools.tools.includes("create_thread"), false);
  assert.equal(mcpTools.tools.includes("send_agent_request"), false);

  assert.deepEqual(
    clientRequests(workspace, "session/set_config_option").map((m) => [m.params.configId, m.params.value]),
    [["model", "gemini-3.8-flash"], ["thought_level", "medium"]],
  );

  // 1. /model answered directly by the bridge without starting an ACP turn.
  injectDiscordMessage(workspace, { id: "m-model", channelId: ROOT_CHANNEL, content: "/model", author: { id: OWNER_ID, username: "Owner" } });
  const afterModel = await waitForState(workspace, (next) => botMessages(next, ROOT_CHANNEL).length === 1, 15000);
  assert.match(botMessages(afterModel, ROOT_CHANNEL)[0].content, /Provider: gemini\nModel: gemini-3\.8-flash \(launch\)\nThinking: medium \(launch\)/);
  assert.equal(promptTexts(workspace).length, 0);

  // 2. Normal message in the root channel.
  injectDiscordMessage(workspace, { id: "m-root-1", channelId: ROOT_CHANNEL, content: "list projects", author: { id: OWNER_ID, username: "Owner" } });
  const afterRoot = await waitForState(workspace, (next) => botMessages(next, ROOT_CHANNEL).length === 2, 15000);
  assert.equal(botMessages(afterRoot, ROOT_CHANNEL)[1].content, "root channel answer");
  assert.match(promptTexts(workspace)[0], /channel_id: root-channel/);
  assert.match(promptTexts(workspace)[0], /channel_scope_token: /);

  // 3. Owner mention in a registered project channel routes to root and replies in that project channel.
  injectDiscordMessage(workspace, {
    id: "m-proj-1",
    channelId: PROJECT_CHANNEL,
    content: "<@fixture-bot-user-id> restart demo",
    author: { id: OWNER_ID, username: "Owner" },
  });
  const afterMention = await waitForState(workspace, (next) => botMessages(next, PROJECT_CHANNEL).length === 1, 15000);
  assert.equal(botMessages(afterMention, PROJECT_CHANNEL)[0].content, "project mention answer");
  assert.match(promptTexts(workspace)[1], /channel_id: demo-channel/);
  assert.match(promptTexts(workspace)[1], /Message:\nrestart demo/);

  // 4. Forged channel_scope_token is denied by the scoped MCP server, while the valid token succeeds.
  injectDiscordMessage(workspace, { id: "m-root-2", channelId: ROOT_CHANNEL, content: "check scope", author: { id: OWNER_ID, username: "Owner" } });
  const afterForged = await waitForState(workspace, (next) => botMessages(next, ROOT_CHANNEL).length === 3, 15000);
  assert.equal(botMessages(afterForged, ROOT_CHANNEL)[2].content, "valid fallback reply");
  assert.equal(botMessages(afterForged, PROJECT_CHANNEL).length, 1);
  const forgedCall = agyEvents(workspace).find((e) => e.event === "mcp-call" && e.args?.text === "forged");
  assert.ok(forgedCall?.result?.isError || forgedCall?.error, "forged channel_scope_token must be rejected");
});

test("restart-root --provider gemini runs queued multi-channel root messages one per turn", async () => {
  const workspace = geminiRootWorkspace();
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { delayMs: 800, reply: "first in root" },
      { reply: "second in project" },
    ],
  });
  await routerWithWebhooks(workspace, ["demo"]);

  const started = await restartRootGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  injectDiscordMessage(workspace, { id: "q-1", channelId: ROOT_CHANNEL, content: "slow root task", author: { id: OWNER_ID, username: "Owner" } });
  await waitForState(workspace, () => promptTexts(workspace).length === 1, 15000);
  injectDiscordMessage(workspace, {
    id: "q-2",
    channelId: PROJECT_CHANNEL,
    content: "<@fixture-bot-user-id> project task",
    author: { id: OWNER_ID, username: "Owner" },
  });

  const done = await waitForState(
    workspace,
    (next) => botMessages(next, ROOT_CHANNEL).length === 1 && botMessages(next, PROJECT_CHANNEL).length === 1,
    15000,
  );
  assert.equal(botMessages(done, ROOT_CHANNEL)[0].content, "first in root");
  assert.equal(botMessages(done, PROJECT_CHANNEL)[0].content, "second in project");
  assert.equal(promptTexts(workspace).length, 2);
});

test("restart-root --provider gemini resolves root_gemini_account, --account, and ROOT_GEMINI_HOME and refuses bad settings before teardown", platformGate("posix", "multi-home Gemini accounts are POSIX-only"), async () => {
  const workspace = geminiRootWorkspace();
  const rootAccountHome = path.join(workspace.homeDir, ".agy-root");
  const flagAccountHome = path.join(workspace.homeDir, ".agy-flag");
  const overrideHome = path.join(workspace.homeDir, ".agy-override");
  for (const dir of [rootAccountHome, flagAccountHome, overrideHome]) fs.mkdirSync(dir, { recursive: true });

  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.gemini_accounts = {
    "agy-root": rootAccountHome,
    "agy-flag": flagAccountHome,
  };
  registry.root_gemini_account = "agy-root";
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);

  agyPlan(workspace, { checkShellHome: true, sessionIds: [SESSION_ID, SESSION_ID, SESSION_ID] });
  await routerWithWebhooks(workspace, ["demo"]);

  const fromRegistry = await restartRootGemini(workspace);
  assert.equal(fromRegistry.exitCode, 0, fromRegistry.stderr || fromRegistry.stdout);
  let spawns = agyEvents(workspace).filter((e) => e.event === "spawn");
  assert.equal(fs.realpathSync(spawns.at(-1).home), fs.realpathSync(rootAccountHome));
  const shellEvent = agyEvents(workspace).find((e) => e.event === "shell");
  assert.equal(fs.realpathSync(shellEvent.zsh), fs.realpathSync(workspace.homeDir));

  const fromFlag = await restartRootGemini(workspace, ["--account", "agy-flag"]);
  assert.equal(fromFlag.exitCode, 0, fromFlag.stderr || fromFlag.stdout);
  spawns = agyEvents(workspace).filter((e) => e.event === "spawn");
  assert.equal(fs.realpathSync(spawns.at(-1).home), fs.realpathSync(flagAccountHome));

  const fromOverride = await restartRootGemini(workspace, [], { ROOT_GEMINI_HOME: overrideHome });
  assert.equal(fromOverride.exitCode, 0, fromOverride.stderr || fromOverride.stdout);
  spawns = agyEvents(workspace).filter((e) => e.event === "spawn");
  assert.equal(fs.realpathSync(spawns.at(-1).home), fs.realpathSync(overrideHome));

  // Refuses unknown account before tearing down the live root_agent session.
  const beforePid = readState(workspace.stateDir).fixtures.tmux.sessions.root_agent.pid;
  assert.ok(beforePid);
  const bad = await restartRootGemini(workspace, ["--account", "no-such-account"]);
  assert.notEqual(bad.exitCode, 0);
  assert.match(`${bad.stdout}\n${bad.stderr}`, /not an alias in gemini_accounts/);
  assert.equal(readState(workspace.stateDir).fixtures.tmux.sessions.root_agent.pid, beforePid);

  // Refuses invalid effort before teardown.
  const badEffort = await restartRootGemini(workspace, [], { GEMINI_EFFORT: "bogus" });
  assert.notEqual(badEffort.exitCode, 0);
  assert.match(`${badEffort.stdout}\n${badEffort.stderr}`, /Invalid root_gemini_effort/);
  assert.equal(readState(workspace.stateDir).fixtures.tmux.sessions.root_agent.pid, beforePid);
});

test("Windows refuses a non-home root_gemini_account or ROOT_GEMINI_HOME before launching", platformGate("win32", "the refusal exists only on Windows"), async () => {
  const workspace = geminiRootWorkspace();
  const otherHome = path.join(workspace.tmpRoot, "agy-root-other");
  fs.mkdirSync(otherHome, { recursive: true });
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.gemini_accounts = { "agy-root": otherHome };
  registry.root_gemini_account = "agy-root";
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  await routerWithWebhooks(workspace, ["demo"]);

  const fromAccount = await restartRootGemini(workspace);
  assert.equal(fromAccount.exitCode, 1);
  assert.match(fromAccount.stderr, /Gemini account 'agy-root' home '.*' is not your own home; agy on Windows does not take its account from HOME/);
  assert.deepEqual(agyEvents(workspace), []);

  const fromOverride = await restartRootGemini(workspace, [], { ROOT_GEMINI_HOME: otherHome });
  assert.equal(fromOverride.exitCode, 1);
  assert.match(fromOverride.stderr, /ROOT_GEMINI_HOME home '.*' is not your own home; agy on Windows does not take its account from HOME/);
  assert.deepEqual(agyEvents(workspace), []);
});

test("restart-root --provider gemini respects registry auto-compact settings, keeps auto-compact notices in primary root channel, and names ROOT_GEMINI_CHANNEL_ID on multi-channel refusal", async () => {
  const workspace = geminiRootWorkspace({
    gemini_auto_compact_pct: 50,
  });
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { usage: { used: 600000, size: 1000000 }, reply: "project mention answer" },
    ],
  });
  await routerWithWebhooks(workspace, ["demo"]);

  const started = await restartRootGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  // Trigger auto-compaction from a project-channel mention: notices must stay in ROOT_CHANNEL.
  injectDiscordMessage(workspace, {
    id: "m-compact-proj",
    channelId: PROJECT_CHANNEL,
    content: "<@fixture-bot-user-id> heavy project check",
    author: { id: OWNER_ID, username: "Owner" },
  });
  const afterCompact = await waitForState(
    workspace,
    (next) => botMessages(next, ROOT_CHANNEL).some((m) => m.content === "Auto-compaction complete."),
    15000,
  );
  assert.deepEqual(botMessages(afterCompact, PROJECT_CHANNEL).map((m) => m.content), ["project mention answer"]);
  assert.ok(botMessages(afterCompact, ROOT_CHANNEL).some((m) => m.content.startsWith("Auto-compaction started")));

  // Invalid gemini_auto_compact_pct and ambiguous multi-channel config are refused before teardown.
  const beforePid = readState(workspace.stateDir).fixtures.tmux.sessions.root_agent.pid;
  assert.ok(beforePid);
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.gemini_auto_compact_pct = 150;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  const badCompact = await restartRootGemini(workspace);
  assert.notEqual(badCompact.exitCode, 0);
  assert.match(`${badCompact.stdout}\n${badCompact.stderr}`, /Invalid gemini_auto_compact_pct/);
  assert.equal(readState(workspace.stateDir).fixtures.tmux.sessions.root_agent.pid, beforePid);

  registry.gemini_auto_compact_pct = 50;
  registry.root_channels = [ROOT_CHANNEL, "second-root-channel"];
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  const ambiguous = await restartRootGemini(workspace);
  assert.notEqual(ambiguous.exitCode, 0);
  assert.match(`${ambiguous.stdout}\n${ambiguous.stderr}`, /ROOT_GEMINI_CHANNEL_ID/);
  assert.equal(readState(workspace.stateDir).fixtures.tmux.sessions.root_agent.pid, beforePid);
});
