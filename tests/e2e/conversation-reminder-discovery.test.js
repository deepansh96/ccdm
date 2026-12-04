import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { PYTHON } from "./support/platform.js";
import { createBridgeWorkspace, injectDiscordReaction, waitForState } from "./support/bridge.js";
import { readState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";
import {
  arrive, command, fetchCount, longHistory, message, scanFirstPass, seedHistory, setup, startWorker, stop,
  waitForFixture, waitForStatus,
} from "./support/reminder-discovery.js";

test.afterEach(async () => cleanup());

test("discovery arms an old completed-looking answer from its answer time, then delivers", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace);
  seedHistory(workspace, { channel: [
    message("1003", "2026-09-20T08:05:00Z", "hook-demo", "Done — the report is ready."),
    message("1002", "2026-09-20T08:01:00Z", "hook-demo", "Working on it."),
    message("1001", "2026-09-20T08:00:00Z", "owner", "Please build the report"),
  ] });
  const requested = await command(workspace, stateDir, "discover");
  assert.equal(requested.discovery_requested, true);
  // History cannot identify earlier reminders, so the baseline starts a fresh streak.
  await command(workspace, stateDir, "sync");
  const seeded = spawnSync(PYTHON, ["-c", "import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute(\"UPDATE conversations SET consecutive_reminders=5 WHERE project='demo'\"); db.commit(); print(db.total_changes)", path.join(stateDir, "conversations.sqlite3")], { encoding: "utf8" });
  assert.equal(seeded.stdout.trim(), "1", seeded.stderr);
  const worker = startWorker(workspace, stateDir, "2026-09-20T08:30:00Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    current.conversations.demo?.reconciliation_status === "ready");
  const demo = ready.conversations.demo;
  assert.equal(demo.state, "awaiting-owner");
  assert.equal(demo.response_message_id, "1003");
  assert.equal(demo.response_at, "2026-09-20T08:05:00Z");
  assert.equal(demo.due_at, "2026-09-20T09:05:00Z");
  assert.equal(demo.consecutive_reminders, 0);
  assert.equal(demo.discovery.basis, "historical-owner-then-bot-approximation");
  assert.equal(ready.delivery_enabled, true);
  assert.ok(readState(workspace.stateDir).fixtures.discord.historyFetches.every(row =>
    row.authorization === "Bot fixture-root-token" && row.limit === 100));

  worker.setClock("2026-09-20T09:04:59Z");
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(readState(workspace.stateDir).fixtures.discord.messages?.length ?? 0, 0);
  worker.setClock("2026-09-20T09:05:00Z");
  const sent = await waitForState(workspace, state => state.fixtures.discord.messages?.length === 1);
  assert.equal(sent.fixtures.discord.messages[0].content, "👀");
  assert.equal(sent.fixtures.discord.messages[0].authorization, "Bot fixture-root-token");
  await waitForStatus(workspace, stateDir, current => current.conversations.demo.due_at === "2026-09-20T11:05:00Z" &&
    current.conversations.demo.consecutive_reminders === 1);
  assert.equal(readState(workspace.stateDir).fixtures.codex.appServerInvocations.length, 0);
  await stop(workspace, stateDir, worker);
});

test("discovery pages channels fairly in bounded passes and resumes from the saved cursor", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace, { demo: "channel", other: "other-channel" });
  seedHistory(workspace, {
    channel: longHistory(1150),
    "other-channel": [message("2001", "2026-09-21T10:00:00Z", "owner", "Anything new?")],
  });
  await command(workspace, stateDir, "discover");
  const worker = startWorker(workspace, stateDir, "2026-09-24T12:00:00Z");
  await waitForFixture(workspace, state => fetchCount(state, "channel") === 10 &&
    fetchCount(state, "other-channel") === 2);
  await new Promise(resolve => setTimeout(resolve, 600));
  const fetches = readState(workspace.stateDir).fixtures.discord.historyFetches;
  const demoFetches = fetches.filter(row => row.channelId === "channel");
  assert.equal(demoFetches.length, 10);
  assert.ok(fetches.findIndex(row => row.channelId === "other-channel") <
    fetches.indexOf(demoFetches[1]), "a small channel is not starved behind a long one");
  const first = await waitForStatus(workspace, stateDir, current =>
    current.conversations.other?.reconciliation_status === "ready");
  assert.equal(first.conversations.other.state, "open-paused");
  assert.equal(first.conversations.other.discovery.basis, "no-answer-after-reply");
  assert.equal(first.conversations.demo.reconciliation_status, "discovering");
  assert.equal(first.conversations.demo.discovery.pages_scanned, 10);
  assert.equal(first.conversations.demo.discovery.resumable, true);
  assert.equal(first.conversations.demo.discovery.before_id, "100150");

  worker.setClock("2026-09-24T12:00:30Z");
  await waitForFixture(workspace, state => fetchCount(state, "channel") === 13);
  const resumed = readState(workspace.stateDir).fixtures.discord.historyFetches
    .filter(row => row.channelId === "channel").slice(10);
  const ready = await waitForStatus(workspace, stateDir, current =>
    current.conversations.demo?.reconciliation_status === "ready");
  assert.deepEqual(resumed.map(row => row.before ?? `after:${row.after}`),
    ["100150", "100050", "after:101149"]);
  assert.equal(ready.conversations.demo.state, "awaiting-owner");
  assert.equal(ready.conversations.demo.response_message_id, "101149");
  assert.equal(ready.conversations.demo.response_at, "2026-09-20T08:19:09Z");
  assert.equal(ready.conversations.demo.last_ack_message_id, "100000");
  assert.equal(ready.conversations.demo.discovery.passes, 2);
  await stop(workspace, stateDir, worker);
});

