import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { collectProcess, injectDiscordMessage } from "./support/bridge.js";
import { PYTHON } from "./support/platform.js";
import { runScript } from "./support/runner.js";
import {
  OWNER_ID,
  createPeerWorkspace,
  agentMinuteMs,
  createRouterWorkspace,
  rawRouterSocket,
  routerEnv,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
  startRouter,
  waitFor,
  writeProjectKey,
} from "./support/router.js";
import { readState, updateState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";
import {
  startThreadHost,
  startThreadSupervisor,
  supervisorEnv,
  supervisorStateDir,
  supervisorStatus,
} from "./support/thread-supervisor.js";

test.afterEach(cleanup);

const WIN = process.platform === "win32";
const owner = { id: OWNER_ID, username: "Owner" };
const guest = { id: "guest-id", username: "Guest" };
const THREAD_A = "1700000000000405201";
const BOT_USER_ID = "fixture-bot-user-id";

function geminiReminderWorkspace() {
  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: {
        channel_id: "demo-channel",
        type: "gemini",
        transport: "router",
        guest_user_ids: ["guest-id"],
        screen_name: "demo_gemini",
        assignment_generation: "gen-demo",
        session_id: null,
        pid: null,
        agent_message_targets: ["beta", "demo"],
      },
      beta: {
        channel_id: "beta-channel",
        type: "gemini",
        transport: "router",
        guest_user_ids: ["guest-id"],
        screen_name: "beta_gemini",
        assignment_generation: "gen-beta",
        session_id: null,
        pid: null,
        agent_message_targets: ["demo"],
      },
    }),
    root_channels: ["root-channel"],
  });
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.projects.demo.path = workspace.tmpDir;
  registry.projects.beta.path = workspace.tmpDir;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  const clockFile = path.join(workspace.tmpDir, "reminder-clock");
  const stateDir = path.join(workspace.homeDir, ".local", "state", "ccdm", "conversation-reminders");
  const now = Date.now();
  return {
    workspace,
    stateDir,
    setClockMinutes: (minutes) => fs.writeFileSync(
      clockFile,
      new Date(now + minutes * 60000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ),
    env: { CCDM_REMINDER_NODE: process.execPath, CCDM_REMINDER_CLOCK_FILE: clockFile },
  };
}

function servicesEnv(context, extra = {}) {
  return WIN
    ? supervisorEnv(context.workspace, { CCDM_REMINDER_STATE_DIR: context.stateDir, PYTHONUTF8: "1", ...extra })
    : routerEnv(context.workspace, extra);
}

function fakeAgyBin(workspace) {
  const fake = path.join(workspace.repoDir, "tests/e2e/support/fake-agy.cjs");
  if (WIN) return fake;
  const bin = path.join(workspace.tmpRoot, "agy-bin", "agy");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nexec /bin/bash -p -c 'exec -a agy "$0" "$@"' '${process.execPath}' '${fake}' "$@"\n`,
  );
  fs.chmodSync(bin, 0o755);
  return bin;
}

function agyPlan(dir, plan) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agy-plan.json"), `${JSON.stringify(plan)}\n`);
}

function agyEvents(dir) {
  const file = path.join(dir, "agy.ndjson");
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
}

const promptTexts = (dir) => agyEvents(dir)
  .filter((event) => event.event === "client" && event.message.method === "session/prompt")
  .map((event) => event.message.params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n"));

const mcpCalls = (dir, name = null) => agyEvents(dir)
  .filter((event) => event.event === "mcp-call" && (name === null || event.name === name));

const turnStarts = (dir) => agyEvents(dir).filter((event) => event.event === "turn-start");
const turnEnds = (dir) => agyEvents(dir).filter((event) => event.event === "turn-end");
const steers = (dir) => agyEvents(dir).filter((event) => event.event === "steer");
const waitForTurnEnd = (dir, count, timeoutMs = 15000) => waitFor(
  () => turnEnds(dir).length >= count,
  () => `expected ${count} turn-end(s) in ${dir}, saw ${turnEnds(dir).length}`,
  timeoutMs,
);

function registeredContextFile(dir) {
  const created = agyEvents(dir)
    .find((event) => event.event === "client" && event.message?.method === "session/new")?.message;
  const env = created?.params?.mcpServers?.[0]?.env ?? [];
  return env.find((entry) => entry.name === "CCDM_REMINDER_CONTEXT_FILE")?.value ?? null;
}

async function service(context, name, extraArgs = []) {
  const result = await runScript(context.workspace, "scripts/conversation-reminder-service.py", {
    args: [name, "--project-root", context.workspace.repoDir, "--state-dir", context.stateDir, ...extraArgs],
    env: servicesEnv(context, context.env),
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

async function projectReadiness(context, project) {
  const result = await runScript(context.workspace, "scripts/conversation-reminder-readiness.py", {
    args: [project, "--json", "--project-root", context.workspace.repoDir, "--state-dir", context.stateDir],
    env: servicesEnv(context, context.env),
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

async function waitForStatus(context, predicate, description = "reminder status", timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await service(context, "status", ["--no-readiness"]);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  throw new Error(`Timed out waiting for ${description}: ${JSON.stringify(last)}`);
}

async function startReminderWorker(context, projects = ["demo", "beta"]) {
  const { workspace } = context;
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.history = Object.fromEntries(
      projects.map((name) => [`${name}-channel`, []]),
    );
  });
  await service(context, "enable");
  context.setClockMinutes(0);
  const running = runScript(workspace, "scripts/conversation-reminder-service.py", {
    args: ["run", "--project-root", workspace.repoDir, "--state-dir", context.stateDir],
    env: servicesEnv(context, context.env),
    timeoutMs: 120000,
  });
  await waitForStatus(
    context,
    (current) => projects.every((name) => current.conversations[name]?.reconciliation_status === "ready"),
    "reminder worker ready",
    20000,
  );
  return async () => {
    await service(context, "disable");
    const stopped = await running;
    assert.equal(stopped.exitCode, 0, stopped.stderr || stopped.stdout);
  };
}

function spawnGeminiBridge(context, { project, channelId, agyDir, extraEnv = {} }) {
  const { workspace } = context;
  const keyFile = path.join(workspace.routerStateDir, "keys", `${project}.key`);
  const env = servicesEnv(context, {
    CCDM_ROUTER_KEY_FILE: keyFile,
    CCDM_GEMINI_PROJECT: project,
    CHANNEL_ID: channelId,
    PROJECT_DIR: workspace.tmpDir,
    CCDM_AGY_BIN: fakeAgyBin(workspace),
    CCDM_FAKE_AGY_DIR: agyDir,
    CCDM_REMINDER_STATE_DIR: context.stateDir,
    ...extraEnv,
  });
  const child = spawn(process.execPath, [path.join(workspace.repoDir, "scripts/gemini-bridge.js")], {
    cwd: workspace.repoDir,
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const bridge = collectProcess(
    child,
    { command: [process.execPath, "scripts/gemini-bridge.js"], cwd: workspace.repoDir, detached: true, env },
    workspace,
  );
  registerTeardownCallback(() => bridge.stop());
  return bridge;
}

const eyesIn = (workspace, channelId) => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
  .filter((message) => message.channelId === channelId && message.content === "👀");

function requestGeminiThread(workspace, threadId, name) {
  const store = path.join(supervisorStateDir(workspace), "threads.sqlite3");
  execFileSync(PYTHON, ["-c", `import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=5)
