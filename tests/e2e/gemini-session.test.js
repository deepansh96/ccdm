import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { injectDiscordMessage, injectDiscordReaction, waitForState } from "./support/bridge.js";
import { runScript } from "./support/runner.js";
import { startFakeHost } from "./support/session-fixture.js";
import { OWNER_ID, createRouterWorkspace, routerEnv, routerRegistry, routerWithWebhooks, runRouterCli } from "./support/router.js";
import { readState } from "./support/state.js";
import { platformGate } from "./support/platform.js";
import { cleanup } from "./support/teardown.js";


test.afterEach(cleanup);

// A Gemini project end to end: start-gemini-session.sh, the real Router and
// gemini-bridge.js, driving the fake agy (support/fake-agy.cjs) over ACP. The
// fake agy starts the session's real Discord MCP server, so replies travel
// MCP server -> Router -> project webhook like a live session's.
const SESSION_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const SECOND_SESSION_ID = "1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e";
const THIRD_SESSION_ID = "2c3d4e5f-6a7b-4c8d-8e9f-0a1b2c3d4e5f";
// 262,144 of a 1,048,576-token window is 25%.
const QUARTER_USAGE = { used: 262144, size: 1048576 };

function geminiWorkspace(project = {}) {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "gemini", transport: "router", guest_user_ids: ["guest-id"],
      screen_name: "demo_gemini", session_id: null, pid: null, ...project },
  }));
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.projects.demo.path = workspace.tmpDir;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  return workspace;
}

// The fixture PATH has no node, so agy is a wrapper naming it.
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

function agyPlan(workspace, plan) {
  fs.writeFileSync(path.join(workspace.stateDir, "agy-plan.json"), `${JSON.stringify(plan)}\n`);
}

function agyEvents(workspace) {
  const file = path.join(workspace.stateDir, "agy.ndjson");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

const clientRequests = (workspace, method) => agyEvents(workspace)
  .filter((event) => event.event === "client" && event.message.method === method).map((event) => event.message);
const promptTexts = (workspace) => clientRequests(workspace, "session/prompt")
  .map((message) => message.params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n"));

// On Windows the launcher needs a session host; each Workspace gets one fake host.
const fakeHosts = new WeakMap();
async function backendEnv(workspace) {
  if (process.platform !== "win32") return {};
  if (!fakeHosts.has(workspace)) fakeHosts.set(workspace, await startFakeHost(workspace, { env: routerEnv(workspace) }));
  return fakeHosts.get(workspace).env;
}

async function startGemini(workspace, args = [], extraEnv = {}) {
  return runScript(workspace, "scripts/start-gemini-session.sh", {
    args: ["demo", ...args],
    env: routerEnv(workspace, { ...await backendEnv(workspace), CCDM_AGY_BIN: fakeAgyBin(workspace), ...extraEnv }),
    timeoutMs: 30000,
  });
}

async function stopDemo(workspace) {
  return runScript(workspace, "scripts/stop-session.sh", { args: ["demo"], env: routerEnv(workspace, await backendEnv(workspace)), timeoutMs: 30000 });
}

const readRegistry = (workspace) => JSON.parse(fs.readFileSync(path.join(workspace.repoDir, "registry.json"), "utf8"));
const webhookMessages = (state) => state.fixtures.discord.messages.filter((message) => message.webhookId === "fake-webhook-1");
const webhookContents = (state) => webhookMessages(state).map((message) => message.content);
const botReactions = (state) => state.fixtures.discord.reactions.map(({ messageId, emoji }) => [messageId, decodeURIComponent(emoji)]);
const ownerMessage = (workspace, id, content) =>
  injectDiscordMessage(workspace, { id, channelId: "demo-channel", content, author: { id: OWNER_ID, username: "Owner" } });

async function geminiSession(plan, project = {}) {
  const workspace = geminiWorkspace(project);
  agyPlan(workspace, { sessionIds: [SESSION_ID, SECOND_SESSION_ID], ...plan });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);
  return workspace;
}

test("start-gemini-session runs agy acp in the project with the scoped Discord MCP server, and a reply posts as demo-gemini", async () => {
  const workspace = await geminiSession({ turns: [{ usage: QUARTER_USAGE, reply: "tests pass" }] },
    { gemini_model: "gemini-3.8-flash-low" });

  const status = await runRouterCli(workspace, ["status"]);
  assert.match(status.stdout, /sessions: 1\n  project demo scope=demo-channel connected=/);
  const registry = readRegistry(workspace);
  assert.equal(typeof registry.projects.demo.pid, "number");
  assert.equal(registry.projects.demo.session_id, SESSION_ID);

  const spawn = agyEvents(workspace).find((event) => event.event === "spawn");
  assert.deepEqual(spawn.argv, ["acp", "--dangerously-skip-permissions"]);
  assert.equal(fs.realpathSync(spawn.cwd), fs.realpathSync(workspace.tmpDir));
  const [created] = clientRequests(workspace, "session/new");
  assert.equal(created.params.cwd, workspace.tmpDir);
  assert.deepEqual(created.params.mcpServers.map((server) => server.name), ["discord-demo-channel"]);
  const mcpEnv = Object.fromEntries(created.params.mcpServers[0].env.map(({ name, value }) => [name, value]));
  assert.equal(mcpEnv.CCDM_ROUTER_KEY_FILE, path.join(workspace.routerStateDir, "keys", "demo.key"));
  assert.equal(mcpEnv.CCDM_CODEX_PROJECT, "demo");
  assert.match(created.params._meta.antigravity.systemPrompt.append, /discord-demo-channel/);
  for (const secret of ["root-bot-token", "fake-webhook-token", "DISCORD_BOT_TOKEN"]) {
    assert.equal(JSON.stringify(created).includes(secret), false, secret);
  }
  // A model id with a thinking-level suffix selects that model and level.
  assert.deepEqual(clientRequests(workspace, "session/set_config_option").map((message) => [message.params.configId, message.params.value]),
    [["model", "gemini-3.8-flash"], ["thought_level", "low"]]);

  ownerMessage(workspace, "owner-1", "please run the tests");
  const done = await waitForState(workspace, (next) => webhookContents(next).length > 0, 15000);
  assert.deepEqual(promptTexts(workspace), ["please run the tests"]);
  assert.deepEqual(done.fixtures.discord.messages.map(({ channelId, content, username, webhookId }) => ({ channelId, content, username, webhookId })),
    [{ channelId: "demo-channel", content: "tests pass", username: "demo-gemini · 25%", webhookId: "fake-webhook-1" }]);
  // The MCP server's op-only connection did not replace the bridge as the listener.
  const after = await runRouterCli(workspace, ["status"]);
  assert.match(after.stdout, /sessions: 1\n  project demo scope=demo-channel connected=/);
});

test("messages sent during a Gemini turn wait with ⏳ and go into the next turn together", async () => {
  const workspace = await geminiSession({ turns: [{ delayMs: 1500, reply: "first done" }, { reply: "both done" }] });

  ownerMessage(workspace, "owner-1", "first task");
  await waitForState(workspace, () => promptTexts(workspace).length === 1, 15000);
  ownerMessage(workspace, "owner-2", "also this");
  ownerMessage(workspace, "owner-3", "and that");
  await waitForState(workspace, (next) => botReactions(next).filter(([, emoji]) => emoji === "⏳").length === 2, 15000);
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("both done"), 15000);

  assert.deepEqual(promptTexts(workspace), [
    "first task",
    "[Queued message 1 of 2]\nalso this\n[Queued message 2 of 2]\nand that",
  ]);
  assert.deepEqual(webhookContents(done), ["first done", "both done"]);
  const cleared = await waitForState(workspace, (next) => (next.fixtures.discord.reactionDeletes ?? []).length === 2, 15000);
  assert.deepEqual(cleared.fixtures.discord.reactionDeletes.map(({ messageId, emoji }) => [messageId, decodeURIComponent(emoji)]),
    [["owner-2", "⏳"], ["owner-3", "⏳"]]);
});