test("a throttled channel backs off for Discord's retry window while others continue", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace, { demo: "channel", other: "other-channel" });
  seedHistory(workspace, {
    channel: [message("1002", "2026-09-20T08:05:00Z", "hook-demo", "Done"),
      message("1001", "2026-09-20T08:00:00Z", "owner", "Ship it")],
    "other-channel": [message("2001", "2026-09-21T10:00:00Z", "owner", "Anything new?")],
  }, { restFailures: [{ method: "GET", path: "/api/v10/channels/channel/messages", status: 429,
    body: { retry_after: 60 } }] });
  await command(workspace, stateDir, "discover");
  const worker = startWorker(workspace, stateDir, "2026-09-24T12:00:00Z");
  await waitForFixture(workspace, state => state.fixtures.discord.restFailureUses?.length === 1 &&
    fetchCount(state, "other-channel") === 2);
  await new Promise(resolve => setTimeout(resolve, 400));
  const throttled = await waitForStatus(workspace, stateDir, current =>
    current.conversations.other?.reconciliation_status === "ready" &&
    current.conversations.demo?.discovery?.retry_at === "2026-09-24T12:01:00Z");
  assert.equal(throttled.conversations.demo.reconciliation_status, "discovering");
  assert.match(throttled.conversations.demo.discovery.reason, /rate-limited/);
  worker.setClock("2026-09-24T12:00:59Z");
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(readState(workspace.stateDir).fixtures.discord.historyFetches
    .filter(row => row.channelId === "channel").length, 0);
  worker.setClock("2026-09-24T12:01:00Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    current.conversations.demo?.reconciliation_status === "ready");
  assert.equal(ready.conversations.demo.state, "awaiting-owner");
  assert.equal(ready.conversations.demo.response_at, "2026-09-20T08:05:00Z");
  await stop(workspace, stateDir, worker);
});

test("a newer owner reaction observed during scanning wins over the historical answer", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace);
  const worker = await scanFirstPass(workspace, stateDir, "2026-09-20T09:00:00Z");
  injectDiscordReaction(workspace, { channelId: "channel", id: "live-reaction", messageId: "101149",
    emoji: "custom:42", user: { id: "owner" } });
  await waitForState(workspace, state => state.fixtures.discord.deliveredReactions?.some(row => row.id === "live-reaction"));
  await new Promise(resolve => setTimeout(resolve, 400));
  const buffered = await command(workspace, stateDir, "status");
  assert.equal(buffered.conversations.demo.reconciliation_status, "discovering");
  assert.equal(buffered.conversations.demo.last_ack_message_id, null);
  worker.setClock("2026-09-20T09:00:30Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    current.conversations.demo?.reconciliation_status === "ready");
  assert.equal(ready.conversations.demo.state, "open-paused");
  assert.equal(ready.conversations.demo.due_at, null);
  assert.equal(ready.conversations.demo.last_ack_message_id, "101149");
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(readState(workspace.stateDir).fixtures.discord.messages?.length ?? 0, 0);
  await stop(workspace, stateDir, worker);
});

