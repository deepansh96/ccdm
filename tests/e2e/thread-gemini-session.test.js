import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage } from "./support/bridge.js";
import { runScript } from "./support/runner.js";
import { OWNER_ID, ROOT_TOKEN, createRouterWorkspace, rawRouterSocket, routerRegistry, routerWithWebhooks, runRouterCli, waitFor, writeProjectKey } from "./support/router.js";
import { readState, updateState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";
import { startThreadSupervisor, supervisorEnv, supervisorStateDir, supervisorStatus, waitForThreadIdle } from "./support/thread-supervisor.js";
import { PYTHON, platformGate } from "./support/platform.js";


test.afterEach(cleanup);

// A Gemini Thread Conversation end to end: the real Router, Thread
// Supervisor, start-thread-session.sh and gemini-bridge.js in thread mode,
// driving the fake agy over ACP. The project itself is a Claude project: a
// thread's provider is its own.
const THREAD_ID = "1700000000000765432";
const THREAD_TMUX = `demo_claude-t-${THREAD_ID}`;
const SESSION_ID = "2c3d4e5f-6a7b-4c8d-8e9f-1a2b3c4d5e6f";
const BOT_USER_ID = "fixture-bot-user-id";
// 262,144 of a 1,048,576-token window is 25%.
const QUARTER_USAGE = { used: 262144, size: 1048576 };

function threadWorkspace() {
  const workspace = createRouterWorkspace({ ...routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", guest_user_ids: ["guest-id"],
      screen_name: "demo_claude" },
  }), root_channels: ["root-channel"] });
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.projects.demo.path = workspace.tmpDir;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  return workspace;
}