test("a Gemini turn that ends with text but no reply call posts that text", async () => {
  const workspace = await geminiSession({ turns: [{ text: "Here is the answer." }] });

  ownerMessage(workspace, "owner-1", "what is it?");
  const done = await waitForState(workspace, (next) => webhookContents(next).length > 0, 15000);

  assert.deepEqual(webhookContents(done), ["Here is the answer."]);
});

test("an owner reaction with any emoji on a Gemini reply reaches the next turn", async () => {
  const workspace = await geminiSession({ turns: [{ reply: "Choose A or B" }, { reply: "chosen B" }] });

  ownerMessage(workspace, "owner-1", "give me options");
  const replied = await waitForState(workspace, (next) => webhookContents(next).includes("Choose A or B"), 15000);
  const [reply] = replied.fixtures.discord.messages.filter((message) => message.content === "Choose A or B");
  injectDiscordReaction(workspace, {
    id: "choice-b",
    channelId: "demo-channel",
    emoji: "🇧",
    messageId: reply.id,
    user: { id: OWNER_ID, username: "Owner" },
    message: {
      author: { bot: true, id: "fake-webhook-1", username: "demo-gemini" },
      webhookId: "fake-webhook-1",
      content: "Choose A or B",
      partial: true,
    },
  });
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("chosen B"), 15000);

  assert.deepEqual(promptTexts(workspace), [
    "give me options",
    `User Owner reacted 🇧 to your message: "Choose A or B" (message ID: ${reply.id}).`,
  ]);
  assert.deepEqual(webhookContents(done), ["Choose A or B", "chosen B"]);
});

test("a failed Gemini prompt posts the error and the next message still runs", async () => {
  const workspace = await geminiSession({ turns: [{ error: "quota exhausted" }, { reply: "recovered" }] });

  ownerMessage(workspace, "owner-1", "first");
  await waitForState(workspace, (next) => webhookContents(next).length > 0, 15000);
  ownerMessage(workspace, "owner-2", "second");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("recovered"), 15000);

  assert.deepEqual(webhookContents(done), ["**Error:** quota exhausted", "recovered"]);
});

test("/clear cancels the running Gemini turn and opens a fresh agy session; /compact runs agy's compact", async () => {
  const workspace = await geminiSession({ turns: [{ holdUntilCancel: true }, { reply: "fresh" }] });

  ownerMessage(workspace, "owner-1", "long task");
  await waitForState(workspace, () => promptTexts(workspace).length === 1, 15000);
  ownerMessage(workspace, "cmd-clear", "/clear");
  await waitForState(workspace, (next) => webhookContents(next).some((content) => content.startsWith("Conversation cleared")), 15000);
  ownerMessage(workspace, "owner-2", "after clear");
  await waitForState(workspace, (next) => webhookContents(next).includes("fresh"), 15000);
  ownerMessage(workspace, "cmd-compact", "/compact");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("Compaction complete."), 15000);

  assert.deepEqual(clientRequests(workspace, "session/cancel").map((message) => message.params.sessionId), [SESSION_ID]);
  assert.deepEqual(clientRequests(workspace, "session/new").length, 2);
  assert.deepEqual(clientRequests(workspace, "session/prompt").map((message) => message.params.sessionId),
    [SESSION_ID, SECOND_SESSION_ID, SECOND_SESSION_ID]);
  assert.equal(promptTexts(workspace).at(-1), "/compact");
  // The reply posts before its turn ends, so /compact may still be queued behind it.
  assert.deepEqual(webhookContents(done).filter((content) => content !== "Compaction queued."), [
    "Conversation cleared — fresh session started.", "fresh", "Compaction started.", "Compaction complete.",
  ]);
  assert.deepEqual(botReactions(done).filter(([id]) => id.startsWith("cmd-")), [["cmd-clear", "🔄"], ["cmd-compact", "🔄"]]);
});

test("stop-session stops the Gemini bridge and clears its key, launch files and registry runtime", async () => {
  const workspace = await geminiSession({});
  const pid = readRegistry(workspace).projects.demo.pid;

  const stopped = await stopDemo(workspace);

  assert.equal(stopped.exitCode, 0, stopped.stderr || stopped.stdout);
  assert.match(stopped.stdout, /Stopping recorded process tree for 'demo'/);
  assert.throws(() => process.kill(pid, 0));
  assert.equal(fs.existsSync(path.join(workspace.routerStateDir, "keys", "demo.key")), false);
  assert.equal(fs.existsSync(path.join(workspace.routerStateDir, "launches", "demo")), false);
  assert.deepEqual([readRegistry(workspace).projects.demo.pid, readRegistry(workspace).projects.demo.session_id], [null, null]);
  assert.equal(readState(workspace.stateDir).fixtures.tmux.sessions.demo_gemini, undefined);
});