db.execute("""INSERT INTO creation_requests (request_id, project, name, provider, account, model, effort,
  first_message, requester_id, requester_kind, status, thread_id, created_at)
  VALUES ('request-gemini-rem-1', 'demo', ?, 'gemini', NULL, NULL, NULL, NULL, ?, 'owner', 'pending', NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))""", (sys.argv[2], sys.argv[3]))
db.commit()`, store, name, OWNER_ID]);
  updateState(workspace.stateDir, (state) => {
    (state.fixtures.discord.injectedThreads ||= []).push({
      id: threadId,
      type: 11,
      parentId: "demo-channel",
      name,
      ownerId: BOT_USER_ID,
      autoArchiveDuration: 10080,
      event: "create",
    });
  });
}

async function waitForThreadRow(workspace, threadId, predicate = () => true, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await supervisorStatus(workspace);
    const row = last.projects?.demo?.threads?.[threadId];
    if (row && predicate(row)) return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for thread ${threadId}: ${JSON.stringify(last)}`);
}

test("Gemini channel Agent Messages leave reminder state unchanged across request/reply/notice turns (tool and text fallback) and keep armed reminders recurring", async () => {
  const context = geminiReminderWorkspace();
  const { workspace } = context;
  await routerWithWebhooks(workspace, ["demo", "beta"], {
    env: { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: agentMinuteMs(500) },
  });
  writeProjectKey(workspace, "demo", "demo-gemini-key");
  writeProjectKey(workspace, "beta", "beta-gemini-key");

  const demoAgyDir = path.join(workspace.tmpRoot, "agy-demo-1");
  const betaAgyDir = path.join(workspace.tmpRoot, "agy-beta-1");

  agyPlan(demoAgyDir, {
    turns: [
      // Turn 1 (owner): answers owner (arms demo reminder) AND sends Agent Request to beta.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Demo answered owner", conversation_disposition: "progress" }, withScopeToken: true },
          { name: "send_agent_request", args: { target: "beta", text: "Check Gemini build" }, withScopeToken: true },
        ],
      },
      // Turn 2 (Agent Reply): posts via text-reply fallback during reply-started turn.
      {
        text: "Demo fallback during reply turn",
      },
      // Turn 3 (Agent Request from beta that expires): posts via text-reply fallback, no send_agent_reply.
      {
        text: "Demo fallback during expiring request turn",
      },
    ],
  });

  agyPlan(betaAgyDir, {
    turns: [
      // Turn 1 (owner seed): no reply -> beta stays open-paused.
      {},
      // Turn 2 (Agent Request): calls MCP reply (input-needed) AND send_agent_reply.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Beta tool reply during request turn", conversation_disposition: "input-needed" }, withScopeToken: true },
          { name: "send_agent_reply", args: { text: "Gemini build is green" }, withScopeToken: true, extractRequestId: true },
        ],
      },
      // Turn 3 (owner trigger for expiring request): only sends expiring Agent Request, no reply.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: "demo", text: "Expiring check", timeout_minutes: 1 }, withScopeToken: true },
        ],
      },
      // Turn 4 (expiry notice): calls MCP reply during notice-started turn.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Beta reply during expiry notice turn", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
    ],
  });

  const demoBridge = spawnGeminiBridge(context, { project: "demo", channelId: "demo-channel", agyDir: demoAgyDir });
  const betaBridge = spawnGeminiBridge(context, { project: "beta", channelId: "beta-channel", agyDir: betaAgyDir });
  await demoBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);
  await betaBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);

  const stopWorker = await startReminderWorker(context, ["demo", "beta"]);

  // Seed beta with an owner interaction and leave it open-paused.
  injectDiscordMessage(workspace, { id: "beta-owner-1", channelId: "beta-channel", author: owner, content: "stand by" });
  await waitFor(() => promptTexts(betaAgyDir).length === 1, () => "beta seed prompt", 15000);
  await waitForTurnEnd(betaAgyDir, 1);
  await waitForStatus(context, (current) => current.conversations.beta.last_ack_message_id === "beta-owner-1", "beta seeded");
  const betaBefore = (await service(context, "status")).conversations.beta;
  assert.equal(betaBefore.state, "open-paused");
  assert.equal(betaBefore.response_message_id, null);

  // Trigger full exchange: demo answers owner + sends request -> beta calls MCP reply (input-needed) + send_agent_reply
  // -> demo handles Agent Reply via text-reply fallback.
  injectDiscordMessage(workspace, { id: "demo-owner-1", channelId: "demo-channel", author: owner, content: "ask beta" });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "beta-channel" && m.content === "Beta tool reply during request turn")
      && (readState(workspace.stateDir).fixtures.discord.messages ?? [])
        .some((m) => m.channelId === "demo-channel" && m.content === "Demo fallback during reply turn"),
    () => "Gemini exchange replies posted",
    20000,
  );
  await waitFor(() => promptTexts(demoAgyDir).length === 2 && promptTexts(betaAgyDir).length === 2, () => "exchange prompts completed", 15000);

  const demoOwnerReply = readState(workspace.stateDir).fixtures.discord.messages.find(
    (m) => m.channelId === "demo-channel" && m.content === "Demo answered owner",
  );
  assert.ok(demoOwnerReply);

  const afterExchange = await waitForStatus(
    context,
    (current) => current.conversations.demo.state === "awaiting-owner",
    "demo armed on owner reply",
  );
  assert.deepEqual(
    [
      afterExchange.conversations.beta.state,
      afterExchange.conversations.beta.revision,
      afterExchange.conversations.beta.response_message_id,
      afterExchange.conversations.beta.due_at,
    ],
    ["open-paused", betaBefore.revision, null, null],
  );
  const betaEvents = (await projectReadiness(context, "beta")).events;
  assert.ok(
    betaEvents.length > 0 && betaEvents.every((e) => e.event_type === "owner_activity" && e.source_message_id === "beta-owner-1"),
    JSON.stringify(betaEvents),
  );

  assert.equal(afterExchange.conversations.demo.response_message_id, demoOwnerReply.id);
  const demoEventsAfterExchange = (await projectReadiness(context, "demo")).events;
  assert.deepEqual(
    demoEventsAfterExchange.filter((e) => e.event_type === "response_delivered").map((e) => e.message_id),
    [demoOwnerReply.id],
  );
  assert.deepEqual(
    demoEventsAfterExchange.filter((e) => e.event_type === "turn_completed").map((e) => e.delivered_message_ids),
    [[demoOwnerReply.id]],
  );
  assert.ok(
    demoEventsAfterExchange.filter((e) => e.event_type === "owner_activity").every((e) => e.source_message_id === "demo-owner-1"),
    JSON.stringify(demoEventsAfterExchange),
  );

  // Demo's armed reminder fires at +61m and recurs on schedule at +182m; beta gets none.
  context.setClockMinutes(61);
  const firstReminded = await waitForStatus(
    context,
    (current) => current.conversations.demo.consecutive_reminders === 1,
    "demo first reminder",
  );
  const firstEyeId = firstReminded.conversations.demo.reminder_message_id;
  assert.ok(firstEyeId);
  assert.equal(firstReminded.conversations.beta.reminder_message_id, null);

  context.setClockMinutes(61 + 121);
  const secondReminded = await waitForStatus(
    context,
    (current) => current.conversations.demo.consecutive_reminders === 2,
    "demo recurring reminder",
  );
  assert.notEqual(secondReminded.conversations.demo.reminder_message_id, firstEyeId);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.deletes ?? []).some((d) => d.messageId === firstEyeId),
    () => "first reminder deleted",
    15000,
  );
  assert.deepEqual(eyesIn(workspace, "beta-channel"), []);

  // Notice-started turn (expired request) + text-reply fallback during Agent Request:
  await waitForTurnEnd(demoAgyDir, 2);
  await waitForTurnEnd(betaAgyDir, 2);
  injectDiscordMessage(workspace, { id: "beta-owner-2", channelId: "beta-channel", author: owner, content: "ping demo briefly" });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Demo fallback during expiring request turn")
      && (readState(workspace.stateDir).fixtures.discord.messages ?? [])
        .some((m) => m.channelId === "beta-channel" && m.content === "Beta reply during expiry notice turn"),
    () => "expiring request fallback and notice reply posted",
    20000,
  );
  await waitForStatus(context, (current) => current.conversations.beta.last_ack_message_id === "beta-owner-2", "beta ack 2");
  const afterNotice = await service(context, "status");
  assert.deepEqual(
    [afterNotice.conversations.beta.state, afterNotice.conversations.beta.response_message_id, afterNotice.conversations.beta.due_at],
    ["open-paused", null, null],
  );
  const betaEventsAfterNotice = (await projectReadiness(context, "beta")).events;
  assert.deepEqual(
    betaEventsAfterNotice.filter((e) => e.event_type === "response_delivered" || e.event_type === "turn_completed"),
    [],
  );
  const demoEventsAfterFallback = (await projectReadiness(context, "demo")).events;
  assert.deepEqual(
    demoEventsAfterFallback.filter((e) => e.event_type === "response_delivered").map((e) => e.message_id),
    [demoOwnerReply.id],
  );
  assert.deepEqual(
    demoEventsAfterFallback.filter((e) => e.event_type === "turn_completed").map((e) => e.delivered_message_ids),
    [[demoOwnerReply.id]],
  );

  await stopWorker();
  await demoBridge.stop();
  await betaBridge.stop();
});

