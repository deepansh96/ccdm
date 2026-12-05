// `scripts/ccdm agent-messages log`: reads the Router's private Agent Messages
// ledger directly (even while the Router is stopped) and prints exchange history.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

import { injectDiscordReaction } from "./support/bridge.js";
import {
  OWNER_ID,
  agentMinuteMs,
  createPeerWorkspace,
  createRouterWorkspace,
  routerRegistry,
  routerSocketPath,
  routerWithWebhooks,
  runRouterCli,
  seedThreads,
  startRouter,
  waitFor,
  writeProjectKey,
  writeThreadKey,
} from "./support/router.js";
import { runScript } from "./support/runner.js";
import { readState, updateState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

test.afterEach(cleanup);

const unix = text => text.replaceAll("\r\n", "\n");
const ledgerFile = workspace => path.join(workspace.routerStateDir, "agent-messages.jsonl");

async function connectClient(workspace, helloFrame) {
  const socket = net.connect(routerSocketPath(workspace));
  registerTeardownCallback(() => socket.destroy());
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const frames = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  const send = frame => socket.write(`${JSON.stringify(frame)}\n`);
  send({ type: "hello", v: 1, capabilities: ["agent_messages"], ...helloFrame });
  const hello = await waitFor(
    () => frames.find(frame => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `hello: ${JSON.stringify(frames)}`,
  );
  assert.equal(hello.type, "hello_ok", JSON.stringify(hello));
  let reqCount = 0;
  return {
    get events() { return frames.filter(frame => frame.type === "event"); },
    async request(op, args = {}, timeoutMs = 5000) {
      const id = `req-${++reqCount}`;
      send({ type: "request", id, op, args });
      return waitFor(
        () => frames.find(frame => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(frames)}`,
        timeoutMs,
      );
    },
    close() {
      socket.destroy();
    },
  };
}

async function connectProject(workspace, project, key = `${project}-key`) {
  return connectClient(workspace, { role: "project", project, key });
}

async function connectCapableThread(workspace, { project, threadId, provider = "claude", key = `${threadId}-key` }) {
  writeThreadKey(workspace, threadId, key);
  return connectClient(workspace, { role: "thread", project, thread_id: threadId, provider, key });
}

async function waitForEvent(client, predicate, label) {
  return waitFor(() => client.events.find(predicate), () => `${label}: ${JSON.stringify(client.events)}`);
}

async function runLog(workspace, args = [], options = {}) {
  const result = await runScript(workspace, "scripts/ccdm", {
    args: ["agent-messages", "log", ...args],
    env: { CCDM_ROUTER_STATE_DIR: workspace.routerStateDir, ...(options.env ?? {}) },
    timeoutMs: 20000,
    ...options,
  });
  return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
}

function assertOk(result) {
  assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
}

function assertFailed(result, pattern) {
  assert.equal(result.exitCode, 1, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stderr, /^ccdm: /m);
  assert.match(result.stderr, pattern);
}

test("missing ledger prints empty history and exits 0 without creating the file; unreadable ledger exits 1 with ccdm: error", async () => {
  const workspace = createRouterWorkspace(routerRegistry());
  assert.equal(fs.existsSync(ledgerFile(workspace)), false);

  const help = await runScript(workspace, "scripts/ccdm", { args: ["agent-messages", "--help"], timeoutMs: 20000 });
  assertOk(help);
  assert.match(unix(help.stdout), /^\s+log\s/m);

  const emptyText = await runLog(workspace);
  assertOk(emptyText);
  assert.equal(emptyText.stdout, "");
  assert.equal(emptyText.stderr, "");
  assert.equal(fs.existsSync(ledgerFile(workspace)), false);

  const emptyJson = await runLog(workspace, ["--json"]);
  assertOk(emptyJson);
  assert.deepEqual(JSON.parse(emptyJson.stdout), []);
  assert.equal(fs.existsSync(ledgerFile(workspace)), false);

  // Invalid --limit fails with ccdm: ... and exit 1.
  assertFailed(await runLog(workspace, ["--limit", "0"]), /limit/i);

  // Corrupt ledger content fails with ccdm: ... and exit 1.
  fs.mkdirSync(workspace.routerStateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(ledgerFile(workspace), "not-valid-json\n", { mode: 0o600 });
  assertFailed(await runLog(workspace), /ledger|corrupt/i);

  // Unsupported ledger version also fails.
  fs.writeFileSync(ledgerFile(workspace), `${JSON.stringify({ v: 99, at: "2026-11-25T00:00:00.000Z", type: "expired", request_id: "req-000000000001" })}\n`, { mode: 0o600 });
  assertFailed(await runLog(workspace), /ledger|version/i);

  // A directory at the ledger path cannot be read as a file -> ccdm: ... and exit 1.
  fs.rmSync(ledgerFile(workspace), { force: true });
  fs.mkdirSync(ledgerFile(workspace), { mode: 0o700 });
  assertFailed(await runLog(workspace), /ledger|read/i);
});

test("after exchanges with Router stopped, log shows requests and replies with both conversations and times newest last, text only with --text, and never modifies the ledger", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", agent_message_targets: ["beta"] },
    beta: { channel_id: "beta-channel", type: "codex", transport: "router", agent_message_targets: ["demo"] },
  }));
  seedThreads(workspace, {
    "thread-triage": { type: 11, parentId: "demo-channel", name: "triage" },
  });
  const router = await routerWithWebhooks(workspace, ["demo", "beta"]);
  const demo = await connectProject(workspace, "demo");
  const beta = await connectProject(workspace, "beta");
  const triage = await connectCapableThread(workspace, { project: "demo", threadId: "thread-triage", provider: "claude" });

  // Exchange 1: channel demo -> channel beta, replied.
  const firstReq = await demo.request("agent_request", {
    target: "beta",
    text: "SECRET_FIRST_REQUEST_TEXT",
    idempotency_key: "secret-idem-1",
  });
  assert.equal(firstReq.ok, true, JSON.stringify(firstReq));
  const firstId = firstReq.result.request_id;
  const firstDel = await waitForEvent(beta, e => e.event === "agent_message" && e.request_id === firstId && e.kind === "request", "first request delivery");
  await beta.request("agent_message_ack", { delivery_id: firstDel.delivery_id });

  const firstRep = await beta.request("agent_reply", {
    request_id: firstId,
    text: "SECRET_FIRST_REPLY_TEXT",
    idempotency_key: "secret-reply-idem-1",
  });
  assert.equal(firstRep.ok, true, JSON.stringify(firstRep));
  const firstRepDel = await waitForEvent(demo, e => e.event === "agent_message" && e.request_id === firstId && e.kind === "reply", "first reply delivery");
  await demo.request("agent_message_ack", { delivery_id: firstRepDel.delivery_id });

  // Exchange 2: thread demo/thread-triage -> channel beta, replied.
  const secondReq = await triage.request("agent_request", {
    target: "beta",
    text: "SECRET_SECOND_REQUEST_TEXT",
    idempotency_key: "secret-idem-2",
  });
  assert.equal(secondReq.ok, true, JSON.stringify(secondReq));
  const secondId = secondReq.result.request_id;
  const secondDel = await waitForEvent(beta, e => e.event === "agent_message" && e.request_id === secondId && e.kind === "request", "second request delivery");
  await beta.request("agent_message_ack", { delivery_id: secondDel.delivery_id });

  const secondRep = await beta.request("agent_reply", {
    request_id: secondId,
    text: "SECRET_SECOND_REPLY_TEXT",
    idempotency_key: "secret-reply-idem-2",
  });
  assert.equal(secondRep.ok, true, JSON.stringify(secondRep));
  const secondRepDel = await waitForEvent(triage, e => e.event === "agent_message" && e.request_id === secondId && e.kind === "reply", "second reply delivery");
  await triage.request("agent_message_ack", { delivery_id: secondRepDel.delivery_id });

  // Stop Router before inspecting the log.
  demo.close();
  beta.close();
  triage.close();
  await router.stop();

  const beforeStat = fs.statSync(ledgerFile(workspace));

  // Default text output: newest last, both conversations and times, NO message text.
  const plain = await runLog(workspace);
  assertOk(plain);
  const lines = plain.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2, plain.stdout);
  assert.match(lines[0], new RegExp(`${firstId}.*demo -> beta.*replied`));
  assert.match(lines[1], new RegExp(`${secondId}.*demo/thread-triage \\(triage\\) -> beta.*replied`));
  // Both timestamps (opened and reply) appear on each line.
  assert.ok((lines[0].match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/g) ?? []).length >= 2, lines[0]);
  assert.ok((lines[1].match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/g) ?? []).length >= 2, lines[1]);
  // No message text or idempotency keys leak without --text.
  for (const secret of ["SECRET_FIRST_REQUEST_TEXT", "SECRET_FIRST_REPLY_TEXT", "SECRET_SECOND_REQUEST_TEXT", "SECRET_SECOND_REPLY_TEXT", "secret-idem-1", "demo-key"]) {
    assert.doesNotMatch(plain.stdout, new RegExp(secret));
  }

  // With --text: message text appears for both request and reply.
  const withText = await runLog(workspace, ["--text"]);
  assertOk(withText);
  assert.match(withText.stdout, /SECRET_FIRST_REQUEST_TEXT/);
  assert.match(withText.stdout, /SECRET_FIRST_REPLY_TEXT/);
  assert.match(withText.stdout, /SECRET_SECOND_REQUEST_TEXT/);
  assert.match(withText.stdout, /SECRET_SECOND_REPLY_TEXT/);
  assert.ok(withText.stdout.indexOf(firstId) < withText.stdout.indexOf(secondId));

  // --json without --text: structured entries, no text fields.
  const jsonNoText = await runLog(workspace, ["--json"]);
  assertOk(jsonNoText);
  const parsed = JSON.parse(jsonNoText.stdout);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].kind, "exchange");
  assert.equal(parsed[0].request_id, firstId);
  assert.deepEqual(parsed[0].from, { project: "demo", provider: "claude", conversation_id: "demo-channel" });
  assert.deepEqual(parsed[0].to, { project: "beta", provider: "codex", conversation_id: "beta-channel" });
  assert.equal(parsed[0].outcome, "replied");
  assert.equal(typeof parsed[0].opened_at, "string");
  assert.equal(typeof parsed[0].ended_at, "string");
  assert.equal(typeof parsed[0].reply.at, "string");
  assert.equal(parsed[0].reply.delivered_to_live_session, true);
  assert.equal("text" in parsed[0], false);
  assert.equal("text" in parsed[0].reply, false);

  assert.equal(parsed[1].request_id, secondId);
  assert.deepEqual(parsed[1].from, {
    project: "demo",
    provider: "claude",
    conversation_id: "thread-triage",
    thread_id: "thread-triage",
    thread_name: "triage",
  });
  assert.equal(parsed[1].outcome, "replied");
  assert.equal("text" in parsed[1], false);
  assert.equal("text" in parsed[1].reply, false);

  // --json with --text: includes request and reply text.
  const jsonWithText = await runLog(workspace, ["--json", "--text"]);
  assertOk(jsonWithText);
  const parsedWithText = JSON.parse(jsonWithText.stdout);
  assert.equal(parsedWithText[0].text, "SECRET_FIRST_REQUEST_TEXT");
  assert.equal(parsedWithText[0].reply.text, "SECRET_FIRST_REPLY_TEXT");
  assert.equal(parsedWithText[1].text, "SECRET_SECOND_REQUEST_TEXT");
  assert.equal(parsedWithText[1].reply.text, "SECRET_SECOND_REPLY_TEXT");

  // Ledger file was never modified by log calls.
  const afterStat = fs.statSync(ledgerFile(workspace));
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test("refused, expired, and failed requests appear in log with their code or outcome", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", agent_message_targets: ["beta", "offline"] },
    beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    offline: { channel_id: "offline-channel", type: "gemini", transport: "router" },
    gamma: { channel_id: "gamma-channel", type: "claude", transport: "router" },
  }));
  seedThreads(workspace, {
    "thread-archived": { type: 11, parentId: "beta-channel", name: "old-task", archived: true },
  });
  const router = await routerWithWebhooks(workspace, ["demo", "beta", "offline", "gamma"], {
    env: { CCDM_ROUTER_AGENT_MESSAGE_MINUTE_MS: agentMinuteMs(150) },
  });
  const demo = await connectProject(workspace, "demo");
  const beta = await connectProject(workspace, "beta");

  // 1. Refused: not_granted
  const notGranted = await demo.request("agent_request", {
    target: "gamma",
    text: "unauthorized question",
    idempotency_key: "ref-not-granted",
  });
  assert.equal(notGranted.ok, false);
  assert.equal(notGranted.error.code, "not_granted");

  // 2. Refused: target_offline
  const offlineRes = await demo.request("agent_request", {
    target: "offline",
    text: "anyone home?",
    idempotency_key: "ref-offline",
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.error.code, "target_offline");

  // 3. Refused: target_closed (archived thread)
  const closedRes = await demo.request("agent_request", {
    target: "beta/thread-archived",
    text: "archived thread ping",
    idempotency_key: "ref-closed",
  });
  assert.equal(closedRes.ok, false);
  assert.equal(closedRes.error.code, "target_closed");

  // 4. Expired request (1 shortened minute = 150ms)
  const expReq = await demo.request("agent_request", {
    target: "beta",
    text: "EXPIRED_REQ_TEXT",
    timeout_minutes: 1,
    idempotency_key: "exp-1",
  });
  assert.equal(expReq.ok, true, JSON.stringify(expReq));
  const expId = expReq.result.request_id;
  await waitForEvent(demo, e => e.event === "agent_message" && e.kind === "notice" && e.request_id === expId && e.outcome === "expired", "expired notice");

  // 5. Failed request (receiver record post fails with 500)
  updateState(workspace.stateDir, state => {
    state.fixtures.discord.restFailures = [
      { method: "POST", path: "/api/v10/channels/beta-channel/messages", status: 500 },
    ];
  });
  const failReq = await demo.request("agent_request", {
    target: "beta",
    text: "FAILED_REQ_TEXT",
    idempotency_key: "fail-1",
  });
  assert.equal(failReq.ok, true, JSON.stringify(failReq));
  const failId = failReq.result.request_id;
  await waitForEvent(demo, e => e.event === "agent_message" && e.kind === "notice" && e.request_id === failId && e.outcome === "failed", "failed notice");

  demo.close();
  beta.close();
  await router.stop();

  const textResult = await runLog(workspace);
  assertOk(textResult);
  const lines = textResult.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 5, textResult.stdout);
  assert.match(lines[0], /demo -> gamma.*refused.*code=not_granted/);
  assert.match(lines[1], /req-[0-9a-f]{12}.*demo -> offline.*refused.*code=target_offline/);
  assert.match(lines[2], /req-[0-9a-f]{12}.*demo -> beta\/thread-archived \(old-task\).*refused.*code=target_closed/);
  assert.match(lines[3], new RegExp(`${expId}.*demo -> beta.*expired`));
  assert.match(lines[4], new RegExp(`${failId}.*demo -> beta.*failed`));
  assert.doesNotMatch(textResult.stdout, /EXPIRED_REQ_TEXT|FAILED_REQ_TEXT/);

  const jsonResult = await runLog(workspace, ["--json"]);
  assertOk(jsonResult);
  const entries = JSON.parse(jsonResult.stdout);
  assert.equal(entries.length, 5);
  assert.equal(entries[0].kind, "refusal");
  assert.equal(entries[0].outcome, "refused");
  assert.equal(entries[0].code, "not_granted");
  assert.equal(entries[0].target, "gamma");
  assert.equal(entries[0].to, null);

  assert.equal(entries[1].kind, "refusal");
  assert.equal(entries[1].code, "target_offline");
  assert.match(entries[1].request_id, /^req-[0-9a-f]{12}$/);
  assert.equal(entries[1].to.project, "offline");

  assert.equal(entries[2].kind, "refusal");
  assert.equal(entries[2].code, "target_closed");
  assert.equal(entries[2].to.thread_id, "thread-archived");

  assert.equal(entries[3].kind, "exchange");
  assert.equal(entries[3].request_id, expId);
  assert.equal(entries[3].outcome, "expired");
  assert.equal(typeof entries[3].ended_at, "string");
  assert.equal("text" in entries[3], false);

  assert.equal(entries[4].kind, "exchange");
  assert.equal(entries[4].request_id, failId);
  assert.equal(entries[4].outcome, "failed");
  assert.equal(typeof entries[4].ended_at, "string");
  assert.equal(typeof entries[4].reason, "string");
  assert.equal("text" in entries[4], false);
});

test("--project, --request, and --limit (default 50) filter and cap entries consistently in text and --json", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    alpha: { channel_id: "alpha-channel", type: "claude", transport: "router", agent_message_targets: ["beta"] },
    beta: { channel_id: "beta-channel", type: "codex", transport: "router", agent_message_targets: ["gamma"] },
    gamma: { channel_id: "gamma-channel", type: "gemini", transport: "router", agent_message_targets: ["alpha"] },
  }));
  const router = await routerWithWebhooks(workspace, ["alpha", "beta", "gamma"]);
  const alpha = await connectProject(workspace, "alpha");
  const beta = await connectProject(workspace, "beta");
  const gamma = await connectProject(workspace, "gamma");

  // 52 early refusals (alpha -> gamma, not granted) so total entries > 50.
  for (let i = 1; i <= 52; i += 1) {
    const denied = await alpha.request("agent_request", {
      target: "gamma",
      text: `denied-${i}`,
      idempotency_key: `bulk-deny-${i}`,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "not_granted");
  }

  // Exchange A: alpha -> beta (replied, plus a duplicate reply refusal).
  const reqA = await alpha.request("agent_request", {
    target: "beta",
    text: "EXCHANGE_A_REQ",
    idempotency_key: "ex-a",
  });
  assert.equal(reqA.ok, true);
  const idA = reqA.result.request_id;
  await waitForEvent(beta, e => e.event === "agent_message" && e.request_id === idA && e.kind === "request", "req A");
  const repA = await beta.request("agent_reply", {
    request_id: idA,
    text: "EXCHANGE_A_REP",
    idempotency_key: "ex-a-rep",
  });
  assert.equal(repA.ok, true);
  await waitForEvent(alpha, e => e.event === "agent_message" && e.request_id === idA && e.kind === "reply", "rep A");
  const dupRepA = await beta.request("agent_reply", {
    request_id: idA,
    text: "duplicate",
    idempotency_key: "ex-a-rep-2",
  });
  assert.equal(dupRepA.ok, false);
  assert.equal(dupRepA.error.code, "already_replied");

  // Exchange B: beta -> gamma (replied).
  const reqB = await beta.request("agent_request", {
    target: "gamma",
    text: "EXCHANGE_B_REQ",
    idempotency_key: "ex-b",
  });
  assert.equal(reqB.ok, true);
  const idB = reqB.result.request_id;
  await waitForEvent(gamma, e => e.event === "agent_message" && e.request_id === idB && e.kind === "request", "req B");
  const repB = await gamma.request("agent_reply", {
    request_id: idB,
    text: "EXCHANGE_B_REP",
    idempotency_key: "ex-b-rep",
  });
  assert.equal(repB.ok, true);
  await waitForEvent(beta, e => e.event === "agent_message" && e.request_id === idB && e.kind === "reply", "rep B");

  // Exchange C: gamma -> alpha (left open).
  const reqC = await gamma.request("agent_request", {
    target: "alpha",
    text: "EXCHANGE_C_REQ",
    idempotency_key: "ex-c",
  });
  assert.equal(reqC.ok, true);
  const idC = reqC.result.request_id;
  await waitForEvent(alpha, e => e.event === "agent_message" && e.request_id === idC && e.kind === "request", "req C");

  alpha.close();
  beta.close();
  gamma.close();
  await router.stop();

  // Default limit is 50 (out of 56 total: 52 refusals + idA + dupRepA + idB + idC), newest last.
  const defaultJson = await runLog(workspace, ["--json"]);
  assertOk(defaultJson);
  const defaultEntries = JSON.parse(defaultJson.stdout);
  assert.equal(defaultEntries.length, 50);
  assert.equal(defaultEntries.at(-1).request_id, idC);
  assert.equal(defaultEntries.at(-2).request_id, idB);
  assert.equal(defaultEntries.at(-3).code, "already_replied");
  assert.equal(defaultEntries.at(-4).request_id, idA);

  const defaultText = await runLog(workspace);
  assertOk(defaultText);
  assert.equal(defaultText.stdout.trimEnd().split("\n").length, 50);

  // --limit 2 returns the 2 newest entries, newest last.
  const limit2 = await runLog(workspace, ["--limit", "2", "--json"]);
  assertOk(limit2);
  const limit2Entries = JSON.parse(limit2.stdout);
  assert.deepEqual(limit2Entries.map(e => e.request_id), [idB, idC]);

  // --project beta keeps only entries where beta is sender or target (idA, dupRepA, idB).
  const byBetaJson = await runLog(workspace, ["--project", "beta", "--json"]);
  assertOk(byBetaJson);
  const betaEntries = JSON.parse(byBetaJson.stdout);
  assert.equal(betaEntries.length, 3);
  assert.deepEqual(betaEntries.map(e => e.request_id), [idA, idA, idB]);
  assert.equal(betaEntries[0].kind, "exchange");
  assert.equal(betaEntries[1].kind, "refusal");
  assert.equal(betaEntries[1].code, "already_replied");
  assert.equal(betaEntries[2].kind, "exchange");

  const byBetaLimit = await runLog(workspace, ["--project", "beta", "--limit", "1", "--json"]);
  assertOk(byBetaLimit);
  assert.deepEqual(JSON.parse(byBetaLimit.stdout).map(e => e.request_id), [idB]);

  // --project gamma includes gamma as target of not_granted refusals AND as target of idB AND sender of idC.
  const byGammaJson = await runLog(workspace, ["--project", "gamma", "--limit", "3", "--json"]);
  assertOk(byGammaJson);
  const gammaTail = JSON.parse(byGammaJson.stdout);
  assert.equal(gammaTail.length, 3);
  assert.equal(gammaTail[0].code, "not_granted");
  assert.equal(gammaTail[0].target, "gamma");
  assert.equal(gammaTail[1].request_id, idB);
  assert.equal(gammaTail[2].request_id, idC);

  // --request shows one exchange (even when an already_replied refusal also named that request_id).
  const oneExchangeJson = await runLog(workspace, ["--request", idA, "--text", "--json"]);
  assertOk(oneExchangeJson);
  const oneEntries = JSON.parse(oneExchangeJson.stdout);
  assert.equal(oneEntries.length, 1);
  assert.equal(oneEntries[0].kind, "exchange");
  assert.equal(oneEntries[0].request_id, idA);
  assert.equal(oneEntries[0].text, "EXCHANGE_A_REQ");
  assert.equal(oneEntries[0].reply.text, "EXCHANGE_A_REP");

  const oneExchangeText = await runLog(workspace, ["--request", idA]);
  assertOk(oneExchangeText);
  const oneLines = oneExchangeText.stdout.trimEnd().split("\n");
  assert.equal(oneLines.length, 1);
  assert.match(oneLines[0], new RegExp(`${idA}.*alpha -> beta.*replied`));

  // --request for an unknown id returns empty history and exit 0.
  const unknownReq = await runLog(workspace, ["--request", "req-000000000000", "--json"]);
  assertOk(unknownReq);
  assert.deepEqual(JSON.parse(unknownReq.stdout), []);
});

test("log ignores a torn final line, works after Router restart compaction, and never modifies the ledger", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router", agent_message_targets: ["beta"] },
    beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
    gamma: { channel_id: "gamma-channel", type: "gemini", transport: "router" },
  }));

  // Seed one closed exchange and one refusal older than 30 days as input so Router compaction drops them on restart.
  const oldIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const oldReplyIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000 + 5000).toISOString();
  const oldExpiryIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000 + 30 * 60 * 1000).toISOString();
  const demoConv = { project: "demo", provider: "claude", conversation_id: "demo-channel" };
  const betaConv = { project: "beta", provider: "codex", conversation_id: "beta-channel" };
  fs.mkdirSync(workspace.routerStateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    ledgerFile(workspace),
    [
      JSON.stringify({
        v: 1,
        at: oldIso,
        type: "request",
        request_id: "req-000000000001",
        from: demoConv,
        to: betaConv,
        from_launch: "old-demo-launch",
        to_launch: "old-beta-launch",
        text: "ANCIENT_REQUEST",
        depth: 1,
        expires_at: oldExpiryIso,
        idempotency_key: "old-idem-1",
      }),
      JSON.stringify({
        v: 1,
        at: oldReplyIso,
        type: "reply",
        request_id: "req-000000000001",
        from: betaConv,
        to: demoConv,
        from_launch: "old-beta-launch",
        text: "ANCIENT_REPLY",
        idempotency_key: "old-rep-1",
        delivered_to_live_session: true,
      }),
      JSON.stringify({
        v: 1,
        at: oldIso,
        type: "refusal",
        refusal_id: "ref-000000000001",
        op: "agent_request",
        from: demoConv,
        to: null,
        target: "gamma",
        code: "not_granted",
        message: "demo is not granted to send Agent Requests to gamma",
        from_launch: "old-demo-launch",
        idempotency_key: "old-ref-1",
      }),
    ].join("\n") + "\n",
    { mode: 0o600 },
  );

  // Start Router: compacts out the >30d closed entries.
  const router1 = await routerWithWebhooks(workspace, ["demo", "beta", "gamma"]);
  const demo = await connectProject(workspace, "demo");
  const beta = await connectProject(workspace, "beta");

  const req = await demo.request("agent_request", {
    target: "beta",
    text: "FRESH_POST_COMPACT_REQ",
    idempotency_key: "fresh-1",
  });
  assert.equal(req.ok, true);
  const freshId = req.result.request_id;
  const reqEv = await waitForEvent(beta, e => e.event === "agent_message" && e.request_id === freshId && e.kind === "request", "fresh req");
  await beta.request("agent_message_ack", { delivery_id: reqEv.delivery_id });
  const rep = await beta.request("agent_reply", {
    request_id: freshId,
    text: "FRESH_POST_COMPACT_REP",
    idempotency_key: "fresh-rep-1",
  });
  assert.equal(rep.ok, true);
  const repEv = await waitForEvent(demo, e => e.event === "agent_message" && e.request_id === freshId && e.kind === "reply", "fresh rep");
  await demo.request("agent_message_ack", { delivery_id: repEv.delivery_id });

  const denied = await demo.request("agent_request", {
    target: "gamma",
    text: "fresh denied",
    idempotency_key: "fresh-deny-1",
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "not_granted");

  demo.close();
  beta.close();
  await router1.stop();

  // Restart Router so compaction runs again on the live ledger, then stop it.
  const router2 = await startRouter(workspace);
  await router2.stop();

  const compactedStat = fs.statSync(ledgerFile(workspace));
  const afterCompact = await runLog(workspace, ["--text", "--json"]);
  assertOk(afterCompact);
  const compactedEntries = JSON.parse(afterCompact.stdout);
  assert.equal(compactedEntries.length, 2);
  assert.equal(compactedEntries[0].request_id, freshId);
  assert.equal(compactedEntries[0].outcome, "replied");
  assert.equal(compactedEntries[0].text, "FRESH_POST_COMPACT_REQ");
  assert.equal(compactedEntries[0].reply.text, "FRESH_POST_COMPACT_REP");
  assert.equal(compactedEntries[1].kind, "refusal");
  assert.equal(compactedEntries[1].code, "not_granted");
  // Old compacted-out entries are gone.
  assert.equal(compactedEntries.some(e => e.request_id === "req-000000000001"), false);
  // Ledger file was not touched by log.
  const afterCompactStat = fs.statSync(ledgerFile(workspace));
  assert.equal(afterCompactStat.size, compactedStat.size);
  assert.equal(afterCompactStat.mtimeMs, compactedStat.mtimeMs);

  // Append a torn unterminated final line (crash mid-write) and confirm log ignores it without modifying the file.
  fs.appendFileSync(ledgerFile(workspace), '{"v":1,"at":"2026-11-25T01:00:00.000Z","type":"request"');
  const tornStatBefore = fs.statSync(ledgerFile(workspace));

  const tornJson = await runLog(workspace, ["--json"]);
  assertOk(tornJson);
  const tornEntries = JSON.parse(tornJson.stdout);
  assert.equal(tornEntries.length, 2);
  assert.equal(tornEntries[0].request_id, freshId);
  assert.equal(tornEntries[1].code, "not_granted");

  const tornStatAfter = fs.statSync(ledgerFile(workspace));
  assert.equal(tornStatAfter.size, tornStatBefore.size);
  assert.equal(tornStatAfter.mtimeMs, tornStatBefore.mtimeMs);
});

const PEER_CHANNEL_ID = "peer-channel-log";
const MAC_TOKEN = "mac-log-bot-token";
const WIN_TOKEN = "win-log-bot-token";
const LINUX_TOKEN = "linux-log-bot-token";
const MAC_BOT_ID = "111222333444555666";
const WIN_BOT_ID = "999888777666555444";
const LINUX_BOT_ID = "555444333222111000";

async function ensureWebhooks(workspace, projects) {
  for (const project of projects) {
    const res = await runRouterCli(workspace, ["ensure-webhook", project]);
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
  }
}

test("peer log shows far-side label and peer state across not seen, received, refused, replied (with learned provider), filters, stopped Router, and restart", async () => {
  // Include a local project sharing the remote peer project name on each machine
  // so `--project` filtering proves it matches only the local project.
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { win: { bot_user_id: WIN_BOT_ID } },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win", "win:no-accept"],
      },
      "beta-win": {
        channel_id: "local-beta-win-channel",
        type: "gemini",
        transport: "router",
      },
    },
  }, { token: MAC_TOKEN, botUser: { id: MAC_BOT_ID, username: "mac-bot" } });

  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "win" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { mac: { bot_user_id: MAC_BOT_ID } },
    projects: {
      "beta-win": {
        channel_id: "beta-win-channel",
        type: "codex",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
      "no-accept": {
        channel_id: "no-accept-channel",
        type: "claude",
        transport: "router",
      },
      alpha: {
        channel_id: "local-alpha-channel",
        type: "gemini",
        transport: "router",
      },
    },
  }, { token: WIN_TOKEN, botUser: { id: WIN_BOT_ID, username: "win-bot" } });

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceB, "beta-win", "beta-win-key");
  await ensureWebhooks(workspaceA, ["alpha", "beta-win"]);
  await ensureWebhooks(workspaceB, ["beta-win", "no-accept", "alpha"]);

  let routerA = await startRouter(workspaceA);
  const alpha = await connectProject(workspaceA, "alpha", "alpha-key");

  // 1. Send to win:beta-win before peer Router B is up -> log shows `beta-win @ win` and `not seen`.
  const req1 = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "PEER_LOG_SECRET_REQ_1",
    timeout_minutes: 30,
    idempotency_key: "peer-log-req-1",
  });
  assert.equal(req1.ok, true, JSON.stringify(req1));
  const req1Id = req1.result.request_id;

  await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    return (discord.messages ?? []).find(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(req1Id),
    );
  }, () => `peer part 1 for ${req1Id}`);

  const beforePeerText = await runLog(workspaceA);
  assertOk(beforePeerText);
  assert.equal(beforePeerText.stderr, "");
  assert.match(beforePeerText.stdout, new RegExp(`${req1Id}\\s+alpha -> beta-win @ win\\s+open\\s+peer_state=not seen`));
  assert.doesNotMatch(beforePeerText.stdout, /PEER_LOG_SECRET_REQ_1/);

  const beforePeerJson = await runLog(workspaceA, ["--json"]);
  assertOk(beforePeerJson);
  assert.equal(beforePeerJson.stderr, "");
  const beforePeerEntries = JSON.parse(beforePeerJson.stdout);
  assert.equal(beforePeerEntries.length, 1);
  assert.equal(beforePeerEntries[0].request_id, req1Id);
  assert.equal(beforePeerEntries[0].to.machine, "win");
  assert.equal(beforePeerEntries[0].to.project, "beta-win");
  assert.equal(beforePeerEntries[0].peer_state, "not seen");
  assert.equal(beforePeerEntries[0].outcome, "open");

  // 2. Start peer Router B and connect beta-win -> B takes req1 and reacts 📥.
  let routerB = await startRouter(workspaceB, {
    env: { CCDM_ROUTER_AGENT_MESSAGE_SETTLE_DELAY_MS: "2000" },
  });
  const betaWin = await connectProject(workspaceB, "beta-win", "beta-win-key");
  const req1Del = await waitForEvent(
    betaWin,
    (e) => e.event === "agent_message" && e.kind === "request" && e.request_id === req1Id,
    "beta-win req1 delivery",
  );
  await betaWin.request("agent_message_ack", { delivery_id: req1Del.delivery_id });

  // After peer's 📥: A's log shows peer_state=received while still open.
  const receivedTextA = await waitFor(async () => {
    const res = await runLog(workspaceA);
    return res.exitCode === 0 && res.stdout.includes("peer_state=received") ? res : null;
  }, () => `A log peer_state=received for ${req1Id}`, 10000);
  assert.equal(receivedTextA.stderr, "");
  assert.match(receivedTextA.stdout, new RegExp(`${req1Id}\\s+alpha -> beta-win @ win\\s+open\\s+peer_state=received`));

  // On B while still open: log shows taken request from `alpha-claude @ mac`.
  const openTextB = await runLog(workspaceB);
  assertOk(openTextB);
  assert.equal(openTextB.stderr, "");
  assert.match(openTextB.stdout, new RegExp(`${req1Id}\\s+alpha-claude @ mac -> beta-win\\s+open`));

  // 3. Send a second request to win:no-accept (no Accept on B) -> B places 🚫 -> A logs failed with peer_state=not_accepted, B logs refused with code=not_accepted.
  const req2 = await alpha.request("agent_request", {
    target: "win:no-accept",
    text: "PEER_LOG_SECRET_REQ_2",
    timeout_minutes: 30,
    idempotency_key: "peer-log-req-2",
  });
  assert.equal(req2.ok, true, JSON.stringify(req2));
  const req2Id = req2.result.request_id;
  const notice2 = await waitForEvent(
    alpha,
    (e) => e.event === "agent_message" && e.kind === "notice" && e.request_id === req2Id && e.outcome === "failed",
    "not_accepted notice on A",
  );
  assert.equal(notice2.code, "not_accepted");

  const refusedTextA = await runLog(workspaceA, ["--request", req2Id]);
  assertOk(refusedTextA);
  assert.equal(refusedTextA.stderr, "");
  assert.match(refusedTextA.stdout, new RegExp(`${req2Id}\\s+alpha -> no-accept @ win\\s+failed\\s+peer_state=not_accepted`));

  const refusedJsonA = await runLog(workspaceA, ["--request", req2Id, "--json"]);
  assertOk(refusedJsonA);
  const refusedEntryA = JSON.parse(refusedJsonA.stdout)[0];
  assert.equal(refusedEntryA.outcome, "failed");
  assert.equal(refusedEntryA.peer_state, "not_accepted");
  assert.equal(refusedEntryA.to.machine, "win");

  const refusedTextB = await runLog(workspaceB, ["--request", req2Id]);
  assertOk(refusedTextB);
  assert.equal(refusedTextB.stderr, "");
  assert.match(refusedTextB.stdout, new RegExp(`${req2Id}\\s+alpha-claude @ mac -> no-accept\\s+refused\\s+code=not_accepted`));

  // 4. Reply from beta-win (codex) -> log on both machines shows replied, with A learning `beta-win-codex @ win`.
  const rep1 = await betaWin.request("agent_reply", {
    request_id: req1Id,
    text: "PEER_LOG_SECRET_REP_1",
    idempotency_key: "peer-log-rep-1",
  });
  assert.equal(rep1.ok, true, JSON.stringify(rep1));
  const rep1Del = await waitForEvent(
    alpha,
    (e) => e.event === "agent_message" && e.kind === "reply" && e.request_id === req1Id,
    "alpha reply delivery",
  );
  await alpha.request("agent_message_ack", { delivery_id: rep1Del.delivery_id });

  // Capture output while Routers are running.
  const runningTextA = await runLog(workspaceA);
  const runningJsonA = await runLog(workspaceA, ["--json"]);
  const runningTextB = await runLog(workspaceB);
  const runningJsonB = await runLog(workspaceB, ["--json"]);
  for (const res of [runningTextA, runningJsonA, runningTextB, runningJsonB]) {
    assertOk(res);
    assert.equal(res.stderr, "");
  }

  assert.match(runningTextA.stdout, new RegExp(`${req1Id}\\s+alpha -> beta-win-codex @ win\\s+replied\\s+peer_state=received`));
  assert.match(runningTextA.stdout, new RegExp(`${req2Id}\\s+alpha -> no-accept @ win\\s+failed\\s+peer_state=not_accepted`));
  assert.doesNotMatch(runningTextA.stdout, /PEER_LOG_SECRET_REQ_1|PEER_LOG_SECRET_REP_1/);

  assert.match(runningTextB.stdout, new RegExp(`${req1Id}\\s+alpha-claude @ mac -> beta-win\\s+replied`));
  assert.match(runningTextB.stdout, new RegExp(`${req2Id}\\s+alpha-claude @ mac -> no-accept\\s+refused\\s+code=not_accepted`));
  assert.doesNotMatch(runningTextB.stdout, /PEER_LOG_SECRET_REQ_1|PEER_LOG_SECRET_REP_1/);

  const parsedA = JSON.parse(runningJsonA.stdout);
  assert.equal(parsedA.length, 2);
  assert.equal(parsedA[0].request_id, req1Id);
  assert.equal(parsedA[0].outcome, "replied");
  assert.equal(parsedA[0].peer_state, "received");
  assert.equal(parsedA[0].to.machine, "win");
  assert.equal(parsedA[0].to.project, "beta-win");
  assert.equal(parsedA[0].to.provider, "codex");

  const parsedB = JSON.parse(runningJsonB.stdout);
  assert.equal(parsedB.length, 2);
  assert.equal(parsedB[0].request_id, req1Id);
  assert.equal(parsedB[0].outcome, "replied");
  assert.equal(parsedB[0].from.machine, "mac");
  assert.equal(parsedB[0].from.project, "alpha");
  assert.equal(parsedB[0].from.provider, "claude");
  assert.equal(parsedB[1].kind, "refusal");
  assert.equal(parsedB[1].code, "not_accepted");
  assert.equal(parsedB[1].from.machine, "mac");

  // 5. Stop both Routers -> log prints the exact same output with no unknown-record note.
  alpha.close();
  betaWin.close();
  await routerA.stop();
  await routerB.stop();

  const stoppedTextA = await runLog(workspaceA);
  const stoppedJsonA = await runLog(workspaceA, ["--json"]);
  const stoppedTextB = await runLog(workspaceB);
  const stoppedJsonB = await runLog(workspaceB, ["--json"]);
  assert.equal(stoppedTextA.stdout, runningTextA.stdout);
  assert.equal(stoppedJsonA.stdout, runningJsonA.stdout);
  assert.equal(stoppedTextB.stdout, runningTextB.stdout);
  assert.equal(stoppedJsonB.stdout, runningJsonB.stdout);
  for (const res of [stoppedTextA, stoppedJsonA, stoppedTextB, stoppedJsonB]) {
    assertOk(res);
    assert.equal(res.stderr, "");
  }

  // 6. Filter flags: --project (matches local project only), --request, --limit, --text.
  const projAlphaA = await runLog(workspaceA, ["--project", "alpha", "--json"]);
  assertOk(projAlphaA);
  assert.equal(JSON.parse(projAlphaA.stdout).length, 2);
  const projRemoteNameOnA = await runLog(workspaceA, ["--project", "beta-win", "--json"]);
  assertOk(projRemoteNameOnA);
  assert.deepEqual(JSON.parse(projRemoteNameOnA.stdout), []);

  const projBetaWinB = await runLog(workspaceB, ["--project", "beta-win", "--json"]);
  assertOk(projBetaWinB);
  assert.deepEqual(JSON.parse(projBetaWinB.stdout).map((e) => e.request_id), [req1Id]);
  const projRemoteNameOnB = await runLog(workspaceB, ["--project", "alpha", "--json"]);
  assertOk(projRemoteNameOnB);
  assert.deepEqual(JSON.parse(projRemoteNameOnB.stdout), []);

  const limit1A = await runLog(workspaceA, ["--limit", "1", "--json"]);
  assertOk(limit1A);
  assert.deepEqual(JSON.parse(limit1A.stdout).map((e) => e.request_id), [req2Id]);

  const withTextA = await runLog(workspaceA, ["--request", req1Id, "--text"]);
  assertOk(withTextA);
  assert.match(withTextA.stdout, /PEER_LOG_SECRET_REQ_1/);
  assert.match(withTextA.stdout, /PEER_LOG_SECRET_REP_1/);

  const withTextJsonB = await runLog(workspaceB, ["--request", req1Id, "--text", "--json"]);
  assertOk(withTextJsonB);
  const bReq1 = JSON.parse(withTextJsonB.stdout)[0];
  assert.equal(bReq1.text, "PEER_LOG_SECRET_REQ_1");
  assert.equal(bReq1.reply.text, "PEER_LOG_SECRET_REP_1");

  // 7. Restart both Routers (compacting both ledgers) and stop again -> log stays identical with no stderr note.
  routerA = await startRouter(workspaceA);
  routerB = await startRouter(workspaceB);
  await routerA.stop();
  await routerB.stop();

  const restartedTextA = await runLog(workspaceA);
  const restartedJsonA = await runLog(workspaceA, ["--json"]);
  const restartedTextB = await runLog(workspaceB);
  const restartedJsonB = await runLog(workspaceB, ["--json"]);
  assert.equal(restartedTextA.stdout, runningTextA.stdout);
  assert.equal(restartedJsonA.stdout, runningJsonA.stdout);
  assert.equal(restartedTextB.stdout, runningTextB.stdout);
  assert.equal(restartedJsonB.stdout, runningJsonB.stdout);
  for (const res of [restartedTextA, restartedJsonA, restartedTextB, restartedJsonB]) {
    assertOk(res);
    assert.equal(res.stderr, "");
  }
});

test("peer log ignores 📥 from owner, third bot, own bot, and continuation part", async () => {
  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "mac" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: {
      win: { bot_user_id: WIN_BOT_ID },
      linux: { bot_user_id: LINUX_BOT_ID },
    },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: ["win:beta-win", "linux:gamma-linux"],
      },
    },
  }, { token: MAC_TOKEN, botUser: { id: MAC_BOT_ID, username: "mac-bot" } });

  const workspaceLinux = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "linux" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { mac: { bot_user_id: MAC_BOT_ID } },
    projects: {
      "gamma-linux": {
        channel_id: "gamma-linux-channel",
        type: "gemini",
        transport: "router",
        agent_message_accepts: ["mac:alpha"],
      },
    },
  }, { token: LINUX_TOKEN, botUser: { id: LINUX_BOT_ID, username: "linux-bot" } });

  createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-id",
    machine: { label: "win" },
    peer_channel_id: PEER_CHANNEL_ID,
    peers: { mac: { bot_user_id: MAC_BOT_ID } },
    projects: {},
  }, { token: WIN_TOKEN, botUser: { id: WIN_BOT_ID, username: "win-bot" } });

  writeProjectKey(workspaceA, "alpha", "alpha-key");
  writeProjectKey(workspaceLinux, "gamma-linux", "gamma-linux-key");
  await ensureWebhooks(workspaceA, ["alpha"]);
  await ensureWebhooks(workspaceLinux, ["gamma-linux"]);

  const routerA = await startRouter(workspaceA);
  const routerLinux = await startRouter(workspaceLinux);
  const alpha = await connectProject(workspaceA, "alpha", "alpha-key");
  const gammaLinux = await connectProject(workspaceLinux, "gamma-linux", "gamma-linux-key");

  // Multi-part request to offline win peer.
  const reqWin = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "P".repeat(2500),
    timeout_minutes: 30,
    idempotency_key: "log-ignored-taken-win",
  });
  assert.equal(reqWin.ok, true, JSON.stringify(reqWin));
  const reqWinId = reqWin.result.request_id;

  const parts = await waitFor(() => {
    const discord = readState(workspaceA.stateDir).fixtures.discord;
    const msgs = (discord.messages ?? []).filter(
      (m) => m.channelId === PEER_CHANNEL_ID && m.authorId === MAC_BOT_ID && m.content.includes(reqWinId),
    );
    return msgs.length >= 2 ? msgs : null;
  }, () => `multi-part peer request ${reqWinId}`);

  // Inject ignored 📥 marks: owner, third bot, other peer bot, own bot, and peer bot on part 2.
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: parts[0].id,
    emoji: "📥",
    user: { id: OWNER_ID, bot: false, username: "owner" },
  });
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: parts[0].id,
    emoji: "📥",
    user: { id: "777666555444333222", bot: true, username: "third-bot" },
  });
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: parts[0].id,
    emoji: "📥",
    asBot: LINUX_TOKEN,
  });
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: parts[0].id,
    emoji: "📥",
    asBot: MAC_TOKEN,
  });
  injectDiscordReaction(workspaceA, {
    channelId: PEER_CHANNEL_ID,
    messageId: parts[1].id,
    emoji: "📥",
    asBot: WIN_TOKEN,
  });

  // Barrier: real peer Router linux takes a later request and marks 📥 on part 1.
  const reqLinux = await alpha.request("agent_request", {
    target: "linux:gamma-linux",
    text: "Barrier request",
    timeout_minutes: 30,
    idempotency_key: "log-ignored-taken-barrier",
  });
  assert.equal(reqLinux.ok, true, JSON.stringify(reqLinux));
  const reqLinuxId = reqLinux.result.request_id;

  await waitFor(async () => {
    const res = await runLog(workspaceA, ["--request", reqLinuxId, "--json"]);
    return res.exitCode === 0 && JSON.parse(res.stdout)[0]?.peer_state === "received";
  }, () => `linux barrier ${reqLinuxId} received in log`, 10000);

  alpha.close();
  gammaLinux.close();
  await routerLinux.stop();
  await routerA.stop();

  const winLogText = await runLog(workspaceA, ["--request", reqWinId]);
  assertOk(winLogText);
  assert.equal(winLogText.stderr, "");
  assert.match(winLogText.stdout, new RegExp(`${reqWinId}\\s+alpha -> beta-win @ win\\s+open\\s+peer_state=not seen`));

  const winLogJson = await runLog(workspaceA, ["--request", reqWinId, "--json"]);
  assertOk(winLogJson);
  assert.equal(JSON.parse(winLogJson.stdout)[0].peer_state, "not seen");
});

test("log rejects explicit null on peer optional ledger fields and missing delivered_to_live_session on peer reply in parity with JS ledger", async () => {
  const workspace = createRouterWorkspace(routerRegistry());
  fs.mkdirSync(workspace.routerStateDir, { recursive: true, mode: 0o700 });
  const now = "2026-12-01T12:00:00.000Z";
  const expires = "2026-12-01T12:30:00.000Z";
  const baseRequest = {
    v: 1,
    at: now,
    type: "request",
    request_id: "req-f30000000001",
    from: { project: "alpha", provider: "claude", conversation_id: "alpha-channel", machine: "mac" },
    to: { project: "beta-win", provider: "codex", conversation_id: "beta-win-channel" },
    to_launch: "launch-beta",
    text: "hello",
    depth: 1,
    expires_at: expires,
    idempotency_key: "peer:mac:req-f30000000001",
  };
  const baseRefusal = {
    v: 1,
    at: now,
    type: "refusal",
    refusal_id: "ref-f30000000001",
    op: "agent_request",
    from: { project: "alpha", provider: "claude", conversation_id: "alpha-channel", machine: "mac" },
    code: "not_accepted",
    message: "not accepted",
    idempotency_key: "peer:mac:req-f30000000002",
  };
  const baseExpired = {
    v: 1,
    at: now,
    type: "expired",
    request_id: "req-f30000000001",
  };
  const basePeerReply = {
    v: 1,
    at: now,
    type: "reply",
    request_id: "req-f30000000001",
    from: { project: "beta-win", provider: "codex", conversation_id: "beta-win-channel" },
    from_launch: "launch-beta",
    to: { project: "alpha", machine: "mac" },
    text: "answer",
    idempotency_key: "rep-f3-1",
    delivered_to_live_session: null,
  };

  const invalidCases = [
    {
      name: "request peer_extra_part1_ids: null",
      record: { ...baseRequest, peer_extra_part1_ids: null },
      pattern: /invalid agent message ledger line 1: request invalid peer_extra_part1_ids/,
    },
    {
      name: "refusal peer_extra_part1_ids: null",
      record: { ...baseRefusal, peer_extra_part1_ids: null },
      pattern: /invalid agent message ledger line 1: refusal invalid peer_extra_part1_ids/,
    },
    {
      name: "refusal peer_part_message_ids: null",
      record: { ...baseRefusal, peer_part_message_ids: null },
      pattern: /invalid agent message ledger line 1: refusal invalid peer_part_message_ids/,
    },
    {
      name: "expired reason: null",
      record: { ...baseExpired, reason: null },
      pattern: /invalid agent message ledger line 1: expired invalid reason/,
    },
    {
      name: "expired reason: empty string",
      record: { ...baseExpired, reason: "   " },
      pattern: /invalid agent message ledger line 1: expired invalid reason/,
    },
    {
      name: "peer reply missing delivered_to_live_session",
      record: (() => {
        const copy = { ...basePeerReply };
        delete copy.delivered_to_live_session;
        return copy;
      })(),
      pattern: /invalid agent message ledger line 1: reply missing delivered_to_live_session/,
    },
  ];

  for (const { name, record, pattern } of invalidCases) {
    fs.writeFileSync(ledgerFile(workspace), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    const textResult = await runLog(workspace);
    assertFailed(textResult, pattern);
    const jsonResult = await runLog(workspace, ["--json"]);
    assertFailed(jsonResult, pattern);
    assert.ok(name);
  }

  // Omitted optional fields, empty arrays, valid expired.reason, null delivered_to_live_session on peer reply,
  // and null discord_timestamp on peer_post_part remain accepted in both validators.
  const validLines = [
    baseRequest,
    { ...baseRequest, request_id: "req-f30000000003", idempotency_key: "peer:mac:req-f30000000003", peer_extra_part1_ids: [] },
    baseRefusal,
    { ...baseRefusal, refusal_id: "ref-f30000000002", idempotency_key: "peer:mac:req-f30000000004", peer_extra_part1_ids: [], peer_part_message_ids: [] },
    { ...baseExpired, reason: "peer_channel_not_found" },
    basePeerReply,
    {
      v: 1,
      at: now,
      type: "peer_post_part",
      request_id: "req-f30000000001",
      kind: "request",
      channel_id: "peer-channel",
      part_index: 0,
      part_count: 1,
      message_id: "msg-1",
      discord_timestamp: null,
    },
  ];
  fs.writeFileSync(ledgerFile(workspace), `${validLines.map(r => JSON.stringify(r)).join("\n")}\n`, { mode: 0o600 });
  assertOk(await runLog(workspace, ["--json"]));
});