test("a Gemini launch with a model agy does not offer fails, names the model, and cleans up", async () => {
  const workspace = geminiWorkspace({ gemini_model: "gemini-9-ultra" });
  agyPlan(workspace, {});
  await routerWithWebhooks(workspace, ["demo"]);

  const started = await startGemini(workspace);

  assert.notEqual(started.exitCode, 0);
  assert.match(started.stderr + started.stdout, /Unknown Gemini model 'gemini-9-ultra'/);
  assert.equal(readState(workspace.stateDir).fixtures.tmux.sessions.demo_gemini, undefined);
  assert.equal(fs.existsSync(path.join(workspace.routerStateDir, "keys", "demo.key")), false);
  assert.equal(readRegistry(workspace).projects.demo.pid, null);
});

test("start-gemini-session --resume continues a saved agy conversation and refuses a missing one", async () => {
  const workspace = geminiWorkspace();
  agyPlan(workspace, { turns: [{ reply: "resumed" }] });
  await routerWithWebhooks(workspace, ["demo"]);

  const missing = await startGemini(workspace, ["--resume", SESSION_ID]);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /agy conversation .* is missing/);
  assert.deepEqual(agyEvents(workspace), []);

  const conversations = path.join(workspace.homeDir, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(conversations, { recursive: true });
  fs.writeFileSync(path.join(conversations, `${SESSION_ID}.db`), "");
  const resumed = await startGemini(workspace, ["--resume", SESSION_ID]);
  assert.equal(resumed.exitCode, 0, resumed.stderr || resumed.stdout);
  assert.deepEqual(clientRequests(workspace, "session/resume").map((message) => message.params.sessionId), [SESSION_ID]);
  assert.equal(clientRequests(workspace, "session/new").length, 0);
  ownerMessage(workspace, "owner-1", "where were we?");
  const done = await waitForState(workspace, (next) => webhookContents(next).length > 0, 15000);
  assert.deepEqual(webhookContents(done), ["resumed"]);
});

test("start-gemini-session refuses a project that is not a Gemini project", async () => {
  const workspace = geminiWorkspace({ type: "codex" });

  const started = await startGemini(workspace);

  assert.equal(started.exitCode, 1);
  assert.match(started.stderr, /is a codex project, not a gemini one/);
  assert.deepEqual(agyEvents(workspace), []);
});

const overlaps = (workspace) => agyEvents(workspace).filter((event) => event.event === "overlap");
const agyPids = (workspace) => [...new Set(agyEvents(workspace).filter((event) => event.event === "spawn").map((event) => event.pid))];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("agy's tool permission requests get allow_always, and a reply call that fails falls back to the turn's text", async () => {
  const workspace = await geminiSession({ turns: [
    { permission: true, reply: "ran it" },
    { replyFails: true, reply: "never posted", text: "Fallback answer." },
  ] });

  ownerMessage(workspace, "owner-1", "run the build");
  await waitForState(workspace, (next) => webhookContents(next).includes("ran it"), 15000);
  ownerMessage(workspace, "owner-2", "and summarize");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("Fallback answer."), 15000);

  const [permission] = agyEvents(workspace).filter((event) => event.event === "permission");
  assert.deepEqual(permission.answer, { outcome: { outcome: "selected", optionId: "always" } });
  assert.deepEqual(webhookContents(done), ["ran it", "Fallback answer."]);
});

test("a message sent while /compact runs waits for it, so two Gemini prompts never run at once", async () => {
  const workspace = await geminiSession({ compactDelayMs: 1500, turns: [{ reply: "after compact" }] });

  // The message lands while the bridge is still posting "Compaction started.".
  ownerMessage(workspace, "cmd-compact", "/compact");
  ownerMessage(workspace, "owner-1", "next task");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("after compact"), 15000);

  assert.deepEqual(overlaps(workspace), []);
  assert.deepEqual(promptTexts(workspace), ["/compact", "next task"]);
  assert.deepEqual(webhookContents(done), ["Compaction started.", "Compaction complete.", "after compact"]);
  assert.ok(botReactions(done).some(([id, emoji]) => id === "owner-1" && emoji === "⏳"));
});

test("a /clear whose running turn ignores the cancel stops the Gemini session instead of leaving it stuck", async () => {
  const workspace = geminiWorkspace();
  agyPlan(workspace, { sessionIds: [SESSION_ID, SECOND_SESSION_ID], turns: [{ holdUntilCancel: true, ignoreCancel: true }] });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace, [], { GEMINI_CANCEL_TIMEOUT_MS: "1000" });
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);
  const pid = readRegistry(workspace).projects.demo.pid;

  ownerMessage(workspace, "owner-1", "long task");
  await waitForState(workspace, () => promptTexts(workspace).length === 1, 15000);
  ownerMessage(workspace, "cmd-clear", "/clear");
  const done = await waitForState(workspace, (next) => webhookContents(next).some((content) => content.startsWith("**Error:** Failed to clear")), 15000);

  assert.deepEqual(webhookContents(done), [
    "**Error:** Failed to clear — the running turn did not stop within 1 s of a cancel. The session is stopping; restart it.",
  ]);
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(pid), false, "the bridge exited");
  assert.equal(clientRequests(workspace, "session/new").length, 1);
});