test("owner steer into an agent-started Gemini channel turn creates reminder context and arms a reminder (guest steer does not), and a closed channel stays closed", async () => {
  const context = geminiReminderWorkspace();
  const { workspace } = context;
  await routerWithWebhooks(workspace, ["demo", "beta"]);
  writeProjectKey(workspace, "demo", "demo-gemini-q-key");
  writeProjectKey(workspace, "beta", "beta-gemini-q-key");

  const demoAgyDir = path.join(workspace.tmpRoot, "agy-demo-q");
  const betaAgyDir = path.join(workspace.tmpRoot, "agy-beta-q");
  const releaseHeldRequest = path.join(workspace.tmpRoot, "release-demo-request");

  agyPlan(demoAgyDir, {
    turns: [
      // Turn 1 (Agent Request from beta): held until guest & owner steer, then replies via MCP tool.
      {
        holdUntilFile: releaseHeldRequest,
        mcpCalls: [
          { name: "reply", args: { text: "Demo reply after owner steer", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
      // Turn 2 (owner trigger to ping closed beta): sends Agent Request to beta.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: "beta", text: "Still closed?" }, withScopeToken: true },
        ],
      },
      // Turn 3 (Agent Reply from closed beta): silent.
      {},
    ],
  });

  agyPlan(betaAgyDir, {
    turns: [
      // Turn 1 (owner trigger): sends Agent Request to demo.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: "demo", text: "Hold Gemini for steer test" }, withScopeToken: true },
        ],
      },
      // Turn 2 (Agent Request while closed): posts reply + send_agent_reply.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Beta reply while closed", conversation_disposition: "progress" }, withScopeToken: true },
          { name: "send_agent_reply", args: { text: "Answering while closed" }, withScopeToken: true, extractRequestId: true },
        ],
      },
    ],
  });

  const demoBridge = spawnGeminiBridge(context, { project: "demo", channelId: "demo-channel", agyDir: demoAgyDir });
  const betaBridge = spawnGeminiBridge(context, { project: "beta", channelId: "beta-channel", agyDir: betaAgyDir });
  await demoBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);
  await betaBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);

  const stopWorker = await startReminderWorker(context, ["demo", "beta"]);
  const demoContextFile = registeredContextFile(demoAgyDir);
  assert.ok(demoContextFile, "expected demo reminder context file in MCP config");

  // Beta sends an Agent Request to demo; demo starts its held agent-started turn.
  injectDiscordMessage(workspace, { id: "beta-ask-q", channelId: "beta-channel", author: owner, content: "ping demo" });
  await waitFor(() => turnStarts(demoAgyDir).length === 1, () => "demo held agent request prompt", 15000);
  await waitForTurnEnd(betaAgyDir, 1);
  assert.match(turnStarts(demoAgyDir)[0].text, /^\[Agent Request req-[0-9a-f]{12} from beta-gemini\]/);
  assert.equal(fs.existsSync(demoContextFile), false, "agent-started turn must have no reminder context before steer");

  // Guest steers into the agent-started turn: must NOT create reminder context.
  injectDiscordMessage(workspace, { id: "demo-guest-steer", channelId: "demo-channel", author: guest, content: "guest steer" });
  await waitFor(() => steers(demoAgyDir).length === 1, () => "guest steer into agent turn", 10000);
  await demoBridge.waitForOutput(/\[steer\] Injected into active turn /, 10000);
  assert.equal(fs.existsSync(demoContextFile), false, "guest steer must not create reminder context");

  // Owner steers into the same agent-started turn: MUST create reminder context!
  injectDiscordMessage(workspace, { id: "demo-owner-steer", channelId: "demo-channel", author: owner, content: "owner steer" });
  await waitFor(() => steers(demoAgyDir).length === 2, () => "owner steer into agent turn", 10000);
  await waitFor(
    () => fs.existsSync(demoContextFile),
    () => `owner steer to create reminder context ${demoContextFile}`,
    5000,
  );
  assert.equal(turnStarts(demoAgyDir).length, 1);

  // Release the held turn: its MCP reply records a receipt and turn completion arms demo's reminder.
  fs.writeFileSync(releaseHeldRequest, "go\n");
  await waitForTurnEnd(demoAgyDir, 1);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Demo reply after owner steer"),
    () => "post-steer owner reply posted",
    20000,
  );

  const postSteerReply = readState(workspace.stateDir).fixtures.discord.messages.find(
    (m) => m.channelId === "demo-channel" && m.content === "Demo reply after owner steer",
  );
  assert.ok(postSteerReply);

  const armed = await waitForStatus(
    context,
    (current) => current.conversations.demo.state === "awaiting-owner",
    "demo armed after owner steer",
  );
  assert.equal(armed.conversations.demo.current_interaction_id, "demo-owner-steer");
  assert.equal(armed.conversations.demo.response_message_id, postSteerReply.id);
  const demoEvents = (await projectReadiness(context, "demo")).events;
  assert.deepEqual(
    demoEvents.filter((e) => e.event_type === "response_delivered").map((e) => e.message_id),
    [postSteerReply.id],
  );
  assert.deepEqual(
    demoEvents.filter((e) => e.event_type === "turn_completed").map((e) => e.delivered_message_ids),
    [[postSteerReply.id]],
  );

  context.setClockMinutes(61);
  await waitForStatus(context, (current) => current.conversations.demo.consecutive_reminders === 1, "demo reminder after steer");
  assert.equal(eyesIn(workspace, "demo-channel").length, 1);

  // Close beta with /close, then have demo send an Agent Request to beta's live session:
  // beta handles it and replies, yet stays closed with no reminder.
  injectDiscordMessage(workspace, { id: "beta-close-q", channelId: "beta-channel", author: owner, content: "/close" });
  const closedBeta = await waitForStatus(context, (current) => current.conversations.beta.state === "closed", "beta closed");
  const closedRevision = closedBeta.conversations.beta.revision;

  injectDiscordMessage(workspace, { id: "demo-ping-closed-q", channelId: "demo-channel", author: owner, content: "ping closed beta" });
  await waitForTurnEnd(demoAgyDir, 3, 20000);
  context.setClockMinutes(122);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "beta-channel" && m.content === "Beta reply while closed"),
    () => "beta reply while closed",
    10000,
  );
  const afterClosedExchange = await service(context, "status");
  assert.deepEqual(
    [
      afterClosedExchange.conversations.beta.state,
      afterClosedExchange.conversations.beta.revision,
      afterClosedExchange.conversations.beta.response_message_id,
      afterClosedExchange.conversations.beta.reminder_message_id,
    ],
    ["closed", closedRevision, null, null],
  );
  assert.deepEqual(eyesIn(workspace, "beta-channel"), []);

  await stopWorker();
  await demoBridge.stop();
  await betaBridge.stop();
});