test("messages arriving during scanning are reconciled forward without counting the owner twice", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace);
  const worker = await scanFirstPass(workspace, stateDir, "2026-09-20T09:00:00Z");
  arrive(workspace, "channel", message("102000", "2026-09-20T09:00:10Z", "owner", "One more thing"));
  await waitForState(workspace, state => state.fixtures.discord.deliveredMessages?.some(row => row.id === "102000"));
  arrive(workspace, "channel", message("102001", "2026-09-20T09:00:20Z", "hook-demo", "Handled."));
  await new Promise(resolve => setTimeout(resolve, 400));
  worker.setClock("2026-09-20T09:00:30Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    current.conversations.demo?.reconciliation_status === "ready");
  assert.equal(ready.conversations.demo.state, "awaiting-owner");
  assert.equal(ready.conversations.demo.last_ack_message_id, "102000");
  assert.equal(ready.conversations.demo.response_message_id, "102001");
  assert.equal(ready.conversations.demo.due_at, "2026-09-20T10:00:20Z");
  await stop(workspace, stateDir, worker);
});

test("an owner /close during scanning closes the conversation and still receives its checkmark", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace);
  const worker = await scanFirstPass(workspace, stateDir, "2026-09-20T09:00:00Z");
  arrive(workspace, "channel", message("102000", "2026-09-20T09:00:10Z", "owner", "/close"));
  await waitForState(workspace, state => state.fixtures.discord.deliveredMessages?.some(row => row.id === "102000"));
  await new Promise(resolve => setTimeout(resolve, 400));
  worker.setClock("2026-09-20T09:00:30Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    current.conversations.demo?.reconciliation_status === "ready");
  assert.equal(ready.conversations.demo.state, "closed");
  const acknowledged = await waitForState(workspace, state => state.fixtures.discord.reactions?.some(row =>
    row.messageId === "102000" && decodeURIComponent(row.emoji) === "✅"));
  assert.equal(acknowledged.fixtures.discord.reactions.find(row => row.messageId === "102000").authorization,
    "Bot fixture-root-token");
  assert.equal(acknowledged.fixtures.discord.messages?.length ?? 0, 0);
  assert.equal(acknowledged.fixtures.codex.appServerInvocations.length, 0);
  await stop(workspace, stateDir, worker);
});

test("discovery treats Agent Message records as other and keeps reminder decisions unchanged", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace, {
    unanswered: "ch-unanswered",
    answered: "ch-answered",
    closed: "ch-closed",
    later: "ch-later",
  });
  const rootRecord = (id, timestamp, content) => ({
    id, timestamp, content, type: 0, attachments: [],
    author: { id: "fixture-bot-user-id", bot: true },
  });
  const requestRecord = "-# ⇄ Agent Request to **beta-claude** · req-0123456789ab\ncheck deploy";
  const replyRecord = "-# ⇄ Agent Reply from **beta-claude** · req-0123456789ab\ndeploy healthy";
  seedHistory(workspace, {
    "ch-unanswered": [
      rootRecord("1003", "2026-09-20T08:06:00Z", replyRecord),
      message("1002", "2026-09-20T08:05:00Z", "hook-unanswered", requestRecord),
      message("1001", "2026-09-20T08:00:00Z", "owner", "Please inspect the deploy"),
    ],
    "ch-answered": [
      rootRecord("2004", "2026-09-20T08:11:00Z", replyRecord),
      message("2003", "2026-09-20T08:10:00Z", "hook-answered", requestRecord),
      message("2002", "2026-09-20T08:05:00Z", "hook-answered", "Deploy looks good."),
      message("2001", "2026-09-20T08:00:00Z", "owner", "How is the deploy?"),
    ],
    "ch-closed": [
      rootRecord("3005", "2026-09-20T08:11:00Z", replyRecord),
      message("3004", "2026-09-20T08:10:00Z", "hook-closed", requestRecord),
      message("3003", "2026-09-20T08:06:00Z", "owner", "/close"),
      message("3002", "2026-09-20T08:05:00Z", "hook-closed", "All set."),
      message("3001", "2026-09-20T08:00:00Z", "owner", "Wrap it up"),
    ],
    "ch-later": [
      message("4002", "2026-09-20T08:05:00Z", "hook-later", "Headers start with -# ⇄ Agent for records."),
      message("4001", "2026-09-20T08:00:00Z", "owner", "What prefix do records use?"),
    ],
  });

  await command(workspace, stateDir, "discover");
  const worker = startWorker(workspace, stateDir, "2026-09-20T08:30:00Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    ["unanswered", "answered", "closed", "later"].every(name =>
      current.conversations[name]?.reconciliation_status === "ready"));

  assert.equal(ready.conversations.unanswered.state, "open-paused");
  assert.equal(ready.conversations.unanswered.discovery.basis, "no-answer-after-reply");
  assert.equal(ready.conversations.unanswered.response_message_id, null);

  assert.equal(ready.conversations.answered.state, "awaiting-owner");
  assert.equal(ready.conversations.answered.response_message_id, "2002");
  assert.equal(ready.conversations.answered.response_at, "2026-09-20T08:05:00Z");
  assert.equal(ready.conversations.answered.due_at, "2026-09-20T09:05:00Z");

  assert.equal(ready.conversations.closed.state, "closed");
  assert.equal(ready.conversations.closed.discovery.basis, "closed-in-history");

  assert.equal(ready.conversations.later.state, "awaiting-owner");
  assert.equal(ready.conversations.later.response_message_id, "4002");
  assert.equal(ready.conversations.later.response_at, "2026-09-20T08:05:00Z");
  await stop(workspace, stateDir, worker);
});