function fakeAgyBin(workspace) {
  const fake = path.join(workspace.repoDir, "tests/e2e/support/fake-agy.cjs");
  // Windows: the bridge runs a JavaScript agy under its own Node.
  if (process.platform === "win32") return fake;
  const bin = path.join(workspace.tmpRoot, "agy-bin", "agy");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  // Named agy in ps, as the real binary is, so listener detection sees it.
  // A sh script, so the bash/zsh wrapper refusal leaves it alone; bash -p for
  // exec -a (Linux sh lacks it) without reading a Gemini account session's
  // BASH_ENV, which would hand the fake agy the real home.
  fs.writeFileSync(bin, `#!/bin/sh\nexec /bin/bash -p -c 'exec -a agy "$0" "$@"' '${process.execPath}' '${path.join(workspace.repoDir, "tests/e2e/support/fake-agy.cjs")}' "$@"\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

const agyPlan = (workspace, plan) => fs.writeFileSync(path.join(workspace.stateDir, "agy-plan.json"), `${JSON.stringify(plan)}\n`);

function agyEvents(workspace) {
  const file = path.join(workspace.stateDir, "agy.ndjson");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

const clientRequests = (workspace, method) => agyEvents(workspace)
  .filter((event) => event.event === "client" && event.message.method === method).map((event) => event.message);
const promptTexts = (workspace) => clientRequests(workspace, "session/prompt")
  .map((message) => message.params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n"));
const turnStarts = (workspace) => agyEvents(workspace).filter((event) => event.event === "turn-start");
const turnEnds = (workspace) => agyEvents(workspace).filter((event) => event.event === "turn-end");
const steers = (workspace) => agyEvents(workspace).filter((event) => event.event === "steer");
const steerRejections = (workspace) => agyEvents(workspace).filter((event) => event.event === "steer-rejected");
const overlaps = (workspace) => agyEvents(workspace).filter((event) => event.event === "overlap");

function registeredContextFile(workspace) {
  const created = clientRequests(workspace, "session/new")[0];
  const env = created?.params?.mcpServers?.[0]?.env ?? [];
  return env.find((entry) => entry.name === "CCDM_REMINDER_CONTEXT_FILE")?.value ?? null;
}

async function supervised(workspace, extraEnv = {}) {
  await routerWithWebhooks(workspace, ["demo"]);
  return startThreadSupervisor(workspace, { env: { CCDM_AGY_BIN: fakeAgyBin(workspace), ...extraEnv } });
}

// A pending creation request the root bot's new thread binds to, as `/thread`
// stores one.
function requestThread(workspace, { provider = "gemini", model = null, effort = null, account = null } = {}) {
  const store = path.join(supervisorStateDir(workspace), "threads.sqlite3");
  execFileSync(PYTHON, ["-c", `import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=5)
db.execute("""INSERT INTO creation_requests (request_id, project, name, provider, account, model, effort,
  first_message, requester_id, requester_kind, status, thread_id, created_at)
  VALUES ('request-1', 'demo', 'Fix flaky test', ?, ?, ?, ?, NULL, ?, 'owner', 'pending', NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))""", (sys.argv[2], sys.argv[6] or None, sys.argv[3] or None, sys.argv[4] or None, sys.argv[5]))
db.commit()`, store, provider, model ?? "", effort ?? "", OWNER_ID, account ?? ""]);
  updateState(workspace.stateDir, (state) => {
    (state.fixtures.discord.injectedThreads ||= []).push({ id: THREAD_ID, type: 11, parentId: "demo-channel",
      name: "Fix flaky test", ownerId: BOT_USER_ID, autoArchiveDuration: 10080, event: "create" });
  });
}

const threadMessage = (workspace, id, content, author = { id: OWNER_ID, username: "Owner" }) =>
  injectDiscordMessage(workspace, { id, channelId: THREAD_ID, content, author });

async function threadRow(workspace, predicate = () => true, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await supervisorStatus(workspace);
    const row = last.projects?.demo?.threads?.[THREAD_ID];
    if (row && predicate(row)) return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`thread ${THREAD_ID} never matched: ${JSON.stringify(last)}`);
}

const discord = (workspace) => readState(workspace.stateDir).fixtures.discord;
const threadPosts = (workspace) => (discord(workspace).messages ?? []).filter((message) => message.channelId === THREAD_ID);
const webhookPosts = (workspace) => threadPosts(workspace).filter((message) => message.webhookId);

test("an owner message in a Gemini thread of a Claude project boots a Gemini bridge whose first turn is the bootstrap", async () => {
  const workspace = threadWorkspace();
  updateState(workspace.stateDir, (state) => {
    state.fixtures.discord.history = { "demo-channel": [{ id: THREAD_ID, content: "The parser drops trailing commas",
      author: { id: OWNER_ID, username: "Owner" } }] };
  });
  agyPlan(workspace, { sessionIds: [SESSION_ID], turns: [{ usage: QUARTER_USAGE, reply: "on it" }, { reply: "all done" }] });
  await supervised(workspace);
  requestThread(workspace, { model: "gemini-4-argon", effort: "medium" });
  await threadRow(workspace, (row) => row.provider === "gemini");

  threadMessage(workspace, "boot-message-1", "please fix the parser");
  threadMessage(workspace, "boot-message-2", "and add a regression test", { id: "guest-id", username: "Guest" });
  await threadRow(workspace, (row) => row.state === "live");
  await waitFor(() => webhookPosts(workspace).length === 1, () => `the bootstrap reply: ${JSON.stringify(promptTexts(workspace))}`, 20000);

  const [bootstrap] = promptTexts(workspace);
  assert.match(bootstrap, new RegExp(THREAD_ID));
  assert.match(bootstrap, /Fix flaky test/);
  for (const text of ["The parser drops trailing commas", "please fix the parser", "and add a regression test"]) {
    assert.equal(bootstrap.split(text).length - 1, 1, `${text} in ${bootstrap}`);
  }
  // The thread's overrides chose agy's model and thinking level.
  assert.deepEqual(clientRequests(workspace, "session/set_config_option").map((message) => [message.params.configId, message.params.value]),
    [["model", "gemini-4-argon"], ["thought_level", "medium"]]);
  const [created] = clientRequests(workspace, "session/new");
  assert.deepEqual(created.params.mcpServers.map((server) => server.name), [`discord-${THREAD_ID}`]);
  const mcpEnv = Object.fromEntries(created.params.mcpServers[0].env.map(({ name, value }) => [name, value]));
  assert.equal(mcpEnv.CCDM_THREAD_ID, THREAD_ID);
  assert.equal(mcpEnv.CCDM_THREAD_PROVIDER, "gemini");
  assert.equal(mcpEnv.CCDM_ROUTER_KEY_FILE, path.join(workspace.routerStateDir, "keys", `.thread-${THREAD_ID}.key`));
  assert.equal(created.params.cwd, workspace.tmpDir);

  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  threadMessage(workspace, "live-message-1", "how is it going?");
  await waitFor(() => webhookPosts(workspace).length === 2, () => "the live reply", 20000);

  assert.equal(promptTexts(workspace)[1], "how is it going?");
  assert.deepEqual(webhookPosts(workspace).map(({ channelId, content, username }) => ({ channelId, content, username })), [
    { channelId: THREAD_ID, content: "on it", username: "demo-gemini · 25%" },
    { channelId: THREAD_ID, content: "all done", username: "demo-gemini · 25%" },
  ]);
  // The parent channel heard nothing of it.
  assert.deepEqual((discord(workspace).messages ?? []).filter((message) => message.channelId !== THREAD_ID), []);

  const row = await threadRow(workspace, (current) => current.provider_conversation_id != null);
  assert.equal(row.provider_conversation_id, SESSION_ID);
  assert.equal(row.ws_port, null);
  const status = await runRouterCli(workspace, ["status"]);
  assert.match(status.stdout, new RegExp(`thread demo thread=${THREAD_ID} provider=gemini connected=`));

  const state = readState(workspace.stateDir);
  const session = state.fixtures.tmux.sessions[THREAD_TMUX];
  assert.ok(session, JSON.stringify(Object.keys(state.fixtures.tmux.sessions)));
  if (process.platform === "win32") {
    assert.deepEqual(session.command.slice(1, 3), ["scripts/gemini-bridge.js", "--ccdm-key-file"]);
  } else {
    assert.deepEqual(session.command.slice(0, 5), ["env", "DISABLE_AUTO_UPDATE=true", "DISABLE_UPDATE_PROMPT=true", "zsh", "-ic"]);
  }
  const launchDir = path.join(workspace.routerStateDir, "launches", "demo", "threads", THREAD_ID);
  const surfaces = [JSON.stringify(session), JSON.stringify(created),
    ...fs.readdirSync(launchDir).map((file) => fs.readFileSync(path.join(launchDir, file), "utf8"))];
  for (const text of surfaces) {
    for (const secret of [ROOT_TOKEN, "pool-bot-token", "fake-webhook-token", "DISCORD_BOT_TOKEN"]) {
      assert.equal(text.includes(secret), false, `${secret} leaked into ${text.slice(0, 200)}`);
    }
  }
});

test("a stopped Gemini thread resumes its agy session on the next owner message", async () => {
  const workspace = threadWorkspace();
  agyPlan(workspace, { sessionIds: [SESSION_ID], turns: [{ reply: "first" }, { reply: "resumed" }] });
  await supervised(workspace);
  requestThread(workspace);
  await threadRow(workspace, (row) => row.provider === "gemini");
  threadMessage(workspace, "boot-message-1", "start");
  await waitFor(() => webhookPosts(workspace).length === 1, () => "the first reply", 20000);
  await threadRow(workspace, (row) => row.provider_conversation_id === SESSION_ID);
  await waitForThreadIdle(workspace, "demo", THREAD_ID);

  const stopped = await runScript(workspace, "scripts/threads.sh", { args: ["stop", THREAD_ID], env: supervisorEnv(workspace) });
  assert.equal(stopped.exitCode, 0, stopped.stderr || stopped.stdout);
  await threadRow(workspace, (row) => row.state === "stopped");
  threadMessage(workspace, "after-stop-1", "carry on");
  await waitFor(() => webhookPosts(workspace).length === 2, () => "the resumed reply", 20000);

  assert.deepEqual(clientRequests(workspace, "session/resume").map((message) => message.params.sessionId), [SESSION_ID]);
  assert.equal(clientRequests(workspace, "session/new").length, 1);
  assert.deepEqual(webhookPosts(workspace).map((message) => message.content), ["first", "resumed"]);
});

test("threads.sh create refuses an unknown Gemini account alias and Claude-only efforts, creating nothing", async () => {
  const workspace = threadWorkspace();
  await supervised(workspace);

  const withAccount = await runScript(workspace, "scripts/threads.sh",
    { args: ["create", "demo", "side task", "--provider", "gemini", "--account", "work"], env: supervisorEnv(workspace) });
  const withEffort = await runScript(workspace, "scripts/threads.sh",
    { args: ["create", "demo", "side task", "--provider", "gemini", "--effort", "max"], env: supervisorEnv(workspace) });

  assert.equal(withAccount.exitCode, 2, withAccount.stderr || withAccount.stdout);
  assert.match(withAccount.stderr + withAccount.stdout, /'work' is not an account alias in gemini_accounts/);
  assert.equal(withEffort.exitCode, 2, withEffort.stderr || withEffort.stdout);
  assert.match(withEffort.stderr + withEffort.stdout, /effort 'max' is not valid for gemini \(expected low, medium, high, xhigh\)/);
  assert.deepEqual(discord(workspace).threadCreates ?? [], []);
});

test("a restarted Gemini thread sends no turn of its own: its preamble rides along with the next owner message", async () => {
  const workspace = threadWorkspace();
  agyPlan(workspace, { sessionIds: [SESSION_ID], turns: [{ reply: "first" }, { reply: "second" }] });
  await supervised(workspace);
  requestThread(workspace);
  await threadRow(workspace, (row) => row.provider === "gemini");
  threadMessage(workspace, "boot-message-1", "start");
  await waitFor(() => webhookPosts(workspace).length === 1, () => "the first reply", 20000);
  await threadRow(workspace, (row) => row.provider_conversation_id === SESSION_ID);
  await waitForThreadIdle(workspace, "demo", THREAD_ID);

  const restarted = await runScript(workspace, "scripts/threads.sh", { args: ["restart", THREAD_ID], env: supervisorEnv(workspace) });
  assert.equal(restarted.exitCode, 0, restarted.stderr || restarted.stdout);
  await waitFor(() => clientRequests(workspace, "session/resume").length === 1, () => "the resumed session", 20000);
  await threadRow(workspace, (row) => row.state === "live", 20000);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(promptTexts(workspace).length, 1, JSON.stringify(promptTexts(workspace)));

  threadMessage(workspace, "after-restart-1", "carry on");
  await waitFor(() => webhookPosts(workspace).length === 2, () => "the reply after the restart", 20000);
  const [preamble, message] = clientRequests(workspace, "session/prompt")[1].params.prompt.map((block) => block.text);
  assert.match(preamble, new RegExp(`serving the Discord thread "Fix flaky test" \\(thread ${THREAD_ID}\\)`));
  assert.equal(message, "carry on");
  assert.deepEqual(webhookPosts(workspace).map((post) => post.content), ["first", "second"]);
});

test("a project's plain model goes only to threads of its own provider, and /model shows a Gemini model's own level", () => {
  const scripts = path.resolve("scripts");
  const out = execFileSync(PYTHON, ["-B", "-c", `import json, sys
sys.path.insert(0, sys.argv[1])
from thread_supervisor import config, model_info, registry
none = dict.fromkeys(("provider", "account", "model", "effort"))
gemini_project = {"type": "gemini", "model": "gemini-4-argon"}
print(json.dumps({
  "claude_under_gemini": registry.resolved_settings(gemini_project, {**none, "provider": "claude"})["model"],
  "codex_under_gemini": registry.resolved_settings(gemini_project, {**none, "provider": "codex"})["model"],
  "gemini_under_gemini": registry.resolved_settings(gemini_project, none)["model"],
  "gemini_under_claude": registry.resolved_settings({"type": "claude", "model": "opus"}, {**none, "provider": "gemini"})["model"],
  "claude_under_claude": registry.resolved_settings({"type": "claude", "model": "opus"}, none)["model"],
  "suffixed": model_info.describe({}, "demo", {"type": "gemini", "gemini_model": "gemini-3.8-flash-low"}),
  "plain": model_info.describe({}, "demo", {"type": "gemini", "gemini_model": "gemini-4-argon"}),
  "default": model_info.describe({}, "demo", {"type": "gemini"}),
  "accounts": registry.accounts({"gemini_accounts": {"x": "~/.x"}}, "gemini"),
  "main_account": model_info.describe({"gemini_accounts": {"agy-main": "~"}, "projects": {"demo": {"type": "gemini"}}},
                                      "demo", {"type": "gemini"}),
  "switch": config.provider_reset({"provider": None, "account": "work", "model": "opus", "effort": "max"},
                                  {"type": "claude"}, {"provider": "gemini"}),
  "same": config.provider_reset({"provider": None, "account": "work", "model": None, "effort": None},
                                {"type": "claude"}, {"provider": "claude", "effort": "low"}),
}))`, scripts], { encoding: "utf8" });
  const result = JSON.parse(out);

  assert.deepEqual([result.claude_under_gemini, result.codex_under_gemini, result.gemini_under_gemini,
    result.gemini_under_claude, result.claude_under_claude], [null, null, "gemini-4-argon", null, "opus"]);
  assert.deepEqual([result.suffixed.effort, result.suffixed.effort_source], ["low", "bridge default"]);
  assert.deepEqual([result.plain.effort, result.plain.effort_source], [null, null]);
  assert.deepEqual([result.default.model, result.default.effort], ["gemini-4-neon", "high"]);
  assert.deepEqual(result.accounts, { x: "~/.x" });
  // With no account named, agy runs under the user's own home, shown by the alias naming it.
  assert.deepEqual([result.main_account.account, result.main_account.home], ["agy-main", path.join("~", ".gemini", "antigravity-cli")]);
  assert.deepEqual(result.switch, { account: null, model: null, effort: null, provider: "gemini" });
  assert.deepEqual(result.same, { provider: "claude", effort: "low" });
});

test("a Gemini thread with --account runs agy under that account's home, resumes there, and /model names it", platformGate("posix", "agy on Windows does not take its account from HOME, so an account home other than the user's own is refused there"), async () => {
  const workspace = threadWorkspace();
  const accountHome = path.join(workspace.tmpRoot, "agy-work-home");
  fs.mkdirSync(accountHome);
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.gemini_accounts = { "agy-main": "~", "agy-work": accountHome };
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  agyPlan(workspace, { checkShellHome: true, sessionIds: [SESSION_ID], turns: [{ reply: "first" }, { reply: "resumed" }] });
  await supervised(workspace);
  requestThread(workspace, { account: "agy-work" });
  await threadRow(workspace, (row) => row.account === "agy-work");
  threadMessage(workspace, "boot-message-1", "start");
  await waitFor(() => webhookPosts(workspace).length === 1, () => "the first reply", 20000);
  const dataDir = path.join(accountHome, ".gemini", "antigravity-cli");
  await threadRow(workspace, (current) => current.provider_conversation_id === SESSION_ID);
  const stored = execFileSync(PYTHON, ["-c", `import sqlite3, sys
print(sqlite3.connect(sys.argv[1]).execute("SELECT provider_home FROM threads WHERE thread_id = ?", (sys.argv[2],)).fetchone()[0])`,
  path.join(supervisorStateDir(workspace), "threads.sqlite3"), THREAD_ID], { encoding: "utf8" }).trim();
  assert.equal(stored, dataDir);

  const spawns = () => agyEvents(workspace).filter((event) => event.event === "spawn");
  assert.equal(spawns()[0].home, accountHome);
  const shell = agyEvents(workspace).find((event) => event.event === "shell");
  assert.deepEqual([shell.zsh, shell.bash], [workspace.homeDir, workspace.homeDir]);
  assert.ok(fs.existsSync(path.join(dataDir, "conversations", `${SESSION_ID}.db`)));

  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  threadMessage(workspace, "model-1", "/model");
  await waitFor(() => threadPosts(workspace).some((post) => /Account: agy-work/.test(post.content)),
    () => `the /model answer: ${JSON.stringify(threadPosts(workspace).map((post) => post.content))}`, 20000);

  const stopped = await runScript(workspace, "scripts/threads.sh", { args: ["stop", THREAD_ID], env: supervisorEnv(workspace) });
  assert.equal(stopped.exitCode, 0, stopped.stderr || stopped.stdout);
  await threadRow(workspace, (current) => current.state === "stopped");
  threadMessage(workspace, "after-stop-1", "carry on");
  await waitFor(() => webhookPosts(workspace).length === 2, () => "the resumed reply", 20000);
  assert.deepEqual(clientRequests(workspace, "session/resume").map((message) => message.params.sessionId), [SESSION_ID]);
  assert.deepEqual(spawns().map((event) => event.home), [accountHome, accountHome]);
});

function updateRegistry(workspace, mutator) {
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  mutator(registry);
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
}

test("start-thread-session honors top-level and per-project gemini_auto_compact settings, lets 0 disable, and refuses invalid values", async () => {
  // 1. Invalid values (project-level and top-level) are refused before launch.
  const invalidCases = [
    [(reg) => { reg.projects.demo.gemini_auto_compact_pct = 100; }, /Invalid gemini_auto_compact_pct '100' for project 'demo'/],
    [(reg) => { reg.projects.demo.gemini_auto_compact_pct = "50"; }, /Invalid gemini_auto_compact_pct '50' for project 'demo'/],
    [(reg) => { reg.projects.demo.gemini_auto_compact_pct = true; }, /Invalid gemini_auto_compact_pct 'True' for project 'demo'/],
    [(reg) => { reg.projects.demo.gemini_auto_compact_tokens = -5; }, /Invalid gemini_auto_compact_tokens '-5' for project 'demo'/],
    [(reg) => { reg.gemini_auto_compact_tokens = 9007199254740992; }, /Invalid gemini_auto_compact_tokens '9007199254740992' for registry/],
  ];
  for (const [mutate, pattern] of invalidCases) {
    const workspace = threadWorkspace();
    updateRegistry(workspace, (reg) => {
      reg.projects.demo.webhook_id = "fake-webhook-1";
      mutate(reg);
    });
    const refused = await runScript(workspace, "scripts/start-thread-session.sh", {
      args: ["demo", THREAD_ID, "--provider", "gemini"],
      env: { ...supervisorEnv(workspace), CCDM_AGY_BIN: fakeAgyBin(workspace) },
    });
    assert.equal(refused.exitCode, 1, refused.stderr || refused.stdout);
    assert.match(refused.stderr + refused.stdout, pattern);
    assert.deepEqual(agyEvents(workspace), []);
  }

  // 2. Top-level gemini_auto_compact_tokens is honored by a live Gemini thread.
  const topLevel = threadWorkspace();
  updateRegistry(topLevel, (reg) => { reg.gemini_auto_compact_tokens = 300000; });
  agyPlan(topLevel, {
    sessionIds: [SESSION_ID],
    turns: [{ usage: { used: 300000, size: 1048576 }, reply: "hit top-level tokens" }],
  });
  await supervised(topLevel);
  requestThread(topLevel);
  await threadRow(topLevel, (row) => row.provider === "gemini");
  threadMessage(topLevel, "boot-top-1", "run top-level check");
  await waitFor(
    () => webhookPosts(topLevel).some((post) => post.content === "Auto-compaction complete."),
    () => `top-level auto-compact: ${JSON.stringify(webhookPosts(topLevel).map((p) => p.content))}`,
    20000,
  );
  assert.deepEqual(webhookPosts(topLevel).map((post) => post.content), [
    "hit top-level tokens",
    "Auto-compaction started (context at 300k tokens, threshold 300k).",
    "Auto-compaction complete.",
  ]);

  // 3. Per-project 0 overrides top-level pct and tokens to disable auto-compaction.
  const disabled = threadWorkspace();
  updateRegistry(disabled, (reg) => {
    reg.gemini_auto_compact_pct = 40;
    reg.gemini_auto_compact_tokens = 300000;
    reg.projects.demo.gemini_auto_compact_pct = 0;
    reg.projects.demo.gemini_auto_compact_tokens = 0;
  });
  agyPlan(disabled, {
    sessionIds: [SESSION_ID],
    turns: [
      { usage: { used: 840000, size: 1048576 }, reply: "first high disabled" },
      { usage: { used: 840000, size: 1048576 }, reply: "second high disabled" },
    ],
  });
  await supervised(disabled);
  requestThread(disabled);
  await threadRow(disabled, (row) => row.provider === "gemini");
  threadMessage(disabled, "boot-dis-1", "high usage 1");
  await waitFor(() => webhookPosts(disabled).some((post) => post.content === "first high disabled"), () => "first disabled reply", 20000);
  await waitForThreadIdle(disabled, "demo", THREAD_ID);
  threadMessage(disabled, "live-dis-2", "high usage 2");
  await waitFor(() => webhookPosts(disabled).some((post) => post.content === "second high disabled"), () => "second disabled reply", 20000);
  await waitForThreadIdle(disabled, "demo", THREAD_ID);
  assert.equal(promptTexts(disabled).includes("/compact"), false);
  assert.deepEqual(webhookPosts(disabled).map((post) => post.content), ["first high disabled", "second high disabled"]);
});

test("Gemini thread auto-compaction runs with turn_agent_started and preserves ✅ turn marks on success and failure", async () => {
  const MARKS = ["⏳", "✅", "⚠️"];
  const FAST_MARKS = { CCDM_THREAD_STATUS_TICK_S: "0.1", CCDM_THREAD_STATUS_SETTLE_S: "0.3", CCDM_THREAD_TURN_MARKS: "1" };
  const shownMarks = (workspace) => {
    const count = new Map();
    for (const reaction of discord(workspace).reactions ?? []) {
      const emoji = decodeURIComponent(reaction.emoji);
      if (reaction.channelId === THREAD_ID && MARKS.includes(emoji)) {
        const key = `${reaction.messageId} ${emoji}`;
        count.set(key, (count.get(key) ?? 0) + 1);
      }
    }
    for (const reaction of discord(workspace).reactionDeletes ?? []) {
      const emoji = decodeURIComponent(reaction.emoji);
      if (reaction.channelId === THREAD_ID && MARKS.includes(emoji)) {
        const key = `${reaction.messageId} ${emoji}`;
        count.set(key, (count.get(key) ?? 0) - 1);
      }
    }
    return [...count].filter(([, times]) => times > 0).map(([key]) => key).sort();
  };

  const workspace = threadWorkspace();
  const compactGate = path.join(workspace.tmpDir, "thread-compact-release");
  const activityPath = path.join(workspace.routerStateDir, "launches", "demo", "threads", THREAD_ID, "activity.json");
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    compacts: [{ holdUntilFile: compactGate }, { error: "compaction backend error" }],
    turns: [
      { usage: { used: 524288, size: 1048576 }, reply: "first done" },
      { usage: QUARTER_USAGE, reply: "re-armed" },
      { usage: { used: 524288, size: 1048576 }, reply: "third done" },
    ],
  });
  await supervised(workspace, FAST_MARKS);
  requestThread(workspace);
  await threadRow(workspace, (row) => row.provider === "gemini");

  // 1. Turn 1 crosses 50%; while auto-compaction runs, activity.json marks turn_agent_started: true
  //    and preserves last_ordinary_turn_outcome: "completed", so boot-message-1 settles to ✅.
  threadMessage(workspace, "boot-message-1", "cross 50 percent");
  await waitFor(() => promptTexts(workspace).includes("/compact"), () => "thread auto-compact prompt", 20000);
  await waitFor(
    () => {
      if (!fs.existsSync(activityPath)) return false;
      const activity = JSON.parse(fs.readFileSync(activityPath, "utf8"));
      return activity.turn_running === true && activity.turn_agent_started === true;
    },
    () => `activity.json during auto-compact: ${fs.existsSync(activityPath) ? fs.readFileSync(activityPath, "utf8") : "missing"}`,
    15000,
  );
  const duringCompact = JSON.parse(fs.readFileSync(activityPath, "utf8"));
  assert.equal(duringCompact.turn_running, true);
  assert.equal(duringCompact.turn_agent_started, true);
  assert.equal(duringCompact.last_ordinary_turn_outcome, "completed");

  await waitFor(
    () => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅"]),
    () => `marks during auto-compact: ${JSON.stringify(shownMarks(workspace))}`,
    15000,
  );

  fs.writeFileSync(compactGate, "go");
  await waitFor(() => webhookPosts(workspace).some((post) => post.content === "Auto-compaction complete."), () => "auto-compact complete", 20000);
  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  assert.deepEqual(shownMarks(workspace), ["boot-message-1 ✅"]);

  // 2. Turn 2 drops below 50% to re-arm auto-compaction.
  threadMessage(workspace, "live-message-1", "re-arm turn");
  await waitFor(
    () => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅", "live-message-1 ✅"]),
    () => `marks after turn 2: ${JSON.stringify(shownMarks(workspace))}`,
    20000,
  );
  await waitForThreadIdle(workspace, "demo", THREAD_ID);

  // 3. Turn 3 crosses 50% and auto-compaction FAILS; owner input must still settle to ✅, never ⚠️.
  threadMessage(workspace, "live-message-2", "trigger failing compact");
  await waitFor(
    () => webhookPosts(workspace).some((post) => post.content === "**Error:** Auto-compaction failed."),
    () => `failing auto-compact: ${JSON.stringify(webhookPosts(workspace).map((p) => p.content))}`,
    20000,
  );
  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  await waitFor(
    () => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅", "live-message-1 ✅", "live-message-2 ✅"]),
    () => `marks after failing auto-compact: ${JSON.stringify(shownMarks(workspace))}`,
    15000,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(shownMarks(workspace), ["boot-message-1 ✅", "live-message-1 ✅", "live-message-2 ✅"]);

  const afterFailure = JSON.parse(fs.readFileSync(activityPath, "utf8"));
  assert.equal(afterFailure.turn_running, false);
  assert.equal(afterFailure.last_turn_outcome, "failed");
  assert.equal(afterFailure.last_turn_agent_started, true);
  assert.equal(afterFailure.last_ordinary_turn_outcome, "completed");

  const row = await threadRow(workspace);
  assert.equal(row.whose_turn, "owner");
  assert.equal(row.turn_outcome, "completed");

  const contents = webhookPosts(workspace).map((post) => post.content);
  assert.deepEqual(contents.filter((c) => c.startsWith("**Error:**")), ["**Error:** Auto-compaction failed."]);
  assert.deepEqual(contents, [
    "first done",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Auto-compaction complete.",
    "re-armed",
    "third done",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "**Error:** Auto-compaction failed.",
  ]);
});

test("mid-turn steer in a Gemini thread (bootstrap and post-restart) keeps turn_running true across handoff and never re-prepends the thread preamble", async () => {
  const workspace = threadWorkspace();
  const gateBoot = path.join(workspace.tmpDir, "gate-boot-steer");
  const gateRestart = path.join(workspace.tmpDir, "gate-restart-steer");
  const activityPath = path.join(workspace.routerStateDir, "launches", "demo", "threads", THREAD_ID, "activity.json");
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { holdUntilFile: gateBoot, reply: "boot done", appendSteersToReply: true },
      { holdUntilFile: gateRestart, reply: "restart done", appendSteersToReply: true },
    ],
  });
  await supervised(workspace);
  requestThread(workspace);
  await threadRow(workspace, (row) => row.provider === "gemini");

  // 1. Steer during the bootstrap turn.
  threadMessage(workspace, "boot-message-1", "start parser fix");
  await threadRow(workspace, (row) => row.state === "live");
  await waitFor(() => turnStarts(workspace).length === 1, () => "bootstrap turn started", 15000);
  await waitFor(
    () => fs.existsSync(activityPath) && JSON.parse(fs.readFileSync(activityPath, "utf8")).turn_running === true,
    () => "activity turn_running true during bootstrap",
    10000,
  );

  threadMessage(workspace, "boot-steer-1", "also check edge cases");
  await waitFor(() => steers(workspace).length === 1, () => "bootstrap steer delivered", 15000);
  assert.equal(JSON.parse(fs.readFileSync(activityPath, "utf8")).turn_running, true);
  assert.equal(turnStarts(workspace).length, 1);
  assert.equal(turnEnds(workspace).length, 0);

  const bootSteerReq = clientRequests(workspace, "session/prompt")[1];
  assert.deepEqual(bootSteerReq.params.prompt.map((b) => b.text), ["also check edge cases"]);

  fs.writeFileSync(gateBoot, "go");
  await waitFor(
    () => webhookPosts(workspace).some((post) => post.content === "boot done | also check edge cases"),
    () => `boot steer reply: ${JSON.stringify(webhookPosts(workspace).map((p) => p.content))}`,
    20000,
  );
  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  assert.equal(turnEnds(workspace).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(activityPath, "utf8")).turn_running, false);

  // 2. Restart thread: first prompt carries pendingThreadPreamble, steer into it must NOT re-prepend preamble.
  const restarted = await runScript(workspace, "scripts/threads.sh", { args: ["restart", THREAD_ID], env: supervisorEnv(workspace) });
  assert.equal(restarted.exitCode, 0, restarted.stderr || restarted.stdout);
  await waitFor(() => clientRequests(workspace, "session/resume").length === 1, () => "resumed thread session", 20000);
  await threadRow(workspace, (row) => row.state === "live", 20000);

  threadMessage(workspace, "after-restart-1", "resume parser work");
  await waitFor(() => turnStarts(workspace).length === 2, () => "post-restart turn started", 15000);
  const restartBlocks = clientRequests(workspace, "session/prompt")[2].params.prompt.map((b) => b.text);
  assert.equal(restartBlocks.length, 2, JSON.stringify(restartBlocks));
  assert.match(restartBlocks[0], new RegExp(`serving the Discord thread "Fix flaky test" \\(thread ${THREAD_ID}\\)`));
  assert.equal(restartBlocks[1], "resume parser work");

  threadMessage(workspace, "after-restart-steer-1", "add logging too");
  await waitFor(() => steers(workspace).length === 2, () => "post-restart steer delivered", 15000);
  assert.equal(JSON.parse(fs.readFileSync(activityPath, "utf8")).turn_running, true);
  assert.equal(turnStarts(workspace).length, 2);

  const restartSteerBlocks = clientRequests(workspace, "session/prompt")[3].params.prompt.map((b) => b.text);
  assert.deepEqual(restartSteerBlocks, ["add logging too"]);

  fs.writeFileSync(gateRestart, "go");
  await waitFor(
    () => webhookPosts(workspace).some((post) => post.content === "restart done | add logging too"),
    () => `restart steer reply: ${JSON.stringify(webhookPosts(workspace).map((p) => p.content))}`,
    20000,
  );
  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  assert.equal(turnEnds(workspace).length, 2);
  assert.deepEqual(overlaps(workspace), []);
});

test("guest steer into an agent-started Gemini thread turn clears turn_agent_started and settles guest's ⏳ to ✅ without creating reminder context", async () => {
  const MARKS = ["⏳", "✅", "⚠️"];
  const FAST_MARKS = { CCDM_THREAD_STATUS_TICK_S: "0.1", CCDM_THREAD_STATUS_SETTLE_S: "0.3", CCDM_THREAD_TURN_MARKS: "1" };
  const shownMarks = (ws) => {
    const count = new Map();
    for (const reaction of discord(ws).reactions ?? []) {
      const emoji = decodeURIComponent(reaction.emoji);
      if (reaction.channelId === THREAD_ID && MARKS.includes(emoji)) {
        const key = `${reaction.messageId} ${emoji}`;
        count.set(key, (count.get(key) ?? 0) + 1);
      }
    }
    for (const reaction of discord(ws).reactionDeletes ?? []) {
      const emoji = decodeURIComponent(reaction.emoji);
      if (reaction.channelId === THREAD_ID && MARKS.includes(emoji)) {
        const key = `${reaction.messageId} ${emoji}`;
        count.set(key, (count.get(key) ?? 0) - 1);
      }
    }
    return [...count].filter(([, times]) => times > 0).map(([key]) => key).sort();
  };

  const workspace = createRouterWorkspace({
    ...routerRegistry({
      demo: {
        channel_id: "demo-channel",
        type: "claude",
        transport: "router",
        guest_user_ids: ["guest-id"],
        screen_name: "demo_claude",
        assignment_generation: "gen-demo",
      },
      beta: {
        channel_id: "beta-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["demo"],
      },
    }),
    root_channels: ["root-channel"],
  });
  updateRegistry(workspace, (reg) => {
    reg.projects.demo.path = workspace.tmpDir;
    reg.projects.beta.path = workspace.tmpDir;
  });

  const gateAgent = path.join(workspace.tmpDir, "gate-guest-steer-agent");
  const activityPath = path.join(workspace.routerStateDir, "launches", "demo", "threads", THREAD_ID, "activity.json");
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { reply: "boot ok" },
      { holdUntilFile: gateAgent, reply: "handled guest steer", appendSteersToReply: true },
    ],
  });
  await routerWithWebhooks(workspace, ["demo", "beta"]);
  await startThreadSupervisor(workspace, { env: { CCDM_AGY_BIN: fakeAgyBin(workspace), ...FAST_MARKS } });

  writeProjectKey(workspace, "beta", "beta-thread-guest-key");
  const betaSocket = await rawRouterSocket(workspace);
  betaSocket.send({
    type: "hello",
    v: 1,
    role: "project",
    project: "beta",
    key: "beta-thread-guest-key",
    capabilities: ["agent_messages"],
  });
  await waitFor(() => betaSocket.frames.some((f) => f.type === "hello_ok"), () => "beta hello_ok", 10000);

  requestThread(workspace);
  await threadRow(workspace, (row) => row.provider === "gemini");
  threadMessage(workspace, "boot-message-1", "start thread");
  await threadRow(workspace, (row) => row.state === "live");
  await waitFor(() => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅"]), () => "boot settled", 20000);
  await waitForThreadIdle(workspace, "demo", THREAD_ID);

  const threadContextFile = registeredContextFile(workspace);
  assert.ok(threadContextFile, "expected thread reminder context file in MCP config");

  // Beta sends an Agent Request to the Gemini thread.
  betaSocket.send({
    type: "request",
    id: "req-guest-1",
    op: "agent_request",
    args: { target: `demo/${THREAD_ID}`, text: "Run background check", idempotency_key: "thread-guest-steer-1" },
  });
  await waitFor(() => betaSocket.frames.some((f) => f.type === "response" && f.id === "req-guest-1" && f.ok), () => "agent_request ok", 10000);
  await waitFor(() => turnStarts(workspace).length === 2, () => "agent-started thread turn started", 15000);
  await waitFor(
    () => {
      const a = JSON.parse(fs.readFileSync(activityPath, "utf8"));
      return a.turn_running === true && a.turn_agent_started === true;
    },
    () => "agent-started activity.json",
    10000,
  );
  assert.equal(fs.existsSync(threadContextFile), false, "agent-started turn must have no reminder context");

  // Guest steers into the agent-started thread turn: clears turn_agent_started (thread driver) without creating reminder context.
  threadMessage(workspace, "guest-steer-1", "also inspect metrics", { id: "guest-id", username: "Guest" });
  await waitFor(() => steers(workspace).length === 1, () => "guest steer delivered", 15000);
  await waitFor(
    () => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅", "guest-steer-1 ⏳"]),
    () => `guest steer ⏳: ${JSON.stringify(shownMarks(workspace))}`,
    15000,
  );
  const duringGuestSteer = JSON.parse(fs.readFileSync(activityPath, "utf8"));
  assert.equal(duringGuestSteer.turn_running, true);
  assert.equal(Boolean(duringGuestSteer.turn_agent_started), false);
  assert.equal(fs.existsSync(threadContextFile), false, "guest steer must not create activeReminderContext");

  fs.writeFileSync(gateAgent, "go");
  await waitFor(
    () => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅", "guest-steer-1 ✅"]),
    () => `guest steer ✅: ${JSON.stringify(shownMarks(workspace))}`,
    20000,
  );
  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  assert.equal(fs.existsSync(threadContextFile), false, "guest steer must still have no activeReminderContext after turn");
  assert.ok(webhookPosts(workspace).some((p) => p.content === "handled guest steer | also inspect metrics"));
});

test("steer rejection in a Gemini thread while an ordinary turn is active queues the follow-up and settles Thread Supervisor ⏳ cleanly", async () => {
  const MARKS = ["⏳", "✅", "⚠️"];
  const FAST_MARKS = { CCDM_THREAD_STATUS_TICK_S: "0.1", CCDM_THREAD_STATUS_SETTLE_S: "0.3", CCDM_THREAD_TURN_MARKS: "1" };
  const shownMarks = (ws) => {
    const count = new Map();
    for (const reaction of discord(ws).reactions ?? []) {
      const emoji = decodeURIComponent(reaction.emoji);
      if (reaction.channelId === THREAD_ID && MARKS.includes(emoji)) {
        const key = `${reaction.messageId} ${emoji}`;
        count.set(key, (count.get(key) ?? 0) + 1);
      }
    }
    for (const reaction of discord(ws).reactionDeletes ?? []) {
      const emoji = decodeURIComponent(reaction.emoji);
      if (reaction.channelId === THREAD_ID && MARKS.includes(emoji)) {
        const key = `${reaction.messageId} ${emoji}`;
        count.set(key, (count.get(key) ?? 0) - 1);
      }
    }
    return [...count].filter(([, times]) => times > 0).map(([key]) => key).sort();
  };

  const workspace = threadWorkspace();
  const gateP1 = path.join(workspace.tmpDir, "gate-reject-p1");
  const gateP2 = path.join(workspace.tmpDir, "gate-reject-p2");
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { reply: "boot done" },
      { holdUntilFile: gateP1, rejectSteer: true, reply: "p1 done" },
      { holdUntilFile: gateP2, reply: "p2 done" },
    ],
  });
  await supervised(workspace, FAST_MARKS);
  requestThread(workspace);
  await threadRow(workspace, (row) => row.provider === "gemini");

  threadMessage(workspace, "boot-message-1", "start");
  await threadRow(workspace, (row) => row.state === "live");
  await waitFor(() => JSON.stringify(shownMarks(workspace)) === JSON.stringify(["boot-message-1 ✅"]), () => "boot settled", 20000);
  await waitForThreadIdle(workspace, "demo", THREAD_ID);

  // Start ordinary P1, then send owner-2 which agy rejects as a steer -> queues behind P1.
  threadMessage(workspace, "owner-1", "first task");
  await waitFor(() => turnStarts(workspace).length === 2, () => "P1 started", 15000);
  await waitFor(() => shownMarks(workspace).includes("owner-1 ⏳"), () => "owner-1 ⏳", 15000);

  threadMessage(workspace, "owner-2", "follow-up rejected steer");
  await waitFor(() => steerRejections(workspace).length === 1, () => "steer rejected", 15000);
  await waitFor(() => shownMarks(workspace).includes("owner-2 ⏳"), () => "owner-2 ⏳", 15000);
  assert.equal(turnStarts(workspace).length, 2);

  // Release P1 -> queued owner-2 starts Turn 3; release P2 -> both replies post and no ⏳ is stranded.
  fs.writeFileSync(gateP1, "go");
  await waitFor(() => turnStarts(workspace).length === 3, () => "queued owner-2 started Turn 3", 15000);
  fs.writeFileSync(gateP2, "go");
  await waitFor(() => turnEnds(workspace).length === 3, () => "all 3 turns ended", 15000);
  await waitForThreadIdle(workspace, "demo", THREAD_ID);
  await waitFor(
    () => shownMarks(workspace).includes("owner-2 ✅") && !shownMarks(workspace).some((m) => m.endsWith("⏳")),
    () => `marks settled with no stranded ⏳: ${JSON.stringify(shownMarks(workspace))}`,
    15000,
  );

  const row = await threadRow(workspace);
  assert.equal(row.whose_turn, "owner");
  assert.equal(row.turn_outcome, "completed");
  assert.deepEqual(webhookPosts(workspace).map((p) => p.content), ["boot done", "p1 done", "p2 done"]);
  assert.equal(steerRejections(workspace).length, 1);
  assert.deepEqual(overlaps(workspace), []);
});