test("Gemini Thread Conversations isolate Agent Messages from reminders, keep armed reminders recurring, arm on owner steer, and keep closed threads closed", async () => {
  const context = geminiReminderWorkspace();
  const { workspace } = context;
  await routerWithWebhooks(workspace, ["demo", "beta"], {
    env: { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: agentMinuteMs(500) },
  });
  if (WIN) await startThreadHost(workspace);

  // On Windows a thread starts under ccdm-host, which passes on CCDM_AGY_BIN but
  // not CCDM_FAKE_AGY_DIR, so the threads' fake agy falls back to the state dir.
  const threadAgyDir = WIN ? workspace.stateDir : path.join(workspace.tmpRoot, "agy-thread-a");
  const betaAgyDir = path.join(workspace.tmpRoot, "agy-beta-thread");
  const releaseThreadHeldReq = path.join(workspace.tmpRoot, "release-thread-held-req");

  agyPlan(threadAgyDir, {
    turns: [
      // Turn 1 (bootstrap owner message): quiet -> THREAD_A stays open-paused.
      {},
      // Turn 2 (Agent Request from beta): MCP reply (input-needed) + send_agent_reply.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Thread A tool reply during request", conversation_disposition: "input-needed" }, withScopeToken: true },
          { name: "send_agent_reply", args: { text: "Thread A green" }, withScopeToken: true, extractRequestId: true },
        ],
      },
      // Turn 3 (owner message): sends expiring Agent Request to beta, no reply -> stays open-paused.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: "beta", text: "Expiring from Gemini thread", timeout_minutes: 1 }, withScopeToken: true },
        ],
      },
      // Turn 4 (expiry notice): text-reply fallback during notice turn.
      {
        text: "Thread A fallback during expiry notice",
      },
      // Turn 5 (Agent Request from beta): held until guest & owner steer, then answers owner (arms THREAD_A reminder) AND sends Agent Request to beta.
      {
        holdUntilFile: releaseThreadHeldReq,
        mcpCalls: [
          { name: "reply", args: { text: "Thread A answered steered owner", conversation_disposition: "progress" }, withScopeToken: true },
          { name: "send_agent_request", args: { target: "beta", text: "Check after arming thread" }, withScopeToken: true },
        ],
      },
      // Turn 6 (Agent Reply from beta): text-reply fallback during reply turn (must not disturb armed reminder).
      {
        text: "Thread A fallback during reply turn",
      },
    ],
  });

  agyPlan(betaAgyDir, {
    turns: [
      // Turn 1 (owner): sends Agent Request to THREAD_A.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: `demo/${THREAD_A}`, text: "Check Gemini thread A" }, withScopeToken: true },
        ],
      },
      // Turn 2 (Agent Reply from THREAD_A): silent.
      {},
      // Turn 3 (expiring Agent Request from THREAD_A): silent (no send_agent_reply, so it expires).
      {},
      // Turn 4 (owner): sends Agent Request to THREAD_A (for held/steered owner test).
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: `demo/${THREAD_A}`, text: "Hold Gemini thread A" }, withScopeToken: true },
        ],
      },
      // Turn 5 (Agent Request from THREAD_A after arming): answers with send_agent_reply.
      {
        mcpCalls: [
          { name: "send_agent_reply", args: { text: "Beta confirms armed thread" }, withScopeToken: true, extractRequestId: true },
        ],
      },
      // Turn 6 (owner): sends Agent Request to closed THREAD_A -> target_closed.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: `demo/${THREAD_A}`, text: "Ping closed Gemini thread" }, withScopeToken: true },
        ],
      },
    ],
  });

  await startThreadSupervisor(workspace, {
    env: {
      ...(WIN ? { CCDM_REMINDER_STATE_DIR: context.stateDir } : {}),
      CCDM_AGY_BIN: fakeAgyBin(workspace),
      CCDM_FAKE_AGY_DIR: threadAgyDir,
    },
  });

  writeProjectKey(workspace, "beta", "beta-gemini-thread-key");
  const betaBridge = spawnGeminiBridge(context, { project: "beta", channelId: "beta-channel", agyDir: betaAgyDir });
  await betaBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);

  const stopWorker = await startReminderWorker(context, ["demo", "beta"]);

  // Boot Gemini THREAD_A via real Thread Supervisor with quiet owner bootstrap.
  requestGeminiThread(workspace, THREAD_A, "Gemini Thread A");
  await waitForThreadRow(workspace, THREAD_A, (row) => row.provider === "gemini");
  injectDiscordMessage(workspace, { id: "thread-a-boot-1", channelId: THREAD_A, author: owner, content: "open Gemini thread A" });
  await waitForThreadRow(workspace, THREAD_A, (row) => row.state === "live");
  await waitForTurnEnd(threadAgyDir, 1);
  const threadContextFile = registeredContextFile(threadAgyDir);
  assert.ok(threadContextFile, "expected thread A reminder context file in MCP config");

  const statusAfterBoot = await waitForStatus(
    context,
    (current) => current.conversations.demo.threads?.[THREAD_A]?.last_ack_message_id === "thread-a-boot-1",
    "thread A seeded",
  );
  const threadABefore = statusAfterBoot.conversations.demo.threads[THREAD_A];
  assert.equal(threadABefore.state, "open-paused");
  assert.equal(threadABefore.response_message_id, null);

  // 1. Beta sends Agent Request to THREAD_A -> THREAD_A posts MCP reply (input-needed) + send_agent_reply -> unchanged!
  injectDiscordMessage(workspace, { id: "beta-req-1", channelId: "beta-channel", author: owner, content: "ask thread A" });
  await waitForTurnEnd(betaAgyDir, 2, 20000);
  await waitForTurnEnd(threadAgyDir, 2, 20000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === THREAD_A && m.content === "Thread A tool reply during request"),
    () => "thread A request turn reply posted",
    15000,
  );
  const threadAAfterReq = (await service(context, "status")).conversations.demo.threads[THREAD_A];
  assert.deepEqual(
    [threadAAfterReq.state, threadAAfterReq.revision, threadAAfterReq.response_message_id, threadAAfterReq.due_at],
    ["open-paused", threadABefore.revision, null, null],
  );

  // 2. Expiry notice in THREAD_A: text-reply fallback during notice turn arms nothing.
  injectDiscordMessage(workspace, { id: "thread-a-owner-2", channelId: THREAD_A, author: owner, content: "send expiring request" });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === THREAD_A && m.content === "Thread A fallback during expiry notice"),
    () => "thread A notice fallback posted",
    20000,
  );
  await waitForTurnEnd(threadAgyDir, 4, 20000);
  await waitForTurnEnd(betaAgyDir, 3, 20000);
  const afterThreadNotice = await waitForStatus(
    context,
    (current) => current.conversations.demo.threads?.[THREAD_A]?.last_ack_message_id === "thread-a-owner-2",
    "thread A ack 2",
  );
  assert.deepEqual(
    [
      afterThreadNotice.conversations.demo.threads[THREAD_A].state,
      afterThreadNotice.conversations.demo.threads[THREAD_A].response_message_id,
      afterThreadNotice.conversations.demo.threads[THREAD_A].due_at,
    ],
    ["open-paused", null, null],
  );

  // 3. Owner steer into a held agent-started turn in THREAD_A creates reminder context (guest steer does not),
  //    arms reminder, sends Agent Request to beta, handles beta's Agent Reply via fallback, and recurs at +61m/+182m!
  injectDiscordMessage(workspace, { id: "beta-req-hold", channelId: "beta-channel", author: owner, content: "hold thread A" });
  await waitFor(() => turnStarts(threadAgyDir).length === 5, () => "thread A held agent prompt", 15000);
  await waitForTurnEnd(betaAgyDir, 4, 15000);
  assert.equal(fs.existsSync(threadContextFile), false, "agent-started thread turn must have no reminder context before steer");

  injectDiscordMessage(workspace, { id: "thread-a-guest-steer", channelId: THREAD_A, author: guest, content: "guest steer in thread A" });
  await waitFor(() => steers(threadAgyDir).length === 1, () => "thread A guest steer", 10000);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(fs.existsSync(threadContextFile), false, "guest steer in thread must not create reminder context");

  injectDiscordMessage(workspace, { id: "thread-a-owner-steer", channelId: THREAD_A, author: owner, content: "owner steer in thread A" });
  await waitFor(() => steers(threadAgyDir).length === 2, () => "thread A owner steer", 10000);
  await waitFor(
    () => fs.existsSync(threadContextFile),
    () => `thread A owner steer to create reminder context ${threadContextFile}`,
    5000,
  );

  fs.writeFileSync(releaseThreadHeldReq, "go\n");
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === THREAD_A && m.content === "Thread A answered steered owner")
      && (readState(workspace.stateDir).fixtures.discord.messages ?? [])
        .some((m) => m.channelId === THREAD_A && m.content === "Thread A fallback during reply turn"),
    () => "thread A post-steer owner reply and reply-turn fallback posted",
    25000,
  );
  await waitForTurnEnd(threadAgyDir, 6, 20000);
  await waitForTurnEnd(betaAgyDir, 5, 20000);

  const threadAOwnerReply = readState(workspace.stateDir).fixtures.discord.messages.find(
    (m) => m.channelId === THREAD_A && m.content === "Thread A answered steered owner",
  );
  assert.ok(threadAOwnerReply);

  const threadAArmed = await waitForStatus(
    context,
    (current) => current.conversations.demo.threads?.[THREAD_A]?.state === "awaiting-owner",
    "thread A armed on steered owner turn",
  );
  assert.deepEqual(
    [
      threadAArmed.conversations.demo.threads[THREAD_A].current_interaction_id,
      threadAArmed.conversations.demo.threads[THREAD_A].response_message_id,
    ],
    ["thread-a-owner-steer", threadAOwnerReply.id],
  );

  // Armed reminder in THREAD_A recurs on schedule (+61m and +182m), unaffected by the Agent Reply fallback turn.
  context.setClockMinutes(61);
  await waitFor(() => eyesIn(workspace, THREAD_A).length === 1, () => "thread A first reminder", 20000);
  context.setClockMinutes(61 + 121);
  await waitFor(() => eyesIn(workspace, THREAD_A).length === 2, () => "thread A recurring reminder", 20000);

  // 4. Closed Gemini thread stays closed when targeted by an Agent Request (target_closed).
  injectDiscordMessage(workspace, { id: "thread-a-close", channelId: THREAD_A, author: owner, content: "/close" });
  const closedStatus = await waitForStatus(
    context,
    (current) => current.conversations.demo.threads?.[THREAD_A]?.state === "closed",
    "thread A closed",
  );
  const closedRev = closedStatus.conversations.demo.threads[THREAD_A].revision;
  await waitFor(
    () => readState(workspace.stateDir).fixtures.discord.threads[THREAD_A]?.archived === true,
    () => "thread A archived",
    15000,
  );

  injectDiscordMessage(workspace, { id: "beta-req-closed", channelId: "beta-channel", author: owner, content: "ping closed thread A" });
  await waitFor(
    () => mcpCalls(betaAgyDir, "send_agent_request").some((c) => c.result?.content?.[0]?.text?.includes("target_closed")),
    () => "target_closed refusal for closed Gemini thread",
    20000,
  );
  const closedAfter = (await service(context, "status")).conversations.demo.threads[THREAD_A];
  assert.deepEqual([closedAfter.state, closedAfter.revision], ["closed", closedRev]);
  assert.equal(readState(workspace.stateDir).fixtures.discord.threads[THREAD_A].archived, true);

  await stopWorker();
  await betaBridge.stop();
});