test("discovery classifies all four Peer Machine Agent Message record forms as other (including labels ending in @ mac)", async () => {
  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace, {
    unanswered: "ch-unanswered",
    answered: "ch-answered",
    closed: "ch-closed",
  });
  const rootRecord = (id, timestamp, content) => ({
    id, timestamp, content, type: 0, attachments: [],
    author: { id: "fixture-bot-user-id", bot: true },
  });
  // All four peer record forms from the PRD:
  // 1) Request to **beta-win @ win** (Project Identity / webhook)
  // 2) Reply from **beta-win-codex @ win** (root bot)
  // 3) Request from **alpha-claude @ mac** (root bot, label ending in " @ mac")
  // 4) Reply to **alpha-claude @ mac** (Project Identity / webhook, label ending in " @ mac")
  const peerRequestTo = "-# ⇄ Agent Request to **beta-win @ win** · req-111122223333 · [counterpart](https://discord.com/channels/guild-id/peer-channel/500)\ncheck peer deploy";
  const peerReplyFrom = "-# ⇄ Agent Reply from **beta-win-codex @ win** · req-111122223333 · [counterpart](https://discord.com/channels/guild-id/beta-win-ch/501)\npeer deploy healthy";
  const peerRequestFrom = "-# ⇄ Agent Request from **alpha-claude @ mac** · req-444455556666 · [counterpart](https://discord.com/channels/guild-id/alpha-ch/600)\nplease verify migration";
  const peerReplyTo = "-# ⇄ Agent Reply to **alpha-claude › fix-login @ mac** · req-444455556666 · [counterpart](https://discord.com/channels/guild-id/peer-channel/601)\nmigration verified";

  seedHistory(workspace, {
    "ch-unanswered": [
      message("1105", "2026-09-20T08:08:00Z", "hook-unanswered", peerReplyTo),
      rootRecord("1104", "2026-09-20T08:07:00Z", peerRequestFrom),
      rootRecord("1103", "2026-09-20T08:06:00Z", peerReplyFrom),
      message("1102", "2026-09-20T08:05:00Z", "hook-unanswered", peerRequestTo),
      message("1101", "2026-09-20T08:00:00Z", "owner", "Please inspect the peer deploy"),
    ],
    "ch-answered": [
      message("2106", "2026-09-20T08:13:00Z", "hook-answered", peerReplyTo),
      rootRecord("2105", "2026-09-20T08:12:00Z", peerRequestFrom),
      rootRecord("2104", "2026-09-20T08:11:00Z", peerReplyFrom),
      message("2103", "2026-09-20T08:10:00Z", "hook-answered", peerRequestTo),
      message("2102", "2026-09-20T08:05:00Z", "hook-answered", "Peer deploy looks good."),
      message("2101", "2026-09-20T08:00:00Z", "owner", "How is the peer deploy?"),
    ],
    "ch-closed": [
      message("3107", "2026-09-20T08:13:00Z", "hook-closed", peerReplyTo),
      rootRecord("3106", "2026-09-20T08:12:00Z", peerRequestFrom),
      rootRecord("3105", "2026-09-20T08:11:00Z", peerReplyFrom),
      message("3104", "2026-09-20T08:10:00Z", "hook-closed", peerRequestTo),
      message("3103", "2026-09-20T08:06:00Z", "owner", "/close"),
      message("3102", "2026-09-20T08:05:00Z", "hook-closed", "All set."),
      message("3101", "2026-09-20T08:00:00Z", "owner", "Wrap it up"),
    ],
  });

  await command(workspace, stateDir, "discover");
  const worker = startWorker(workspace, stateDir, "2026-09-20T08:30:00Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    ["unanswered", "answered", "closed"].every(name =>
      current.conversations[name]?.reconciliation_status === "ready"));

  assert.equal(ready.conversations.unanswered.state, "open-paused");
  assert.equal(ready.conversations.unanswered.discovery.basis, "no-answer-after-reply");
  assert.equal(ready.conversations.unanswered.response_message_id, null);

  assert.equal(ready.conversations.answered.state, "awaiting-owner");
  assert.equal(ready.conversations.answered.response_message_id, "2102");
  assert.equal(ready.conversations.answered.response_at, "2026-09-20T08:05:00Z");
  assert.equal(ready.conversations.answered.due_at, "2026-09-20T09:05:00Z");

  assert.equal(ready.conversations.closed.state, "closed");
  assert.equal(ready.conversations.closed.discovery.basis, "closed-in-history");
  await stop(workspace, stateDir, worker);
});