test("/restart waits for a slow-exiting agy before relaunching the Gemini project", async () => {
  const workspace = await geminiSession({ exitDelayMs: 4000 });
  const before = readRegistry(workspace).projects.demo.pid;
  const [firstAgy] = agyPids(workspace);

  ownerMessage(workspace, "cmd-restart", "/restart");
  const deadline = Date.now() + 30000;
  for (;;) {
    const after = readRegistry(workspace).projects.demo.pid;
    if (typeof after === "number" && after !== before && agyPids(workspace).length === 2) {
      const status = await runRouterCli(workspace, ["status"]);
      if (/sessions: 1\n  project demo scope=demo-channel connected=/.test(status.stdout)) break;
    }
    assert.ok(Date.now() < deadline, `demo never relaunched: ${JSON.stringify({ before, after, agy: agyPids(workspace) })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  assert.equal(alive(firstAgy), false, "the first agy exited");
  assert.equal(alive(before), false, "the first bridge exited");
  const state = readState(workspace.stateDir);
  assert.deepEqual(webhookContents(state), ["Restarting session — fresh session coming up."]);
  assert.deepEqual(botReactions(state), [["cmd-restart", "🔄"]]);
});

test("stop-session takes the Gemini session's agy down too, found by its name and launch key", async () => {
  const workspace = await geminiSession({});
  const [agyPid] = agyPids(workspace);
  assert.ok(alive(agyPid));

  const stopped = await stopDemo(workspace);

  assert.equal(stopped.exitCode, 0, stopped.stderr || stopped.stdout);
  for (let i = 0; i < 50 && alive(agyPid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(agyPid), false);
});

test("start-gemini-session --resume refuses while the project's session already runs", async () => {
  const workspace = await geminiSession({});

  const resumed = await startGemini(workspace, ["--resume", SESSION_ID]);

  assert.equal(resumed.exitCode, 1);
  assert.match(resumed.stderr, /Refusing to resume 'demo': session 'demo_gemini' is already running/);
  assert.equal(clientRequests(workspace, "session/resume").length, 0);
});

test("start-gemini-session refuses a gemini_effort agy has no level for, before launching", async () => {
  const workspace = geminiWorkspace({ gemini_effort: "max" });

  const started = await startGemini(workspace);

  assert.equal(started.exitCode, 1);
  assert.match(started.stderr, /Invalid gemini_effort 'max' for 'demo'/);
  assert.deepEqual(agyEvents(workspace), []);
});

// A second Google account is a second agy home: agy runs with it as HOME,
// while the agent's shell commands and the Discord MCP server keep the real one.
const ACCOUNT_HOMES = platformGate("posix", "agy on Windows does not take its account from HOME, so an account home other than the user's own is refused there");

function withGeminiAccounts(workspace, accounts) {
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.gemini_accounts = accounts;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
}

test("a project's gemini_account runs agy under that account's home, with the real home kept for its shells", ACCOUNT_HOMES, async () => {
  const workspace = geminiWorkspace({ gemini_account: "agy-work" });
  const accountHome = path.join(workspace.tmpRoot, "agy-work-home");
  fs.mkdirSync(accountHome);
  withGeminiAccounts(workspace, { "agy-main": "~", "agy-work": accountHome });
  agyPlan(workspace, { sessionIds: [SESSION_ID], turns: [{ reply: "from work" }] });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  const spawn = agyEvents(workspace).find((event) => event.event === "spawn");
  assert.equal(spawn.home, accountHome);
  const shell = agyEvents(workspace).find((event) => event.event === "shell");
  assert.deepEqual([shell.zsh, shell.bash], [workspace.homeDir, workspace.homeDir]);
  const [created] = clientRequests(workspace, "session/new");
  const mcpEnv = Object.fromEntries(created.params.mcpServers[0].env.map(({ name, value }) => [name, value]));
  assert.equal(mcpEnv.HOME, workspace.homeDir);
  // agy keeps the conversation under the account's home, not the real one.
  assert.ok(fs.existsSync(path.join(accountHome, ".gemini", "antigravity-cli", "conversations", `${SESSION_ID}.db`)));
  assert.equal(fs.existsSync(path.join(workspace.homeDir, ".gemini", "antigravity-cli", "conversations", `${SESSION_ID}.db`)), false);
  ownerMessage(workspace, "owner-1", "hello");
  const done = await waitForState(workspace, (next) => webhookContents(next).length > 0, 15000);
  assert.deepEqual(webhookContents(done), ["from work"]);

  // --resume looks for the conversation in the account's home.
  const stopped = await runScript(workspace, "scripts/stop-session.sh", { args: ["demo"], env: routerEnv(workspace) });
  assert.equal(stopped.exitCode, 0, stopped.stderr || stopped.stdout);
  const resumed = await startGemini(workspace, ["--resume", SESSION_ID]);
  assert.equal(resumed.exitCode, 0, resumed.stderr || resumed.stdout);
  assert.deepEqual(clientRequests(workspace, "session/resume").map((message) => message.params.sessionId), [SESSION_ID]);
});

test("the user's own home as a Gemini account runs agy unchanged", async () => {
  const workspace = geminiWorkspace({ gemini_account: "agy-main" });
  withGeminiAccounts(workspace, { "agy-main": "~" });
  agyPlan(workspace, { sessionIds: [SESSION_ID] });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  assert.equal(agyEvents(workspace).find((event) => event.event === "spawn").home, workspace.homeDir);
  assert.ok(fs.existsSync(path.join(workspace.homeDir, ".gemini", "antigravity-cli", "conversations", `${SESSION_ID}.db`)));
});

test("start-gemini-session refuses an unknown gemini_account or a missing account home, before launching", async () => {
  const unknown = geminiWorkspace({ gemini_account: "agy-nope" });
  withGeminiAccounts(unknown, { "agy-work": "~/.agy-work" });
  const refused = await startGemini(unknown);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /project 'demo' gemini_account 'agy-nope' is not an alias in gemini_accounts/);

  const missing = geminiWorkspace({ gemini_account: "agy-work" });
  withGeminiAccounts(missing, { "agy-work": path.join(missing.tmpRoot, "never-signed-in") });
  const absent = await startGemini(missing);
  assert.equal(absent.exitCode, 1);
  assert.match(absent.stderr, process.platform === "win32"
    ? /Gemini account 'agy-work' home '.*never-signed-in' is not your own home; agy on Windows does not take its account from HOME/
    : /Gemini account 'agy-work' home '.*never-signed-in' is missing; sign in there first/);
  assert.deepEqual(agyEvents(unknown), []);
  assert.deepEqual(agyEvents(missing), []);
});

test("a Router migration resumes a Gemini project's conversation from its gemini_account's home", ACCOUNT_HOMES, async () => {
  const { createRequire } = await import("node:module");
  const { resolveResume } = createRequire(import.meta.url)("../../scripts/router/resume.js");
  const workspace = geminiWorkspace({ gemini_account: "agy-work", session_id: SESSION_ID });
  const accountHome = path.join(workspace.tmpRoot, "agy-work-home");
  const conversations = path.join(accountHome, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(conversations, { recursive: true });
  withGeminiAccounts(workspace, { "agy-work": accountHome });
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const resolve = () => resolveResume("demo", readRegistry(workspace).projects.demo, { registryFile });

  assert.match(resolve().skip, new RegExp(`conversation ${SESSION_ID} is missing from .*agy-work-home/\\.gemini/antigravity-cli`));
  fs.writeFileSync(path.join(conversations, `${SESSION_ID}.db`), "");
  assert.deepEqual(resolve(), { id: SESSION_ID, source: "registry session_id" });
  withGeminiAccounts(workspace, {});
  assert.match(resolve().skip, /Gemini home unresolved: .*'agy-work' is not an alias in gemini_accounts/);
});

test("a Gemini account session refuses a bash agy wrapper, which would hand agy the real home back", platformGate("posix", "drives a bash agy wrapper, which Windows cannot run"), async () => {
  const workspace = geminiWorkspace({ gemini_account: "agy-work" });
  const accountHome = path.join(workspace.tmpRoot, "agy-work-home");
  fs.mkdirSync(accountHome);
  withGeminiAccounts(workspace, { "agy-work": accountHome });
  await routerWithWebhooks(workspace, ["demo"]);
  const wrapper = path.join(workspace.tmpRoot, "bash-agy", "agy");
  fs.mkdirSync(path.dirname(wrapper));
  fs.writeFileSync(wrapper, `#!/bin/bash\nexec -a agy '${process.execPath}' '${path.join(workspace.repoDir, "tests/e2e/support/fake-agy.cjs")}' "$@"\n`);
  fs.chmodSync(wrapper, 0o755);

  const started = await startGemini(workspace, [], { CCDM_AGY_BIN: wrapper });

  assert.equal(started.exitCode, 1);
  assert.match(started.stderr + started.stdout, /is a bash or zsh script, which cannot run under the Gemini account home/);
  assert.deepEqual(agyEvents(workspace), []);
});

test("Windows refuses a gemini_account whose home is not the user's own, before launching", platformGate("win32", "the refusal exists only on Windows"), async () => {
  const workspace = geminiWorkspace({ gemini_account: "agy-work" });
  const accountHome = path.join(workspace.tmpRoot, "agy-work-home");
  fs.mkdirSync(accountHome);
  withGeminiAccounts(workspace, { "agy-work": accountHome });
  await routerWithWebhooks(workspace, ["demo"]);

  const refused = await startGemini(workspace);

  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /Gemini account 'agy-work' home '.*agy-work-home' is not your own home; agy on Windows does not take its account from HOME/);
  assert.deepEqual(agyEvents(workspace), []);
});

test("gemini_auto_compact_tokens (70% of 512k = 358400) auto-compacts after crossing threshold, ignores /compact usage, queues mid-compact input, and re-arms after drop", async () => {
  const THRESHOLD_70_OF_512K = 358400;
  const workspace = await geminiSession({
    compactDelayMs: 600,
    // Real agy acp reports the summarizer's pre-compaction tokens during /compact;
    // the bridge must ignore them so auto-compaction never loops.
    compactUsage: { used: 362000, size: 1048576 },
    turns: [
      // Even if cumulative prompt totalTokens across tool steps exceeds the threshold,
      // only usage_update.used (live context occupancy) triggers auto-compaction.
      { usage: { used: 350000, size: 1048576 }, promptUsage: { totalTokens: 700000 }, reply: "under threshold" },
      { usage: { used: THRESHOLD_70_OF_512K, size: 1048576 }, reply: "hit threshold" },
      { usage: { used: 45000, size: 1048576 }, reply: "post compact turn" },
      { usage: { used: 370000, size: 1048576 }, reply: "hit threshold again" },
    ],
  }, { gemini_auto_compact_tokens: THRESHOLD_70_OF_512K });

  ownerMessage(workspace, "owner-1", "turn one");
  await waitForState(workspace, (next) => webhookContents(next).includes("under threshold"), 15000);
  assert.deepEqual(promptTexts(workspace), ["turn one"]);

  ownerMessage(workspace, "owner-2", "turn two");
  await waitForState(workspace, (next) => webhookContents(next).some((content) => content.startsWith("Auto-compaction started")), 15000);
  // A message arriving during auto-compaction queues with ⏳ and runs right after.
  ownerMessage(workspace, "owner-3", "turn three");
  await waitForState(workspace, (next) => webhookContents(next).includes("post compact turn"), 15000);

  // Now that usage dropped to 45k, crossing 358.4k again re-triggers auto-compaction.
  ownerMessage(workspace, "owner-4", "turn four");
  const done = await waitForState(workspace, (next) =>
    webhookContents(next).filter((content) => content === "Auto-compaction complete.").length === 2, 15000);

  assert.deepEqual(overlaps(workspace), []);
  assert.deepEqual(promptTexts(workspace), ["turn one", "turn two", "/compact", "turn three", "turn four", "/compact"]);
  assert.deepEqual(webhookContents(done), [
    "under threshold",
    "hit threshold",
    "Auto-compaction started (context at 358.4k tokens, threshold 358.4k).",
    "Auto-compaction complete.",
    "post compact turn",
    "hit threshold again",
    "Auto-compaction started (context at 370k tokens, threshold 358.4k).",
    "Auto-compaction complete.",
  ]);
  assert.ok(botReactions(done).some(([id, emoji]) => id === "owner-3" && emoji === "⏳"));
});

test("failed auto-compaction posts one error, cools down for 3 turns, and retries near a full 1M context window", async () => {
  const NEAR_FULL = { used: 1020000, size: 1048576 };
  const workspace = await geminiSession({
    compacts: [{ error: "compaction backend error" }, {}],
    turns: [
      { usage: NEAR_FULL, reply: "turn 1 high" },
      { usage: NEAR_FULL, reply: "turn 2 cooldown" },
      { usage: NEAR_FULL, reply: "turn 3 cooldown" },
      { usage: NEAR_FULL, reply: "turn 4 cooldown" },
      { usage: NEAR_FULL, reply: "turn 5 retry" },
    ],
  });

  ownerMessage(workspace, "owner-1", "turn 1");
  await waitForState(workspace, (next) => webhookContents(next).includes("**Error:** Auto-compaction failed."), 15000);

  // Three consecutive high-usage turns stay in cooldown without looping.
  for (const [index, reply] of [[2, "turn 2 cooldown"], [3, "turn 3 cooldown"], [4, "turn 4 cooldown"]]) {
    ownerMessage(workspace, `owner-${index}`, `turn ${index}`);
    await waitForState(workspace, (next) => webhookContents(next).includes(reply), 15000);
  }
  assert.equal(promptTexts(workspace).filter((text) => text === "/compact").length, 1);

  // Turn 5 (after 3 cooldown turns) retries even at 1,020,000 / 1,048,576 and succeeds.
  ownerMessage(workspace, "owner-5", "turn 5");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);

  assert.deepEqual(promptTexts(workspace), ["turn 1", "/compact", "turn 2", "turn 3", "turn 4", "turn 5", "/compact"]);
  const contents = webhookContents(done);
  // Failed auto-compaction posts only the single compaction error, never a duplicate raw prompt error.
  assert.deepEqual(contents.filter((content) => content.startsWith("**Error:**")), ["**Error:** Auto-compaction failed."]);
  assert.equal(contents.some((content) => content.includes("compaction backend error")), false);
  assert.deepEqual(contents, [
    "turn 1 high",
    "Auto-compaction started (context at 97% · 1020k tokens, threshold 50%).",
    "**Error:** Auto-compaction failed.",
    "turn 2 cooldown",
    "turn 3 cooldown",
    "turn 4 cooldown",
    "turn 5 retry",
    "Auto-compaction started (context at 97% · 1020k tokens, threshold 50%).",
    "Auto-compaction complete.",
  ]);
});