test("cross-machine Agent Messages in a Gemini channel isolate request, reply, failure notice, and expiry notice turns from Conversation Reminders, keep armed reminders recurring, restore receipts on owner steer, and keep closed channels closed", async () => {
  const peerChannelId = "peer-channel-gemini-rem";
  const macBotId = "111222333444555644";
  const winBotId = "999888777666555444";

  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    root_channels: ["mac-root-channel"],
    machine: { label: "mac" },
    peer_channel_id: peerChannelId,
    peers: { win: { bot_user_id: winBotId } },
    projects: {
      demo: {
        channel_id: "demo-channel",
        type: "gemini",
        transport: "router",
        guest_user_ids: ["guest-id"],
        screen_name: "demo_gemini",
        assignment_generation: "gen-demo",
        session_id: null,
        pid: null,
        agent_message_targets: ["win:beta-win", "win:unaccepted-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
  }, { token: "mac-gemini-rem-token", botUser: { id: macBotId, username: "mac-bot" } });
  const regAFile = path.join(workspace.repoDir, "registry.json");
  const regA = JSON.parse(fs.readFileSync(regAFile, "utf8"));
  regA.projects.demo.path = workspace.tmpDir;
  fs.writeFileSync(regAFile, `${JSON.stringify(regA, null, 2)}\n`);

  const workspaceB = createPeerWorkspace(workspace, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    root_channels: ["win-root-channel"],
    machine: { label: "win" },
    peer_channel_id: peerChannelId,
    peers: { mac: { bot_user_id: macBotId } },
    projects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: ["mac:demo"],
        agent_message_accepts: ["mac:demo"],
      },
      "unaccepted-win": {
        channel_id: "unaccepted-win-channel",
        type: "codex",
        transport: "router",
        agent_message_targets: [],
        agent_message_accepts: [],
      },
    },
  }, { token: "win-gemini-rem-token", botUser: { id: winBotId, username: "win-bot" } });
  const regBFile = path.join(workspaceB.repoDir, "registry.json");
  const regB = JSON.parse(fs.readFileSync(regBFile, "utf8"));
  for (const project of Object.values(regB.projects)) project.path = workspaceB.tmpDir;
  fs.writeFileSync(regBFile, `${JSON.stringify(regB, null, 2)}\n`);

  const clockFile = path.join(workspace.tmpDir, "reminder-clock");
  const stateDir = path.join(workspace.homeDir, ".local", "state", "ccdm", "conversation-reminders");
  const now = Date.now();
  const context = {
    workspace,
    stateDir,
    setClockMinutes: (minutes) => fs.writeFileSync(
      clockFile,
      new Date(now + minutes * 60000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ),
    env: { CCDM_REMINDER_NODE: process.execPath, CCDM_REMINDER_CLOCK_FILE: clockFile },
  };

  for (const [ws, project] of [[workspace, "demo"], [workspaceB, "beta-win"], [workspaceB, "unaccepted-win"]]) {
    const res = await runRouterCli(ws, ["ensure-webhook", project]);
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
  }
  writeProjectKey(workspace, "demo", "demo-peer-gemini-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-gemini-key");

  const peerRouterEnv = {
    CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: agentMinuteMs(500),
    CCDM_ROUTER_AGENT_MESSAGE_EXPIRY_GUARD_MS: "100",
  };
  await startRouter(workspace, { env: peerRouterEnv });
  await startRouter(workspaceB, { env: peerRouterEnv });

  const betaSocket = await rawRouterSocket(workspaceB);
  betaSocket.send({
    type: "hello",
    v: 1,
    role: "project",
    project: "beta-win",
    key: "beta-win-gemini-key",
    capabilities: ["agent_messages"],
  });
  const betaHello = await waitFor(
    () => betaSocket.frames.find((f) => f.type === "hello_ok" || f.type === "hello_error"),
    () => `beta-win hello: ${JSON.stringify(betaSocket.frames)}`,
  );
  assert.equal(betaHello.type, "hello_ok", JSON.stringify(betaHello));
  let peerSeq = 0;
  const betaEvents = () => betaSocket.frames.filter((f) => f.type === "event");
  const betaRequest = async (op, args = {}) => {
    const id = `gemini-peer-${++peerSeq}`;
    betaSocket.send({ type: "request", id, op, args });
    return waitFor(
      () => betaSocket.frames.find((f) => f.type === "response" && f.id === id),
      () => `beta-win ${op}: ${JSON.stringify(betaSocket.frames)}`,
      10000,
    );
  };

  const demoAgyDir = path.join(workspace.tmpRoot, "agy-demo-peer-rem");
  const releaseHeldPeerReq = path.join(workspace.tmpRoot, "release-gemini-peer-req");

  agyPlan(demoAgyDir, {
    turns: [
      // Turn 1 (peer request from win:beta-win): MCP reply (input-needed) + send_agent_reply.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Gemini reply during peer request", conversation_disposition: "input-needed" }, withScopeToken: true },
          { name: "send_agent_reply", args: { text: "Gemini peer reply 1" }, withScopeToken: true, extractRequestId: true },
        ],
      },
      // Turn 2 (owner message): answers owner (arms reminder) AND sends peer request to win:beta-win.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Gemini answered owner before peer send", conversation_disposition: "progress" }, withScopeToken: true },
          { name: "send_agent_request", args: { target: "win:beta-win", text: "Need win status from Gemini" }, withScopeToken: true },
        ],
      },
      // Turn 3 (peer reply from win:beta-win): text-reply fallback during reply-started turn.
      {
        text: "Gemini fallback during peer reply turn",
      },
      // Turn 4 (owner trigger for failure notice): sends peer request to win:unaccepted-win, no reply.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: "win:unaccepted-win", text: "Unaccepted peer ping from Gemini" }, withScopeToken: true },
        ],
      },
      // Turn 5 (peer failure notice): text-reply fallback during failure-notice turn.
      {
        text: "Gemini fallback during peer failure notice",
      },
      // Turn 6 (owner trigger for expiring peer request): sends 1-minute request to win:beta-win, no reply.
      {
        mcpCalls: [
          { name: "send_agent_request", args: { target: "win:beta-win", text: "Expiring peer ping from Gemini", timeout_minutes: 1 }, withScopeToken: true },
        ],
      },
      // Turn 7 (peer expiry notice): MCP reply during expiry-notice turn.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Gemini reply during peer expiry notice", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
      // Turn 8 (held peer request): waits for guest + owner steer, then replies via MCP tool.
      {
        holdUntilFile: releaseHeldPeerReq,
        mcpCalls: [
          { name: "reply", args: { text: "Gemini reply after owner peer steer", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
      // Turn 9 (peer request while closed): posts reply + send_agent_reply.
      {
        mcpCalls: [
          { name: "reply", args: { text: "Gemini reply while closed on peer request", conversation_disposition: "progress" }, withScopeToken: true },
          { name: "send_agent_reply", args: { text: "Gemini peer reply while closed" }, withScopeToken: true, extractRequestId: true },
        ],
      },
    ],
  });

  const demoBridge = spawnGeminiBridge(context, { project: "demo", channelId: "demo-channel", agyDir: demoAgyDir });
  await demoBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);

  const stopWorker = await startReminderWorker(context, ["demo"]);
  const demoContextFile = registeredContextFile(demoAgyDir);
  assert.ok(demoContextFile, "expected demo reminder context file in MCP config");

  // 1. Peer request-started turn sends no receipt/turn_completed and arms no reminder.
  const req1 = await betaRequest("agent_request", {
    target: "mac:demo",
    text: "Check mac Gemini health",
    idempotency_key: "gemini-peer-rem-1",
  });
  assert.equal(req1.ok, true, JSON.stringify(req1));
  await waitFor(
    () => betaEvents().some((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === req1.result.request_id),
    () => `beta-win reply 1: ${JSON.stringify(betaEvents())}`,
    20000,
  );
  await waitForTurnEnd(demoAgyDir, 1, 15000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Gemini reply during peer request"),
    () => "gemini request turn reply",
    15000,
  );
  const afterReq1 = await service(context, "status");
  assert.deepEqual(
    [afterReq1.conversations.demo.state, afterReq1.conversations.demo.response_message_id, afterReq1.conversations.demo.due_at],
    ["open-paused", null, null],
  );
  assert.deepEqual(
    (await projectReadiness(context, "demo")).events.filter((e) => e.event_type === "response_delivered" || e.event_type === "turn_completed"),
    [],
  );

  // 2. Armed reminder keeps recurring across a cross-machine exchange + peer reply-started turn.
  injectDiscordMessage(workspace, { id: "gemini-peer-owner-1", channelId: "demo-channel", author: owner, content: "ask win" });
  const winGotReq = await waitFor(
    () => betaEvents().find((e) => e.event === "agent_message" && e.kind === "request" && e.text === "Need win status from Gemini"),
    () => `beta-win req from gemini: ${JSON.stringify(betaEvents())}`,
    20000,
  );
  await betaRequest("agent_message_ack", { delivery_id: winGotReq.delivery_id });
  const winRep = await betaRequest("agent_reply", {
    request_id: winGotReq.request_id,
    text: "Win green for Gemini",
    idempotency_key: "gemini-peer-rem-reply-1",
  });
  assert.equal(winRep.ok, true, JSON.stringify(winRep));
  await waitForTurnEnd(demoAgyDir, 3, 20000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Gemini fallback during peer reply turn"),
    () => "gemini reply-turn fallback",
    20000,
  );

  const ownerReply = readState(workspace.stateDir).fixtures.discord.messages.find(
    (m) => m.channelId === "demo-channel" && m.content === "Gemini answered owner before peer send",
  );
  assert.ok(ownerReply);
  const armed = await waitForStatus(context, (current) => current.conversations.demo.state === "awaiting-owner", "gemini armed");
  assert.equal(armed.conversations.demo.response_message_id, ownerReply.id);
  const eventsAfterReply = (await projectReadiness(context, "demo")).events;
  assert.deepEqual(
    eventsAfterReply.filter((e) => e.event_type === "response_delivered").map((e) => e.message_id),
    [ownerReply.id],
  );
  assert.deepEqual(
    eventsAfterReply.filter((e) => e.event_type === "turn_completed").map((e) => e.delivered_message_ids),
    [[ownerReply.id]],
  );

  context.setClockMinutes(61);
  await waitForStatus(context, (current) => current.conversations.demo.consecutive_reminders === 1, "gemini first reminder");
  context.setClockMinutes(61 + 121);
  await waitForStatus(context, (current) => current.conversations.demo.consecutive_reminders === 2, "gemini recurring reminder");

  // 3. Peer failure notice-started turn (not_accepted) sends no receipt or turn_completed.
  injectDiscordMessage(workspace, { id: "gemini-peer-owner-2", channelId: "demo-channel", author: owner, content: "ping unaccepted" });
  await waitForTurnEnd(demoAgyDir, 5, 20000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Gemini fallback during peer failure notice"),
    () => "gemini failure notice fallback",
    20000,
  );
  await waitForStatus(context, (current) => current.conversations.demo.last_ack_message_id === "gemini-peer-owner-2", "ack owner 2");
  const afterFail = await service(context, "status");
  assert.deepEqual([afterFail.conversations.demo.state, afterFail.conversations.demo.due_at], ["open-paused", null]);
  assert.deepEqual(
    (await projectReadiness(context, "demo")).events.filter((e) => e.event_type === "response_delivered").map((e) => e.message_id),
    [ownerReply.id],
  );

  // 4. Peer expiry notice-started turn sends no receipt or turn_completed.
  injectDiscordMessage(workspace, { id: "gemini-peer-owner-3", channelId: "demo-channel", author: owner, content: "ping expiring" });
  await waitForTurnEnd(demoAgyDir, 7, 20000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Gemini reply during peer expiry notice"),
    () => "gemini expiry notice reply",
    20000,
  );
  await waitForStatus(context, (current) => current.conversations.demo.last_ack_message_id === "gemini-peer-owner-3", "ack owner 3");
  const afterExp = await service(context, "status");
  assert.deepEqual([afterExp.conversations.demo.state, afterExp.conversations.demo.due_at], ["open-paused", null]);
  assert.deepEqual(
    (await projectReadiness(context, "demo")).events.filter((e) => e.event_type === "response_delivered").map((e) => e.message_id),
    [ownerReply.id],
  );

  // 5. Owner steer into a held peer agent-started turn restores reminder receipts (guest does not).
  const reqHeld = await betaRequest("agent_request", {
    target: "mac:demo",
    text: "Hold peer request for steer",
    idempotency_key: "gemini-peer-rem-held-1",
  });
  assert.equal(reqHeld.ok, true, JSON.stringify(reqHeld));
  await waitFor(() => turnStarts(demoAgyDir).length === 8, () => "gemini held peer request prompt", 15000);
  assert.match(turnStarts(demoAgyDir)[7].text, /^\[Agent Request req-[0-9a-f]{12} from beta-win-codex @ win\]/);
  assert.equal(fs.existsSync(demoContextFile), false, "peer agent-started turn must have no reminder context before steer");

  injectDiscordMessage(workspace, { id: "gemini-peer-guest-steer", channelId: "demo-channel", author: guest, content: "guest steer" });
  await waitFor(() => steers(demoAgyDir).length === 1, () => "guest peer steer", 10000);
  await demoBridge.waitForOutput(/\[steer\] Injected into active turn /, 10000);
  assert.equal(fs.existsSync(demoContextFile), false, "guest steer must not create reminder context");

  injectDiscordMessage(workspace, { id: "gemini-peer-owner-steer", channelId: "demo-channel", author: owner, content: "owner steer" });
  await waitFor(() => steers(demoAgyDir).length === 2, () => "owner peer steer", 10000);
  await waitFor(() => fs.existsSync(demoContextFile), () => "owner steer creates reminder context", 5000);

  fs.writeFileSync(releaseHeldPeerReq, "go\n");
  await waitForTurnEnd(demoAgyDir, 8, 20000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Gemini reply after owner peer steer"),
    () => "gemini post-steer reply",
    20000,
  );
  const steerOwnerReply = readState(workspace.stateDir).fixtures.discord.messages.find(
    (m) => m.channelId === "demo-channel" && m.content === "Gemini reply after owner peer steer",
  );
  assert.ok(steerOwnerReply);
  const armedAfterSteer = await waitForStatus(
    context,
    (current) => current.conversations.demo.state === "awaiting-owner" && current.conversations.demo.current_interaction_id === "gemini-peer-owner-steer",
    "gemini armed after peer owner steer",
  );
  assert.equal(armedAfterSteer.conversations.demo.response_message_id, steerOwnerReply.id);

  // 6. Closed Conversation stays closed through a cross-machine exchange.
  injectDiscordMessage(workspace, { id: "gemini-peer-close", channelId: "demo-channel", author: owner, content: "/close" });
  const closedStatus = await waitForStatus(context, (current) => current.conversations.demo.state === "closed", "gemini closed");
  const closedRev = closedStatus.conversations.demo.revision;
  const eyesBeforeClose = eyesIn(workspace, "demo-channel").length;

  const reqClosed = await betaRequest("agent_request", {
    target: "mac:demo",
    text: "Still closed Gemini?",
    idempotency_key: "gemini-peer-rem-closed-1",
  });
  assert.equal(reqClosed.ok, true, JSON.stringify(reqClosed));
  await waitFor(
    () => betaEvents().some((e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqClosed.result.request_id),
    () => `beta-win closed reply: ${JSON.stringify(betaEvents())}`,
    20000,
  );
  await waitForTurnEnd(demoAgyDir, 9, 15000);
  assert.equal(turnStarts(demoAgyDir).length, 9);
  assert.equal(steers(demoAgyDir).length, 2);
  assert.equal(promptTexts(demoAgyDir).length, 11);
  context.setClockMinutes(61 + 121 + 61);
  const afterClosed = await service(context, "status");
  assert.deepEqual(
    [afterClosed.conversations.demo.state, afterClosed.conversations.demo.revision, afterClosed.conversations.demo.reminder_message_id],
    ["closed", closedRev, null],
  );
  assert.equal(eyesIn(workspace, "demo-channel").length, eyesBeforeClose);

  await stopWorker();
  await demoBridge.stop();
});