test("discovery classifies Gemini auto-compaction and compaction notices as command-output, never as agent replies", async () => {
  const { classify } = createRequire(import.meta.url)("../../scripts/conversation-reminder-discovery.js");
  const notices = [
    "Auto-compaction started (context at 50% · 524.3k tokens, threshold 50%).",
    "Auto-compaction started (context at 358.4k tokens, threshold 358.4k).",
    "Auto-compaction complete.",
    "**Error:** Auto-compaction failed.",
    "Compaction started.",
    "Compaction complete.",
    "**Error:** Compaction failed.",
    "Compaction is already running.",
    "Compaction skipped: the conversation is being cleared.",
  ];
  const found = { owner_id: "owner", webhook_id: "hook-demo", bot_app_id: "app-id" };
  for (const [index, content] of notices.entries()) {
    const classified = classify(
      { id: `n-${index}`, timestamp: "2026-09-20T08:05:00Z", content, type: 0, webhook_id: "hook-demo", author: { id: "hook-demo", bot: true } },
      found,
      "fixture-bot-user-id",
      () => false,
    );
    assert.equal(classified.kind, "command-output", `expected command-output for: ${content}`);
  }
  const realReply = classify(
    { id: "r-1", timestamp: "2026-09-20T08:05:00Z", content: "Auto-compaction completed in my report.", type: 0, webhook_id: "hook-demo", author: { id: "hook-demo", bot: true } },
    found,
    "fixture-bot-user-id",
    () => false,
  );
  assert.equal(realReply.kind, "bot");

  const workspace = createBridgeWorkspace();
  const stateDir = await setup(workspace, {
    unanswered: "ch-unanswered",
    answered: "ch-answered",
  });
  const unansweredNotices = notices.map((content, index) =>
    message(String(1010 + index), `2026-09-20T08:0${Math.min(index + 1, 9)}:00Z`, "hook-unanswered", content)).reverse();
  const answeredNotices = notices.map((content, index) =>
    message(String(2010 + index), `2026-09-20T08:1${Math.min(index, 9)}:00Z`, "hook-answered", content)).reverse();
  seedHistory(workspace, {
    "ch-unanswered": [
      ...unansweredNotices,
      message("1001", "2026-09-20T08:00:00Z", "owner", "Please run the analysis"),
    ],
    "ch-answered": [
      ...answeredNotices,
      message("2002", "2026-09-20T08:05:00Z", "hook-answered", "Analysis complete."),
      message("2001", "2026-09-20T08:00:00Z", "owner", "Run the analysis"),
    ],
  });

  await command(workspace, stateDir, "discover");
  const worker = startWorker(workspace, stateDir, "2026-09-20T08:30:00Z");
  const ready = await waitForStatus(workspace, stateDir, current =>
    ["unanswered", "answered"].every(name =>
      current.conversations[name]?.reconciliation_status === "ready"));

  assert.equal(ready.conversations.unanswered.state, "open-paused");
  assert.equal(ready.conversations.unanswered.discovery.basis, "no-answer-after-reply");
  assert.equal(ready.conversations.unanswered.response_message_id, null);

  assert.equal(ready.conversations.answered.state, "awaiting-owner");
  assert.equal(ready.conversations.answered.response_message_id, "2002");
  assert.equal(ready.conversations.answered.response_at, "2026-09-20T08:05:00Z");
  assert.equal(ready.conversations.answered.due_at, "2026-09-20T09:05:00Z");
  await stop(workspace, stateDir, worker);
});