test("sticky post-compaction usage skips one turn and cools down before retrying, while /clear resets cooldown and cancels in-flight auto-compaction", async () => {
  const HIGH = { used: 600000, size: 1048576 };
  const workspace = await geminiSession({
    sessionIds: [SESSION_ID, SECOND_SESSION_ID, THIRD_SESSION_ID],
    compacts: [{}, {}, { holdUntilCancel: true }],
    turns: [
      { usage: HIGH, reply: "sticky 1" },
      { usage: { used: 610000, size: 1048576 }, reply: "sticky 2 skipped" },
      { usage: { used: 615000, size: 1048576 }, reply: "sticky 3 cooldown" },
      { usage: { used: 620000, size: 1048576 }, reply: "sticky 4 cooldown" },
      { usage: { used: 625000, size: 1048576 }, reply: "sticky 5 retry" },
      { usage: { used: 630000, size: 1048576 }, reply: "post-retry skipped" },
      { usage: HIGH, reply: "after first clear" },
      { usage: QUARTER_USAGE, reply: "after cancelling compact" },
    ],
  });

  // 1. Sticky usage after successful compaction: skips turn 2 (just-succeeded), cools down turns 3 & 4, retries on turn 5.
  ownerMessage(workspace, "owner-1", "turn 1");
  await waitForState(workspace, (next) => webhookContents(next).filter((c) => c === "Auto-compaction complete.").length === 1, 15000);
  for (const [index, reply] of [[2, "sticky 2 skipped"], [3, "sticky 3 cooldown"], [4, "sticky 4 cooldown"]]) {
    ownerMessage(workspace, `owner-${index}`, `turn ${index}`);
    await waitForState(workspace, (next) => webhookContents(next).includes(reply), 15000);
  }
  assert.equal(promptTexts(workspace).filter((text) => text === "/compact").length, 1);

  ownerMessage(workspace, "owner-5", "turn 5");
  await waitForState(workspace, (next) => webhookContents(next).filter((c) => c === "Auto-compaction complete.").length === 2, 15000);

  // Turn 6 stays high and enters the post-success cooldown (no compaction runs).
  ownerMessage(workspace, "owner-6", "turn 6");
  await waitForState(workspace, (next) => webhookContents(next).includes("post-retry skipped"), 15000);
  assert.equal(promptTexts(workspace).filter((text) => text === "/compact").length, 2);

  // 2. /clear resets cooldown, so the next high-usage turn triggers auto-compaction immediately.
  ownerMessage(workspace, "cmd-clear-1", "/clear");
  await waitForState(workspace, (next) => webhookContents(next).filter((c) => c.startsWith("Conversation cleared")).length === 1, 15000);

  // Auto-compaction #3 holds until cancelled; /clear mid-compaction cancels it cleanly without completion/error notices.
  ownerMessage(workspace, "owner-7", "turn 7");
  await waitForState(workspace, () => promptTexts(workspace).filter((text) => text === "/compact").length === 3, 15000);
  ownerMessage(workspace, "cmd-clear-2", "/clear");
  await waitForState(workspace, (next) => webhookContents(next).filter((c) => c.startsWith("Conversation cleared")).length === 2, 15000);

  ownerMessage(workspace, "owner-8", "turn 8");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("after cancelling compact"), 15000);

  assert.deepEqual(overlaps(workspace), []);
  // cmd-clear-2 cancelled the in-flight auto-compaction on SECOND_SESSION_ID.
  assert.deepEqual(
    clientRequests(workspace, "session/cancel").filter((message) => message.params.sessionId === SECOND_SESSION_ID).length,
    1,
  );
  assert.equal(clientRequests(workspace, "session/new").length, 3);
  assert.equal(webhookContents(done).filter((c) => c === "Auto-compaction complete.").length, 2);
  assert.equal(webhookContents(done).some((c) => c.startsWith("**Error:**")), false);
  assert.deepEqual(promptTexts(workspace), [
    "turn 1", "/compact", "turn 2", "turn 3", "turn 4", "turn 5", "/compact",
    "turn 6", "turn 7", "/compact", "turn 8",
  ]);
});