test("owner steer answering an input-needed MCP reply writes updated active context first, emits work_resumed with M1's interaction_id, and does not re-arm pendingInputNeededResumeTurnId", async () => {
  const context = geminiReminderWorkspace();
  const { workspace } = context;
  await routerWithWebhooks(workspace, ["demo"]);
  writeProjectKey(workspace, "demo", "demo-input-needed-key");

  const demoAgyDir = path.join(workspace.tmpRoot, "agy-demo-input-needed");
  const releaseTurn1 = path.join(workspace.tmpRoot, "release-input-needed-turn1");
  agyPlan(demoAgyDir, {
    turns: [
      {
        preSteerMcpCalls: [
          { name: "reply", args: { text: "Which environment should I deploy to?", conversation_disposition: "input-needed" }, withScopeToken: true },
        ],
        holdUntilFile: releaseTurn1,
        mcpCalls: [
          { name: "reply", args: { text: "Deploying to staging now.", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
      {
        mcpCalls: [
          { name: "reply", args: { text: "All finished.", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
    ],
  });

  const demoBridge = spawnGeminiBridge(context, { project: "demo", channelId: "demo-channel", agyDir: demoAgyDir });
  await demoBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);
  const stopWorker = await startReminderWorker(context, ["demo"]);
  const demoContextFile = registeredContextFile(demoAgyDir);
  assert.ok(demoContextFile, "expected demo reminder context file in MCP config");

  injectDiscordMessage(workspace, { id: "owner-m1", channelId: "demo-channel", author: owner, content: "deploy the release" });
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Which environment should I deploy to?"),
    () => "input-needed question posted",
    15000,
  );
  const beforeSteerCtx = JSON.parse(fs.readFileSync(demoContextFile, "utf8"));
  assert.equal(beforeSteerCtx.interaction_id, "owner-m1");

  // Owner steers with the answer while Turn 1 is still active.
  injectDiscordMessage(workspace, { id: "owner-m2", channelId: "demo-channel", author: owner, content: "staging please" });
  await waitFor(() => steers(demoAgyDir).length === 1, () => "owner steer answering input-needed", 10000);
  await demoBridge.waitForOutput(/\[steer\] Injected into active turn /, 10000);

  // Active context file must already be updated to owner-m2.
  const afterSteerCtx = JSON.parse(fs.readFileSync(demoContextFile, "utf8"));
  assert.equal(afterSteerCtx.interaction_id, "owner-m2");
  assert.equal(afterSteerCtx.source_message_id, "owner-m2");
  assert.equal(afterSteerCtx.provider_turn_id, beforeSteerCtx.provider_turn_id);

  // work_resumed must be emitted with M1's interaction_id and M2's source_message_id.
  await waitFor(async () => {
    const events = (await projectReadiness(context, "demo")).events;
    return events.some((e) => e.event_type === "work_resumed" && e.interaction_id === "owner-m1" && e.source_message_id === "owner-m2");
  }, () => "work_resumed with M1 interaction_id", 15000);

  // Finish Turn 1: final reply attributes to owner-m2 and arms reminder; finalizeTurn must NOT re-arm pendingInputNeededResumeTurnId.
  fs.writeFileSync(releaseTurn1, "go\n");
  await waitForTurnEnd(demoAgyDir, 1, 15000);
  await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .some((m) => m.channelId === "demo-channel" && m.content === "Deploying to staging now."),
    () => "post-steer progress reply",
    15000,
  );
  const reply2 = readState(workspace.stateDir).fixtures.discord.messages.find(
    (m) => m.channelId === "demo-channel" && m.content === "Deploying to staging now.",
  );
  const armed = await waitForStatus(
    context,
    (current) => current.conversations.demo.state === "awaiting-owner" && current.conversations.demo.current_interaction_id === "owner-m2",
    "demo armed on owner-m2",
  );
  assert.equal(armed.conversations.demo.response_message_id, reply2.id);

  // Turn 2: a fresh owner message must NOT emit a second work_resumed from Turn 1's already-resumed question.
  injectDiscordMessage(workspace, { id: "owner-m3", channelId: "demo-channel", author: owner, content: "thanks, anything else?" });
  await waitForTurnEnd(demoAgyDir, 2, 15000);
  await waitForStatus(
    context,
    (current) => current.conversations.demo.current_interaction_id === "owner-m3" && current.conversations.demo.state === "awaiting-owner",
    "demo armed on owner-m3",
  );
  const allEvents = (await projectReadiness(context, "demo")).events;
  const resumedEvents = allEvents.filter((e) => e.event_type === "work_resumed");
  assert.equal(resumedEvents.length, 1, `expected exactly one work_resumed, got: ${JSON.stringify(resumedEvents)}`);
  assert.equal(resumedEvents[0].interaction_id, "owner-m1");
  assert.equal(resumedEvents[0].source_message_id, "owner-m2");

  await stopWorker();
  await demoBridge.stop();
});

test("guest steer into an ordinary owner Gemini turn does not overwrite activeReminderContext.interaction_id", async () => {
  const context = geminiReminderWorkspace();
  const { workspace } = context;
  await routerWithWebhooks(workspace, ["demo"]);
  writeProjectKey(workspace, "demo", "demo-guest-steer-key");

  const demoAgyDir = path.join(workspace.tmpRoot, "agy-demo-guest-steer");
  const releaseTurn1 = path.join(workspace.tmpRoot, "release-guest-steer-turn1");
  agyPlan(demoAgyDir, {
    turns: [
      {
        holdUntilFile: releaseTurn1,
        mcpCalls: [
          { name: "reply", args: { text: "Answered owner despite guest steer", conversation_disposition: "progress" }, withScopeToken: true },
        ],
      },
    ],
  });

  const demoBridge = spawnGeminiBridge(context, { project: "demo", channelId: "demo-channel", agyDir: demoAgyDir });
  await demoBridge.waitForOutput(/Gemini-Discord bridge running/, 15000);
  const stopWorker = await startReminderWorker(context, ["demo"]);
  const demoContextFile = registeredContextFile(demoAgyDir);
  assert.ok(demoContextFile, "expected demo reminder context file in MCP config");

  injectDiscordMessage(workspace, { id: "owner-ordinary-1", channelId: "demo-channel", author: owner, content: "check the build" });
  await waitFor(() => turnStarts(demoAgyDir).length === 1, () => "ordinary owner turn started", 15000);
  await waitFor(() => fs.existsSync(demoContextFile), () => "owner reminder context created", 5000);
  assert.equal(JSON.parse(fs.readFileSync(demoContextFile, "utf8")).interaction_id, "owner-ordinary-1");

  // Guest steers into the running owner turn: interaction_id must stay owner-ordinary-1.
  injectDiscordMessage(workspace, { id: "guest-steer-ordinary-1", channelId: "demo-channel", author: guest, content: "guest side note" });
  await waitFor(() => steers(demoAgyDir).length === 1, () => "guest steer into ordinary turn", 10000);
  await demoBridge.waitForOutput(/\[steer\] Injected into active turn /, 10000);
  assert.equal(JSON.parse(fs.readFileSync(demoContextFile, "utf8")).interaction_id, "owner-ordinary-1");

  fs.writeFileSync(releaseTurn1, "go\n");
  await waitForTurnEnd(demoAgyDir, 1, 15000);
  const reply = await waitFor(
    () => (readState(workspace.stateDir).fixtures.discord.messages ?? [])
      .find((m) => m.channelId === "demo-channel" && m.content === "Answered owner despite guest steer"),
    () => "reply posted",
    15000,
  );
  const armed = await waitForStatus(
    context,
    (current) => current.conversations.demo.state === "awaiting-owner",
    "demo armed on owner-ordinary-1",
  );
  assert.equal(armed.conversations.demo.current_interaction_id, "owner-ordinary-1");
  assert.equal(armed.conversations.demo.response_message_id, reply.id);

  await stopWorker();
  await demoBridge.stop();
});