test("start-gemini-session honors top-level gemini_auto_compact_tokens, lets project 0 disable it, and refuses invalid non-int/out-of-range values", async () => {
  const invalidCases = [
    [{ gemini_auto_compact_pct: "50" }, /Invalid gemini_auto_compact_pct '50'/],
    [{ gemini_auto_compact_pct: 50.5 }, /Invalid gemini_auto_compact_pct '50\.5'/],
    [{ gemini_auto_compact_pct: true }, /Invalid gemini_auto_compact_pct 'True'/],
    [{ gemini_auto_compact_pct: -5 }, /Invalid gemini_auto_compact_pct '-5'/],
    [{ gemini_auto_compact_pct: 100 }, /Invalid gemini_auto_compact_pct '100'/],
    [{ gemini_auto_compact_tokens: "358400" }, /Invalid gemini_auto_compact_tokens '358400'/],
    [{ gemini_auto_compact_tokens: 358400.5 }, /Invalid gemini_auto_compact_tokens '358400\.5'/],
    [{ gemini_auto_compact_tokens: false }, /Invalid gemini_auto_compact_tokens 'False'/],
    [{ gemini_auto_compact_tokens: -5 }, /Invalid gemini_auto_compact_tokens '-5'/],
    [{ gemini_auto_compact_tokens: 9007199254740992 }, /Invalid gemini_auto_compact_tokens '9007199254740992'/],
  ];
  for (const [override, pattern] of invalidCases) {
    const invalid = geminiWorkspace(override);
    const refused = await startGemini(invalid);
    assert.equal(refused.exitCode, 1, JSON.stringify(override));
    assert.match(refused.stderr, pattern, JSON.stringify(override));
    assert.deepEqual(agyEvents(invalid), [], JSON.stringify(override));
  }

  // Project-level gemini_auto_compact_tokens: 0 disables top-level gemini_auto_compact_tokens.
  const workspace = geminiWorkspace({ gemini_auto_compact_tokens: 0 });
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  registry.gemini_auto_compact_tokens = 358400;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { usage: { used: 400000, size: 1048576 }, reply: "disabled first" },
      { usage: { used: 400000, size: 1048576 }, reply: "disabled follow-up" },
    ],
  });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  ownerMessage(workspace, "owner-1", "high usage while disabled");
  await waitForState(workspace, (next) => webhookContents(next).includes("disabled first"), 15000);
  ownerMessage(workspace, "owner-2", "follow-up while disabled");
  await waitForState(workspace, (next) => webhookContents(next).includes("disabled follow-up"), 15000);
  assert.deepEqual(promptTexts(workspace), ["high usage while disabled", "follow-up while disabled"]);
});

test("Gemini sessions auto-compact at 50% by default without letting /compact usage overwrite context %, and 0 disables the default", async () => {
  // No gemini_auto_compact_pct configured: defaults to 50%.
  const workspace = await geminiSession({
    // 535,000 / 1,048,576 rounds to 51%; during /compact it must NOT overwrite the pre-compaction 50%.
    compactUsage: { used: 535000, size: 1048576 },
    turns: [
      { usage: { used: 513802, size: 1048576 }, reply: "at 49 percent" },
      { usage: { used: 524288, size: 1048576 }, reply: "at 50 percent" },
      { usage: { used: 80000, size: 1048576 }, reply: "after compact" },
    ],
  });

  ownerMessage(workspace, "owner-1", "turn one");
  await waitForState(workspace, (next) => webhookContents(next).includes("at 49 percent"), 15000);
  assert.deepEqual(promptTexts(workspace), ["turn one"]);

  ownerMessage(workspace, "owner-2", "turn two");
  await waitForState(workspace, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);

  ownerMessage(workspace, "owner-3", "turn three");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("after compact"), 15000);

  assert.deepEqual(promptTexts(workspace), ["turn one", "turn two", "/compact", "turn three"]);
  assert.deepEqual(webhookContents(done), [
    "at 49 percent",
    "at 50 percent",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Auto-compaction complete.",
    "after compact",
  ]);
  const compactDoneMessage = webhookMessages(done).find((message) => message.content === "Auto-compaction complete.");
  assert.equal(compactDoneMessage.username, "demo-gemini · 50%");

  // Project-level gemini_auto_compact_pct: 0 explicitly disables the 50% default (verified with a follow-up turn).
  const disabled = await geminiSession({
    turns: [
      { usage: { used: 840000, size: 1048576 }, reply: "pct disabled" },
      { usage: { used: 840000, size: 1048576 }, reply: "pct still disabled" },
    ],
  }, { gemini_auto_compact_pct: 0 });
  ownerMessage(disabled, "owner-1", "high usage with pct disabled");
  await waitForState(disabled, (next) => webhookContents(next).includes("pct disabled"), 15000);
  ownerMessage(disabled, "owner-2", "follow-up with pct disabled");
  await waitForState(disabled, (next) => webhookContents(next).includes("pct still disabled"), 15000);
  assert.deepEqual(promptTexts(disabled), ["high usage with pct disabled", "follow-up with pct disabled"]);
});

test("combined gemini_auto_compact_pct and gemini_auto_compact_tokens: stricter limit wins, and default 50% beats higher token limits unless pct is 0", async () => {
  // 1. Both set, tokens (300k) stricter than pct (60% of 1M = 629145).
  const tokensStricter = await geminiSession({
    turns: [
      { usage: { used: 300000, size: 1048576 }, reply: "hit 300k" },
    ],
  }, { gemini_auto_compact_pct: 60, gemini_auto_compact_tokens: 300000 });
  ownerMessage(tokensStricter, "owner-1", "check tokens limit");
  const doneTokens = await waitForState(tokensStricter, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);
  assert.deepEqual(webhookContents(doneTokens), [
    "hit 300k",
    "Auto-compaction started (context at 300k tokens, threshold 300k).",
    "Auto-compaction complete.",
  ]);

  // 2. Both set, pct (30% of 1M = 314572) stricter than tokens (500k).
  const pctStricter = await geminiSession({
    turns: [
      { usage: { used: 315000, size: 1048576 }, reply: "hit 30 pct" },
    ],
  }, { gemini_auto_compact_pct: 30, gemini_auto_compact_tokens: 500000 });
  ownerMessage(pctStricter, "owner-1", "check pct limit");
  const donePct = await waitForState(pctStricter, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);
  assert.deepEqual(webhookContents(donePct), [
    "hit 30 pct",
    "Auto-compaction started (context at 30% · 315k tokens, threshold 30%).",
    "Auto-compaction complete.",
  ]);

  // 3. Setting tokens > 50% (700k) with default pct still triggers at 50%.
  const defaultPctWins = await geminiSession({
    turns: [
      { usage: { used: 524288, size: 1048576 }, reply: "hit default 50" },
    ],
  }, { gemini_auto_compact_tokens: 700000 });
  ownerMessage(defaultPctWins, "owner-1", "check default 50 vs 700k");
  const doneDefault = await waitForState(defaultPctWins, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);
  assert.deepEqual(webhookContents(doneDefault), [
    "hit default 50",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Auto-compaction complete.",
  ]);

  // 4. Setting gemini_auto_compact_pct: 0 lets the 700k token threshold take over.
  const tokensOnly = await geminiSession({
    turns: [
      { usage: { used: 530000, size: 1048576 }, reply: "past 50 under 700k" },
      { usage: { used: 700000, size: 1048576 }, reply: "hit 700k" },
    ],
  }, { gemini_auto_compact_pct: 0, gemini_auto_compact_tokens: 700000 });
  ownerMessage(tokensOnly, "owner-1", "turn 530k");
  await waitForState(tokensOnly, (next) => webhookContents(next).includes("past 50 under 700k"), 15000);
  ownerMessage(tokensOnly, "owner-2", "turn 700k");
  const doneTokensOnly = await waitForState(tokensOnly, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);
  assert.deepEqual(promptTexts(tokensOnly), ["turn 530k", "turn 700k", "/compact"]);
  assert.deepEqual(webhookContents(doneTokensOnly), [
    "past 50 under 700k",
    "hit 700k",
    "Auto-compaction started (context at 700k tokens, threshold 700k).",
    "Auto-compaction complete.",
  ]);
});

test("/pause mid-turn holds auto-compaction until /unpause, then runs auto-compaction before queued messages", async () => {
  const workspace = geminiWorkspace();
  const gate = path.join(workspace.tmpDir, "turn-1-release");
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    turns: [
      { holdUntilFile: gate, usage: { used: 524288, size: 1048576 }, reply: "crossed 50 while paused" },
      { usage: QUARTER_USAGE, reply: "ran after compact" },
    ],
  });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  ownerMessage(workspace, "owner-1", "first turn");
  await waitForState(workspace, () => promptTexts(workspace).length === 1, 15000);

  // Pause while turn 1 is still running, then let turn 1 finish past 50%.
  ownerMessage(workspace, "cmd-pause", "/pause");
  await waitForState(workspace, (next) => webhookContents(next).includes("Bridge paused. New messages will be queued."), 15000);
  fs.writeFileSync(gate, "go");
  await waitForState(workspace, (next) => webhookContents(next).includes("crossed 50 while paused"), 15000);

  // While paused, send a user message; it queues and auto-compaction must remain held.
  ownerMessage(workspace, "owner-2", "queued while paused");
  await waitForState(workspace, (next) => botReactions(next).some(([id, emoji]) => id === "owner-2" && emoji === "⏳"), 15000);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual(promptTexts(workspace), ["first turn"]);
  assert.equal(webhookContents(readState(workspace.stateDir)).some((c) => c.startsWith("Auto-compaction started")), false);

  // Unpause: auto-compaction runs FIRST, then the queued user message runs after "Auto-compaction complete.".
  ownerMessage(workspace, "cmd-unpause", "/unpause");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("ran after compact"), 15000);

  assert.deepEqual(overlaps(workspace), []);
  assert.deepEqual(promptTexts(workspace), ["first turn", "/compact", "queued while paused"]);
  assert.deepEqual(webhookContents(done), [
    "Bridge paused. New messages will be queued.",
    "crossed 50 while paused",
    "Bridge unpaused.",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Auto-compaction complete.",
    "ran after compact",
  ]);
});

test("manual /compact during a running auto-compaction reports already running and does not start a second compaction", async () => {
  const workspace = geminiWorkspace();
  const compactGate = path.join(workspace.tmpDir, "compact-release");
  agyPlan(workspace, {
    sessionIds: [SESSION_ID],
    compacts: [{ holdUntilFile: compactGate }],
    turns: [
      { usage: { used: 524288, size: 1048576 }, reply: "trigger auto" },
      { usage: QUARTER_USAGE, reply: "follow-up done" },
    ],
  });
  await routerWithWebhooks(workspace, ["demo"]);
  const started = await startGemini(workspace);
  assert.equal(started.exitCode, 0, started.stderr || started.stdout);

  ownerMessage(workspace, "owner-1", "start high turn");
  await waitForState(workspace, (next) => webhookContents(next).some((c) => c.startsWith("Auto-compaction started")), 15000);
  await waitForState(workspace, () => promptTexts(workspace).includes("/compact"), 15000);

  // Send manual /compact while auto-compaction is still in-flight.
  ownerMessage(workspace, "cmd-compact", "/compact");
  await waitForState(workspace, (next) => webhookContents(next).includes("Compaction is already running."), 15000);

  fs.writeFileSync(compactGate, "go");
  await waitForState(workspace, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);

  // A follow-up turn confirms no second /compact was queued behind auto-compaction.
  ownerMessage(workspace, "owner-2", "after compact");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("follow-up done"), 15000);

  assert.deepEqual(overlaps(workspace), []);
  assert.deepEqual(promptTexts(workspace), ["start high turn", "/compact", "after compact"]);
  assert.deepEqual(webhookContents(done), [
    "trigger auto",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Compaction is already running.",
    "Auto-compaction complete.",
    "follow-up done",
  ]);
  assert.ok(botReactions(done).some(([id, emoji]) => id === "cmd-compact" && emoji === "🔄"));
});

test("/restart after removing gemini_auto_compact_pct: 0 from registry.json restores the 50% default", async () => {
  const workspace = await geminiSession({
    turns: [
      { usage: { used: 524288, size: 1048576 }, reply: "disabled at 50" },
      { usage: QUARTER_USAGE, reply: "confirmed disabled" },
      { usage: { used: 524288, size: 1048576 }, reply: "after restart at 50" },
    ],
  }, { gemini_auto_compact_pct: 0 });
  const beforePid = readRegistry(workspace).projects.demo.pid;

  // Before restart: 50% does not trigger auto-compaction.
  ownerMessage(workspace, "owner-1", "turn before restart");
  await waitForState(workspace, (next) => webhookContents(next).includes("disabled at 50"), 15000);
  ownerMessage(workspace, "owner-2", "verify disabled");
  await waitForState(workspace, (next) => webhookContents(next).includes("confirmed disabled"), 15000);
  assert.deepEqual(promptTexts(workspace), ["turn before restart", "verify disabled"]);

  // Remove gemini_auto_compact_pct from registry.json and /restart.
  const registryFile = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  delete registry.projects.demo.gemini_auto_compact_pct;
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`);

  ownerMessage(workspace, "cmd-restart", "/restart");
  const deadline = Date.now() + 30000;
  for (;;) {
    const afterPid = readRegistry(workspace).projects.demo.pid;
    if (typeof afterPid === "number" && afterPid !== beforePid && agyPids(workspace).length === 2) {
      const status = await runRouterCli(workspace, ["status"]);
      if (/sessions: 1\n  project demo scope=demo-channel connected=/.test(status.stdout)) break;
    }
    assert.ok(Date.now() < deadline, `demo never relaunched: ${JSON.stringify({ beforePid, agy: agyPids(workspace) })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // After restart: the 50% default is restored and triggers auto-compaction.
  ownerMessage(workspace, "owner-3", "turn after restart");
  const done = await waitForState(workspace, (next) => webhookContents(next).includes("Auto-compaction complete."), 15000);

  assert.deepEqual(promptTexts(workspace), ["turn before restart", "verify disabled", "turn after restart", "/compact"]);
  assert.deepEqual(webhookContents(done), [
    "disabled at 50",
    "confirmed disabled",
    "Restarting session — fresh session coming up.",
    "after restart at 50",
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Auto-compaction complete.",
  ]);
});
