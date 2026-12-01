// Root's `scripts/ccdm agent-messages` subcommand: allow, accept, revoke, list, registry lock, and live Router reload.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

import { gitBashTool, platformGate } from "./support/platform.js";
import {
  OWNER_ID,
  ROOT_TOKEN,
  createPeerWorkspace,
  createRouterWorkspace,
  rawRouterSocket,
  registerBotUser,
  routerRegistry,
  routerSocketPath,
  routerWithWebhooks,
  seedThreads,
  waitFor,
  writeProjectKey,
  writeThreadKey,
} from "./support/router.js";
import { createWorkspace, runScript, scaledTimeout } from "./support/runner.js";
import { readState, seedRegistry } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

test.afterEach(cleanup);

const onlyWindows = platformGate("win32", "PowerShell, cmd and Git Bash exist together only on Windows");

const unix = text => text.replaceAll("\r\n", "\n");
const registryPath = workspace => path.join(workspace.repoDir, "registry.json");
const readRegistry = workspace => JSON.parse(fs.readFileSync(registryPath(workspace), "utf8"));

function cliWorkspace(projects = {}) {
  const workspace = createWorkspace();
  seedRegistry(workspace, {
    discord_user_id: "owner-1",
    guild_id: "guild-1",
    root_channels: ["root-ch"],
    projects: {
      alpha: { path: workspace.repoDir, screen_name: "alpha_s", channel_id: "ch-alpha", type: "claude", webhook_id: "wh-alpha" },
      beta: { path: workspace.repoDir, screen_name: "beta_s", channel_id: "ch-beta", type: "codex", webhook_id: "wh-beta" },
      gamma: { path: workspace.repoDir, screen_name: "gamma_s", channel_id: "ch-gamma", type: "gemini", webhook_id: "wh-gamma" },
      remote_box: { path: "remote:box", screen_name: "remote_s", channel_id: "ch-remote", type: "claude" },
      ...projects,
    },
  });
  const ccdm = async (args, options = {}) => {
    const result = await runScript(workspace, "scripts/ccdm", { args, timeoutMs: 20000, ...options });
    return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
  };
  return { workspace, ccdm };
}

function assertOk(result) {
  assert.equal(result.exitCode, 0, `${result.stderr}\n${result.stdout}`);
}

function assertFailed(result, pattern) {
  assert.equal(result.exitCode, 1, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stderr, /^ccdm: /m);
  assert.match(result.stderr, pattern);
}

test("scripts/ccdm --help lists agent-messages and allow adds a grant idempotently without touching other fields", async () => {
  const { workspace, ccdm } = cliWorkspace();

  const help = await ccdm(["--help"]);
  assertOk(help);
  assert.match(help.stdout, /^\s+agent-messages\s/m);
  assert.doesNotMatch(help.stderr, /skipping subcommand/);

  const before = readRegistry(workspace);
  const first = await ccdm(["agent-messages", "allow", "alpha", "beta"]);
  assertOk(first);
  assert.equal(first.stderr, "");

  const afterFirst = readRegistry(workspace);
  const expected = structuredClone(before);
  expected.projects.alpha.agent_message_targets = ["beta"];
  assert.deepEqual(afterFirst, expected);

  const rawAfterFirst = fs.readFileSync(registryPath(workspace), "utf8");
  const repeat = await ccdm(["agent-messages", "allow", "alpha", "beta"]);
  assertOk(repeat);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfterFirst);

  // Self-grant is allowed.
  const selfGrant = await ccdm(["agent-messages", "allow", "alpha", "alpha"]);
  assertOk(selfGrant);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_targets, ["beta", "alpha"]);
});

test("allow warns with the guest count when the sender has guests and refuses unknown or remote projects on either side", async () => {
  const { workspace, ccdm } = cliWorkspace({
    alpha: {
      path: "/tmp/alpha",
      screen_name: "alpha_s",
      channel_id: "ch-alpha",
      type: "claude",
      webhook_id: "wh-alpha",
      guest_user_ids: ["guest-1", "guest-2"],
    },
    beta: {
      path: "/tmp/beta",
      screen_name: "beta_s",
      channel_id: "ch-beta",
      type: "codex",
      webhook_id: "wh-beta",
      guest_user_ids: ["guest-3"],
    },
  });

  // Sender has 2 guests -> warns naming count 2, still records grant.
  const withGuests = await ccdm(["agent-messages", "allow", "alpha", "gamma"]);
  assertOk(withGuests);
  assert.match(withGuests.stderr, /warning/i);
  assert.match(withGuests.stderr, /\b2 guests\b/i);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_targets, ["gamma"]);

  // Target having guests (sender gamma has none) -> no warning.
  const targetOnlyGuests = await ccdm(["agent-messages", "allow", "gamma", "beta"]);
  assertOk(targetOnlyGuests);
  assert.equal(targetOnlyGuests.stderr, "");
  assert.deepEqual(readRegistry(workspace).projects.gamma.agent_message_targets, ["beta"]);

  // Sender has 1 guest -> singular guest count warning.
  const oneGuest = await ccdm(["agent-messages", "allow", "beta", "gamma"]);
  assertOk(oneGuest);
  assert.match(oneGuest.stderr, /warning/i);
  assert.match(oneGuest.stderr, /\b1 guest\b/i);
  assert.deepEqual(readRegistry(workspace).projects.beta.agent_message_targets, ["gamma"]);

  // Unknown or remote: on either side -> ccdm: ..., exit 1, registry untouched.
  const rawBeforeErrors = fs.readFileSync(registryPath(workspace), "utf8");
  assertFailed(await ccdm(["agent-messages", "allow", "missing", "beta"]), /unknown project: missing/i);
  assertFailed(await ccdm(["agent-messages", "allow", "alpha", "missing"]), /unknown project: missing/i);
  assertFailed(await ccdm(["agent-messages", "allow", "remote_box", "beta"]), /remote/i);
  assertFailed(await ccdm(["agent-messages", "allow", "alpha", "remote_box"]), /remote/i);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBeforeErrors);
});

test("revoke removes active and stale grants and exits 0 saying nothing to remove when absent", async () => {
  const { workspace, ccdm } = cliWorkspace({
    alpha: {
      path: "/tmp/alpha",
      screen_name: "alpha_s",
      channel_id: "ch-alpha",
      type: "claude",
      webhook_id: "wh-alpha",
      agent_message_targets: ["beta", "retired_proj"],
    },
  });

  // Remove one grant while keeping the other.
  const first = await ccdm(["agent-messages", "revoke", "alpha", "beta"]);
  assertOk(first);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_targets, ["retired_proj"]);

  // Revoking a stale (unregistered) target succeeds.
  const stale = await ccdm(["agent-messages", "revoke", "alpha", "retired_proj"]);
  assertOk(stale);
  assert.equal("agent_message_targets" in readRegistry(workspace).projects.alpha, false);

  // Revoking an absent grant exits 0, says there was nothing to remove, and leaves the file untouched.
  const rawAfter = fs.readFileSync(registryPath(workspace), "utf8");
  const absent = await ccdm(["agent-messages", "revoke", "alpha", "beta"]);
  assertOk(absent);
  assert.match(absent.stdout, /nothing to remove/i);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);

  // Unknown sender fails with ccdm: ... and exit 1.
  assertFailed(await ccdm(["agent-messages", "revoke", "missing", "beta"]), /unknown project: missing/i);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);
});

test("list prints one from -> to line per grant, flags stale targets, filters by project, and supports --json", async () => {
  const { ccdm } = cliWorkspace({
    alpha: {
      path: "/tmp/alpha",
      screen_name: "alpha_s",
      channel_id: "ch-alpha",
      type: "claude",
      webhook_id: "wh-alpha",
      agent_message_targets: ["beta", "retired_proj"],
    },
    gamma: {
      path: "/tmp/gamma",
      screen_name: "gamma_s",
      channel_id: "ch-gamma",
      type: "gemini",
      webhook_id: "wh-gamma",
      agent_message_targets: ["alpha"],
    },
  });

  const allText = await ccdm(["agent-messages", "list"]);
  assertOk(allText);
  assert.deepEqual(allText.stdout.trimEnd().split("\n"), [
    "alpha -> beta",
    "alpha -> retired_proj (stale)",
    "gamma -> alpha",
  ]);

  const allJson = await ccdm(["agent-messages", "list", "--json"]);
  assertOk(allJson);
  assert.deepEqual(JSON.parse(allJson.stdout), [
    { from: "alpha", to: "beta", stale: false },
    { from: "alpha", to: "retired_proj", stale: true },
    { from: "gamma", to: "alpha", stale: false },
  ]);

  // Filter by project matches grants involving that project (as sender or target).
  const byBeta = await ccdm(["agent-messages", "list", "beta"]);
  assertOk(byBeta);
  assert.deepEqual(byBeta.stdout.trimEnd().split("\n"), ["alpha -> beta"]);

  const byGammaJson = await ccdm(["agent-messages", "list", "gamma", "--json"]);
  assertOk(byGammaJson);
  assert.deepEqual(JSON.parse(byGammaJson.stdout), [
    { from: "gamma", to: "alpha", stale: false },
  ]);

  // Filtering by a deregistered project name surfaces stale grants targeting it.
  const byStale = await ccdm(["agent-messages", "list", "retired_proj"]);
  assertOk(byStale);
  assert.deepEqual(byStale.stdout.trimEnd().split("\n"), ["alpha -> retired_proj (stale)"]);

  // Empty result when no grants match.
  const emptyText = await ccdm(["agent-messages", "list", "remote_box"]);
  assertOk(emptyText);
  assert.equal(emptyText.stdout, "");

  const emptyJson = await ccdm(["agent-messages", "list", "remote_box", "--json"]);
  assertOk(emptyJson);
  assert.deepEqual(JSON.parse(emptyJson.stdout), []);
});

test("two concurrent allow calls on different projects both land under the shared registry lock", async () => {
  const { workspace, ccdm } = cliWorkspace();
  const hold = path.join(workspace.tmpRoot, "registry-hold");
  const env = { CCDM_TEST_REGISTRY_HOLD: hold };
  fs.writeFileSync(`${hold}.armed`, "");

  const first = ccdm(["agent-messages", "allow", "alpha", "beta"], { env });
  await waitFor(() => fs.existsSync(`${hold}.waiting`), () => "first allow to pause holding the registry lock", 15000);

  const second = ccdm(["agent-messages", "allow", "gamma", "alpha"], { env });
  await waitFor(() => fs.existsSync(`${hold}.blocked`), () => "second allow to wait on the registry lock", 15000);

  fs.writeFileSync(`${hold}.release`, "");
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assertOk(firstResult);
  assertOk(secondResult);

  const registry = readRegistry(workspace);
  assert.deepEqual(registry.projects.alpha.agent_message_targets, ["beta"]);
  assert.deepEqual(registry.projects.gamma.agent_message_targets, ["alpha"]);
  assert.deepEqual(
    fs.readdirSync(workspace.repoDir).filter(name => /registry\.json\.(lock|.*\.tmp)/.test(name)),
    [],
  );
});

async function connectAgentClient(workspace, project, key) {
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
  send({ type: "hello", v: 1, role: "project", project, key, capabilities: ["agent_messages"] });
  const hello = await waitFor(
    () => frames.find(frame => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `${project} hello: ${JSON.stringify(frames)}`,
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
  };
}

async function afterRouterReload(router, change) {
  await new Promise(resolve => setTimeout(resolve, 100));
  const reloads = () => router.stdout.split("registry reloaded").length - 1;
  const before = reloads();
  const result = await change();
  await waitFor(() => reloads() > before, () => `registry reload:\n${router.stdout}\n${router.stderr}`);
  return result;
}

test("with a live Router, allow and revoke take effect on the next send with no Router or session restart", async () => {
  const workspace = createRouterWorkspace(routerRegistry({
    demo: { channel_id: "demo-channel", type: "claude", transport: "router" },
    beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
  }));
  const router = await routerWithWebhooks(workspace, ["demo", "beta"], {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" },
  });
  const demo = await connectAgentClient(workspace, "demo", "demo-key");
  const beta = await connectAgentClient(workspace, "beta", "beta-key");
  const ccdm = async args => {
    const result = await runScript(workspace, "scripts/ccdm", { args, timeoutMs: 20000 });
    return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
  };

  // Before allow: refused with not_granted.
  const deniedBefore = await demo.request("agent_request", {
    target: "beta",
    text: "before allow",
    idempotency_key: "live-before",
  });
  assert.equal(deniedBefore.ok, false);
  assert.equal(deniedBefore.error.code, "not_granted");

  // Allow via CLI -> hot-reloaded without restarting Router or sessions.
  const allowedCli = await afterRouterReload(router, () => ccdm(["agent-messages", "allow", "demo", "beta"]));
  assertOk(allowedCli);

  const accepted = await demo.request("agent_request", {
    target: "beta",
    text: "after allow",
    idempotency_key: "live-after-allow",
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const requestId = accepted.result.request_id;
  await waitFor(
    () => beta.events.some(event => event.event === "agent_message" && event.request_id === requestId),
    () => `beta delivery of ${requestId}: ${JSON.stringify(beta.events)}`,
  );

  // Revoke via CLI -> refused again on the next send with no restart.
  const revokedCli = await afterRouterReload(router, () => ccdm(["agent-messages", "revoke", "demo", "beta"]));
  assertOk(revokedCli);

  const deniedAfter = await demo.request("agent_request", {
    target: "beta",
    text: "after revoke",
    idempotency_key: "live-after-revoke",
  });
  assert.equal(deniedAfter.ok, false);
  assert.equal(deniedAfter.error.code, "not_granted");
});

function peerCliWorkspace(overrides = {}) {
  const workspace = createWorkspace();
  const { projects = {}, ...top } = overrides;
  seedRegistry(workspace, {
    discord_user_id: "100000000000000001",
    guild_id: "200000000000000001",
    root_channels: ["300000000000000001"],
    machine: { label: "mac" },
    peer_channel_id: "2345678901",
    peers: {
      win: { bot_user_id: "1234567890" },
    },
    projects: {
      alpha: {
        path: workspace.repoDir,
        screen_name: "alpha_s",
        channel_id: "400000000000000001",
        type: "claude",
        webhook_id: "500000000000000001",
      },
      beta: {
        path: workspace.repoDir,
        screen_name: "beta_s",
        channel_id: "400000000000000002",
        type: "codex",
        webhook_id: "500000000000000002",
      },
      remote_box: {
        path: "remote:box",
        screen_name: "remote_s",
        channel_id: "400000000000000003",
        type: "claude",
      },
      ...projects,
    },
    ...top,
  });
  const ccdm = async (args, options = {}) => {
    const result = await runScript(workspace, "scripts/ccdm", { args, timeoutMs: 20000, ...options });
    return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
  };
  return { workspace, ccdm };
}

test("allow adds a peer Grant idempotently, reminds that the peer must accept, warns on guests, and refuses invalid inputs", async () => {
  const { workspace, ccdm } = peerCliWorkspace({
    projects: {
      alpha: {
        path: "/tmp/alpha",
        screen_name: "alpha_s",
        channel_id: "400000000000000001",
        type: "claude",
        webhook_id: "500000000000000001",
        guest_user_ids: ["guest-1", "guest-2"],
      },
    },
  });

  const before = readRegistry(workspace);
  const allowed = await ccdm(["agent-messages", "allow", "alpha", "win:beta-win"]);
  assertOk(allowed);
  assert.match(allowed.stdout, /win/i);
  assert.match(allowed.stdout, /accept/i);
  assert.match(allowed.stderr, /warning/i);
  assert.match(allowed.stderr, /\b2 guests\b/i);

  const expected = structuredClone(before);
  expected.projects.alpha.agent_message_targets = ["win:beta-win"];
  assert.deepEqual(readRegistry(workspace), expected);

  // Repeating changes nothing and exits 0.
  const rawAfter = fs.readFileSync(registryPath(workspace), "utf8");
  const repeat = await ccdm(["agent-messages", "allow", "alpha", "win:beta-win"]);
  assertOk(repeat);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);

  // Sender without guests prints reminder and no stderr warning.
  const betaAllowed = await ccdm(["agent-messages", "allow", "beta", "win:beta-win"]);
  assertOk(betaAllowed);
  assert.equal(betaAllowed.stderr, "");
  assert.match(betaAllowed.stdout, /win/i);
  assert.match(betaAllowed.stdout, /accept/i);

  // Refused cases: unregistered local, remote:, unknown peer label, own label, malformed pairs.
  const rawBeforeErrors = fs.readFileSync(registryPath(workspace), "utf8");
  assertFailed(await ccdm(["agent-messages", "allow", "missing", "win:beta-win"]), /unknown project/i);
  assertFailed(await ccdm(["agent-messages", "allow", "remote_box", "win:beta-win"]), /remote/i);
  assertFailed(await ccdm(["agent-messages", "allow", "alpha", "ghost:beta-win"]), /unknown peer/i);
  assertFailed(await ccdm(["agent-messages", "allow", "alpha", "mac:beta"]), /own label|this machine/i);
  for (const bad of ["win:", ":beta-win", "win:a:b", "Win:beta-win", "win:root", "win:beta/thread", "win:beta win"]) {
    assertFailed(await ccdm(["agent-messages", "allow", "alpha", bad]), /peer|malformed/i);
  }
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBeforeErrors);
});

test("accept adds a peer Accept idempotently, notes guest visibility, and fails in the same cases as allow", async () => {
  const { workspace, ccdm } = peerCliWorkspace();

  const help = await ccdm(["agent-messages", "--help"]);
  assertOk(help);
  assert.match(help.stdout, /^ {4}accept(?:\s|$)/m);

  const before = readRegistry(workspace);
  const accepted = await ccdm(["agent-messages", "accept", "win:beta-win", "alpha"]);
  assertOk(accepted);
  assert.equal(accepted.stderr, "");
  assert.match(accepted.stdout, /cannot see.*guests/i);

  const expected = structuredClone(before);
  expected.projects.alpha.agent_message_accepts = ["win:beta-win"];
  assert.deepEqual(readRegistry(workspace), expected);

  // Repeating changes nothing and exits 0.
  const rawAfter = fs.readFileSync(registryPath(workspace), "utf8");
  const repeat = await ccdm(["agent-messages", "accept", "win:beta-win", "alpha"]);
  assertOk(repeat);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);

  // Refused cases: unregistered local, remote:, unknown peer label, own label, malformed pairs (including unlabelled).
  const rawBeforeErrors = fs.readFileSync(registryPath(workspace), "utf8");
  assertFailed(await ccdm(["agent-messages", "accept", "win:beta-win", "missing"]), /unknown project/i);
  assertFailed(await ccdm(["agent-messages", "accept", "win:beta-win", "remote_box"]), /remote/i);
  assertFailed(await ccdm(["agent-messages", "accept", "ghost:beta-win", "alpha"]), /unknown peer/i);
  assertFailed(await ccdm(["agent-messages", "accept", "mac:beta", "alpha"]), /own label|this machine/i);
  for (const bad of ["beta", "win:", ":beta-win", "win:a:b", "Win:beta-win", "win:root", "win:beta/thread", "win:beta win"]) {
    assertFailed(await ccdm(["agent-messages", "accept", bad, "alpha"]), /peer|malformed/i);
  }
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBeforeErrors);
});

test("revoke handles peer Grants and Accepts independently, removes stale entries, handles absent entries, and refuses labels on both sides", async () => {
  const { workspace, ccdm } = peerCliWorkspace({
    projects: {
      alpha: {
        path: "/tmp/alpha",
        screen_name: "alpha_s",
        channel_id: "400000000000000001",
        type: "claude",
        webhook_id: "500000000000000001",
        agent_message_targets: ["beta", "win:beta-win", "ghost:old-win"],
        agent_message_accepts: ["win:beta-win", "ghost:old-win"],
      },
    },
  });

  // Revoking the peer Grant leaves the local Grant and all Accepts in place.
  const revokeGrant = await ccdm(["agent-messages", "revoke", "alpha", "win:beta-win"]);
  assertOk(revokeGrant);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_targets, ["beta", "ghost:old-win"]);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_accepts, ["win:beta-win", "ghost:old-win"]);

  // Re-add the Grant so we also prove revoking the Accept leaves the Grant in place.
  assertOk(await ccdm(["agent-messages", "allow", "alpha", "win:beta-win"]));
  const revokeAccept = await ccdm(["agent-messages", "revoke", "win:beta-win", "alpha"]);
  assertOk(revokeAccept);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_targets, ["beta", "ghost:old-win", "win:beta-win"]);
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_accepts, ["ghost:old-win"]);

  // Removing stale peer Grant and stale peer Accept both succeed.
  assertOk(await ccdm(["agent-messages", "revoke", "alpha", "ghost:old-win"]));
  assertOk(await ccdm(["agent-messages", "revoke", "ghost:old-win", "alpha"]));
  assert.deepEqual(readRegistry(workspace).projects.alpha.agent_message_targets, ["beta", "win:beta-win"]);
  assert.equal("agent_message_accepts" in readRegistry(workspace).projects.alpha, false);

  // Absent peer Grant and absent peer Accept exit 0 with "nothing to remove" and leave file unchanged.
  const rawAfter = fs.readFileSync(registryPath(workspace), "utf8");
  const absentGrant = await ccdm(["agent-messages", "revoke", "alpha", "win:missing-win"]);
  assertOk(absentGrant);
  assert.match(absentGrant.stdout, /nothing to remove/i);
  const absentAccept = await ccdm(["agent-messages", "revoke", "win:beta-win", "alpha"]);
  assertOk(absentAccept);
  assert.match(absentAccept.stdout, /nothing to remove/i);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);

  // Label on both sides exits 1 and changes nothing.
  assertFailed(await ccdm(["agent-messages", "revoke", "mac:alpha", "win:beta-win"]), /both sides|label/i);
  assertFailed(await ccdm(["agent-messages", "revoke", "win:a", "win:b"]), /both sides|label/i);
  // Unknown local project on Accept revoke exits 1 and changes nothing.
  assertFailed(await ccdm(["agent-messages", "revoke", "win:beta-win", "missing"]), /unknown project/i);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);
});

test("list shows local and peer Grants, Accepts with => (accept), stale peer labels, filters both, and includes Accepts in --json", async () => {
  const { ccdm } = peerCliWorkspace({
    projects: {
      alpha: {
        path: "/tmp/alpha",
        screen_name: "alpha_s",
        channel_id: "400000000000000001",
        type: "claude",
        webhook_id: "500000000000000001",
        agent_message_targets: ["beta", "win:beta-win", "ghost:gone-win"],
        agent_message_accepts: ["win:beta-win", "ghost:gone-win"],
      },
      beta: {
        path: "/tmp/beta",
        screen_name: "beta_s",
        channel_id: "400000000000000002",
        type: "codex",
        webhook_id: "500000000000000002",
        agent_message_targets: ["win:other-win"],
        agent_message_accepts: ["win:other-win"],
      },
    },
  });

  const allText = await ccdm(["agent-messages", "list"]);
  assertOk(allText);
  assert.deepEqual(allText.stdout.trimEnd().split("\n"), [
    "alpha -> beta",
    "alpha -> win:beta-win",
    "alpha -> ghost:gone-win (stale)",
    "beta -> win:other-win",
    "win:beta-win => alpha (accept)",
    "ghost:gone-win => alpha (accept) (stale)",
    "win:other-win => beta (accept)",
  ]);

  const allJson = await ccdm(["agent-messages", "list", "--json"]);
  assertOk(allJson);
  assert.deepEqual(JSON.parse(allJson.stdout), [
    { from: "alpha", to: "beta", stale: false },
    { from: "alpha", to: "win:beta-win", stale: false },
    { from: "alpha", to: "ghost:gone-win", stale: true },
    { from: "beta", to: "win:other-win", stale: false },
    { from: "win:beta-win", to: "alpha", kind: "accept", stale: false },
    { from: "ghost:gone-win", to: "alpha", kind: "accept", stale: true },
    { from: "win:other-win", to: "beta", kind: "accept", stale: false },
  ]);

  // Filtering by local project `alpha` includes both its Grants and its Accepts.
  const byAlpha = await ccdm(["agent-messages", "list", "alpha"]);
  assertOk(byAlpha);
  assert.deepEqual(byAlpha.stdout.trimEnd().split("\n"), [
    "alpha -> beta",
    "alpha -> win:beta-win",
    "alpha -> ghost:gone-win (stale)",
    "win:beta-win => alpha (accept)",
    "ghost:gone-win => alpha (accept) (stale)",
  ]);

  const byAlphaJson = await ccdm(["agent-messages", "list", "alpha", "--json"]);
  assertOk(byAlphaJson);
  assert.deepEqual(JSON.parse(byAlphaJson.stdout), [
    { from: "alpha", to: "beta", stale: false },
    { from: "alpha", to: "win:beta-win", stale: false },
    { from: "alpha", to: "ghost:gone-win", stale: true },
    { from: "win:beta-win", to: "alpha", kind: "accept", stale: false },
    { from: "ghost:gone-win", to: "alpha", kind: "accept", stale: true },
  ]);

  // Filtering by peer pair `win:beta-win` includes both the Grant and the Accept naming it.
  const byPeerPair = await ccdm(["agent-messages", "list", "win:beta-win"]);
  assertOk(byPeerPair);
  assert.deepEqual(byPeerPair.stdout.trimEnd().split("\n"), [
    "alpha -> win:beta-win",
    "win:beta-win => alpha (accept)",
  ]);
});

async function connectCapableSession(workspace, helloFrame) {
  if (helloFrame.role === "project") writeProjectKey(workspace, helloFrame.project, helloFrame.key);
  if (helloFrame.role === "thread") writeThreadKey(workspace, helloFrame.thread_id, helloFrame.key);
  const socket = await rawRouterSocket(workspace);
  socket.send({ type: "hello", v: 1, capabilities: ["agent_messages"], ...helloFrame });
  const hello = await waitFor(
    () => socket.frames.find(frame => frame.type === "hello_ok" || frame.type === "hello_error"),
    () => `hello for ${JSON.stringify(helloFrame)}: ${JSON.stringify(socket.frames)}`,
  );
  assert.equal(hello.type, "hello_ok", JSON.stringify(hello));
  let seq = 0;
  return {
    get events() {
      return socket.frames.filter(frame => frame.type === "event");
    },
    async request(op, args = {}, timeoutMs = 5000) {
      const id = `req-${++seq}`;
      socket.send({ type: "request", id, op, args });
      return waitFor(
        () => socket.frames.find(frame => frame.type === "response" && frame.id === id),
        () => `${op} response: ${JSON.stringify(socket.frames)}`,
        timeoutMs,
      );
    },
  };
}

test("with a live Router, peer allow/revoke hot-reload into agent_targets, Accept alone grants no target, and no-effect or remote grants are omitted", async () => {
  const workspace = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-1",
    machine: { label: "mac" },
    peer_channel_id: "2345678901",
    peers: {
      win: { bot_user_id: "1234567890" },
      selfpeer: { bot_user_id: "9000000001" },
    },
    projects: {
      alpha: {
        channel_id: "alpha-channel",
        type: "claude",
        transport: "router",
        agent_message_targets: [
          "beta",
          "ghost:beta-win",
          "mac:beta",
          "bad:",
          ":bad",
          "win:a:b",
          "BadLabel:beta-win",
          "win:root",
          "win:beta/thread",
          "selfpeer:beta-self",
        ],
      },
      beta: { channel_id: "beta-channel", type: "codex", transport: "router" },
      far: {
        channel_id: "far-channel",
        type: "claude",
        transport: "router",
        path: "remote:box:/srv/far",
        agent_message_targets: ["beta", "win:beta-win"],
      },
    },
  });
  registerBotUser(workspace, ROOT_TOKEN, { id: "9000000001", username: "mac-root", bot: true });
  const router = await routerWithWebhooks(workspace, ["alpha", "beta", "far"], {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" },
  });
  seedThreads(workspace, {
    "alpha-thread-1": { type: 11, parentId: "alpha-channel", name: "Alpha Thread" },
  });

  const alpha = await connectCapableSession(workspace, { role: "project", project: "alpha", key: "alpha-key" });
  const alphaThread = await connectCapableSession(workspace, {
    role: "thread",
    project: "alpha",
    thread_id: "alpha-thread-1",
    provider: "claude",
    key: "alpha-thread-key",
  });
  const beta = await connectCapableSession(workspace, { role: "project", project: "beta", key: "beta-key" });
  const far = await connectCapableSession(workspace, { role: "project", project: "far", key: "far-key" });
  void beta;

  const ccdm = async args => {
    const result = await runScript(workspace, "scripts/ccdm", { args, timeoutMs: 20000 });
    return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
  };

  // Before allow: only local beta is listed; every no-effect peer grant is excluded.
  const before = await alpha.request("agent_targets", {});
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.deepEqual(before.result, {
    targets: [{ project: "beta", channel_live: true, threads: [] }],
  });

  // Remote sender always receives an empty targets list.
  const farRes = await far.request("agent_targets", {});
  assert.equal(farRes.ok, true, JSON.stringify(farRes));
  assert.deepEqual(farRes.result, { targets: [] });

  // An Accept alone gives alpha no target.
  const acceptRes = await afterRouterReload(router, () => ccdm(["agent-messages", "accept", "win:beta-win", "alpha"]));
  assertOk(acceptRes);
  const afterAccept = await alpha.request("agent_targets", {});
  assert.equal(afterAccept.ok, true, JSON.stringify(afterAccept));
  assert.deepEqual(afterAccept.result, {
    targets: [{ project: "beta", channel_live: true, threads: [] }],
  });

  // After allow: next agent_targets from channel and thread sessions lists win:beta-win as a Peer Machine target
  // with no channel_live and no threads, beside local beta, with no Router or session restart.
  const allowRes = await afterRouterReload(router, () => ccdm(["agent-messages", "allow", "alpha", "win:beta-win"]));
  assertOk(allowRes);
  for (const [label, client] of [["channel", alpha], ["thread", alphaThread]]) {
    const afterAllow = await client.request("agent_targets", {});
    assert.equal(afterAllow.ok, true, `${label}: ${JSON.stringify(afterAllow)}`);
    assert.deepEqual(afterAllow.result, {
      targets: [
        { project: "beta", channel_live: true, threads: [] },
        { project: "win:beta-win", peer: true, machine: "win" },
      ],
    }, label);
    const peerTarget = afterAllow.result.targets[1];
    assert.equal("channel_live" in peerTarget, false);
    assert.equal("threads" in peerTarget, false);
  }

  // After revoke: win:beta-win is gone on the next agent_targets call, no restart in between.
  const revokeRes = await afterRouterReload(router, () => ccdm(["agent-messages", "revoke", "alpha", "win:beta-win"]));
  assertOk(revokeRes);
  const afterRevoke = await alpha.request("agent_targets", {});
  assert.equal(afterRevoke.ok, true, JSON.stringify(afterRevoke));
  assert.deepEqual(afterRevoke.result, {
    targets: [{ project: "beta", channel_live: true, threads: [] }],
  });

  // Still the single original Router process — no restart.
  assert.equal(router.stdout.split("router ready").length - 1, 1);
});

test("concurrent peer allow and accept writes both land under the shared registry lock", async () => {
  const { workspace, ccdm } = peerCliWorkspace();
  const hold = path.join(workspace.tmpRoot, "registry-hold-peer");
  const env = { CCDM_TEST_REGISTRY_HOLD: hold };
  fs.writeFileSync(`${hold}.armed`, "");

  const first = ccdm(["agent-messages", "allow", "alpha", "win:beta-win"], { env });
  await waitFor(() => fs.existsSync(`${hold}.waiting`), () => "peer allow to pause holding the lock", 15000);

  const second = ccdm(["agent-messages", "accept", "win:beta-win", "alpha"], { env });
  await waitFor(() => fs.existsSync(`${hold}.blocked`), () => "peer accept to wait on the lock", 15000);

  fs.writeFileSync(`${hold}.release`, "");
  const [firstRes, secondRes] = await Promise.all([first, second]);
  assertOk(firstRes);
  assertOk(secondRes);

  const registry = readRegistry(workspace);
  assert.deepEqual(registry.projects.alpha.agent_message_targets, ["win:beta-win"]);
  assert.deepEqual(registry.projects.alpha.agent_message_accepts, ["win:beta-win"]);
  assert.deepEqual(
    fs.readdirSync(workspace.repoDir).filter(name => /registry\.json\.(lock|.*\.tmp)/.test(name)),
    [],
  );
});

function runWin(command, args, options) {
  return new Promise(resolve => {
    execFile(command, args, { encoding: "utf8", windowsHide: true, timeout: scaledTimeout(30000), ...options }, (error, stdout, stderr) => {
      resolve({ exitCode: error ? error.code : 0, stdout: unix(stdout), stderr: unix(stderr) });
    });
  });
}

test("scripts/ccdm agent-messages peer forms work through both scripts/ccdm (Git Bash) and scripts\\ccdm.cmd (cmd and PowerShell) on Windows", onlyWindows, async () => {
  const { workspace } = peerCliWorkspace();
  const env = { ...workspace.env, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  const bash = gitBashTool("bash");

  const allowBash = await runWin(bash, ["-c", "scripts/ccdm agent-messages allow alpha win:beta-win"], { cwd: workspace.repoDir, env });
  assertOk(allowBash);

  const acceptCmd = await runWin(process.env.ComSpec, ["/d", "/s", "/c", "\"scripts\\ccdm.cmd agent-messages accept win:beta-win alpha\""], {
    cwd: workspace.repoDir, env, windowsVerbatimArguments: true,
  });
  assertOk(acceptCmd);

  const where = path.join(process.env.SystemRoot, "System32", "where.exe");
  const foundPwsh = spawnSync(where, ["pwsh.exe"], { encoding: "utf8", windowsHide: true });
  const ps = foundPwsh.status === 0
    ? foundPwsh.stdout.split(/\r?\n/).filter(Boolean)[0]
    : path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

  const listPs = await runWin(ps, ["-NoProfile", "-NonInteractive", "-Command", "scripts\\ccdm.cmd agent-messages list alpha --json"], {
    cwd: workspace.repoDir, env,
  });
  assertOk(listPs);
  assert.deepEqual(JSON.parse(listPs.stdout), [
    { from: "alpha", to: "win:beta-win", stale: false },
    { from: "win:beta-win", to: "alpha", kind: "accept", stale: false },
  ]);

  const revokeCmd = await runWin(process.env.ComSpec, ["/d", "/s", "/c", "\"scripts\\ccdm.cmd agent-messages revoke win:beta-win alpha\""], {
    cwd: workspace.repoDir, env, windowsVerbatimArguments: true,
  });
  assertOk(revokeCmd);
  assert.equal("agent_message_accepts" in readRegistry(workspace).projects.alpha, false);
});

test("with two live Routers, allow, accept, and both revoke shapes apply to the next cross-machine send with no restart", async () => {
  const peerChannelId = "peer-channel-hotreload";
  const macToken = "mac-bot-token";
  const winToken = "win-bot-token";
  const macBotId = "111222333444555666";
  const winBotId = "999888777666555444";

  const workspaceA = createRouterWorkspace({
    discord_user_id: OWNER_ID,
    guild_id: "guild-1",
    machine: { label: "mac" },
    peer_channel_id: peerChannelId,
    peers: { win: { bot_user_id: winBotId } },
    projects: {
      alpha: { channel_id: "alpha-channel", type: "claude", transport: "router" },
    },
  }, { token: macToken, botUser: { id: macBotId, username: "mac-bot" } });

  const workspaceB = createPeerWorkspace(workspaceA, {
    discord_user_id: OWNER_ID,
    guild_id: "guild-1",
    machine: { label: "win" },
    peer_channel_id: peerChannelId,
    peers: { mac: { bot_user_id: macBotId } },
    projects: {
      "beta-win": { channel_id: "beta-win-channel", type: "codex", transport: "router" },
    },
  }, { token: winToken, botUser: { id: winBotId, username: "win-bot" } });

  const reloadEnv = { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" };
  const routerA = await routerWithWebhooks(workspaceA, ["alpha"], { env: reloadEnv });
  const routerB = await routerWithWebhooks(workspaceB, ["beta-win"], { env: reloadEnv });

  const alpha = await connectCapableSession(workspaceA, { role: "project", project: "alpha", key: "alpha-key" });
  const betaWin = await connectCapableSession(workspaceB, { role: "project", project: "beta-win", key: "beta-win-key" });

  const ccdmOn = async (ws, args) => {
    const result = await runScript(ws, "scripts/ccdm", { args, timeoutMs: 20000 });
    return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
  };
  const peerPosts = () => (readState(workspaceA.stateDir).fixtures.discord.messages ?? [])
    .filter(m => m.channelId === peerChannelId);

  // 1. Before allow: refused not_granted on A, nothing posted in Peer Channel.
  const beforeAllow = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "before allow",
    idempotency_key: "hr-before-allow",
  });
  assert.equal(beforeAllow.ok, false);
  assert.equal(beforeAllow.error.code, "not_granted");
  assert.equal(peerPosts().length, 0);

  // 2. allow on A (no restart) without Accept on B -> crosses to B, refused not_accepted.
  assertOk(await afterRouterReload(routerA, () => ccdmOn(workspaceA, ["agent-messages", "allow", "alpha", "win:beta-win"])));
  const afterAllow = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "after allow before accept",
    idempotency_key: "hr-after-allow",
  });
  assert.equal(afterAllow.ok, true, JSON.stringify(afterAllow));
  const reqBeforeAccept = afterAllow.result.request_id;
  await waitFor(
    () => alpha.events.some(e => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqBeforeAccept && e.outcome === "failed"),
    () => `not_accepted notice on alpha: ${JSON.stringify(alpha.events)}`,
    15000,
  );
  const notAcceptedNotice = alpha.events.find(e => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqBeforeAccept);
  assert.equal(notAcceptedNotice.code, "not_accepted");
  assert.equal(
    (readState(workspaceA.stateDir).fixtures.discord.messages ?? []).filter(m => m.channelId === "beta-win-channel").length,
    0,
  );

  // 3. accept on B (no restart) -> next send is delivered to beta-win and its reply returns to alpha.
  assertOk(await afterRouterReload(routerB, () => ccdmOn(workspaceB, ["agent-messages", "accept", "mac:alpha", "beta-win"])));
  const afterAccept = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "after allow and accept",
    idempotency_key: "hr-after-accept",
  });
  assert.equal(afterAccept.ok, true, JSON.stringify(afterAccept));
  const reqAccepted = afterAccept.result.request_id;
  await waitFor(
    () => betaWin.events.some(e => e.event === "agent_message" && e.kind === "request" && e.request_id === reqAccepted),
    () => `beta-win request delivery: ${JSON.stringify(betaWin.events)}`,
    15000,
  );
  const replyRes = await betaWin.request("agent_reply", {
    request_id: reqAccepted,
    text: "hot-reloaded reply",
    idempotency_key: "hr-reply-1",
  });
  assert.equal(replyRes.ok, true, JSON.stringify(replyRes));
  await waitFor(
    () => alpha.events.some(e => e.event === "agent_message" && e.kind === "reply" && e.request_id === reqAccepted),
    () => `alpha reply delivery: ${JSON.stringify(alpha.events)}`,
    15000,
  );

  // 4. revoke Accept on B (no restart) -> next send is refused not_accepted again.
  assertOk(await afterRouterReload(routerB, () => ccdmOn(workspaceB, ["agent-messages", "revoke", "mac:alpha", "beta-win"])));
  const afterRevokeAccept = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "after revoke accept",
    idempotency_key: "hr-after-revoke-accept",
  });
  assert.equal(afterRevokeAccept.ok, true, JSON.stringify(afterRevokeAccept));
  const reqAfterRevokeAccept = afterRevokeAccept.result.request_id;
  await waitFor(
    () => alpha.events.some(e => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqAfterRevokeAccept && e.outcome === "failed"),
    () => `not_accepted after accept revoke: ${JSON.stringify(alpha.events)}`,
    15000,
  );
  assert.equal(
    alpha.events.find(e => e.event === "agent_message" && e.kind === "notice" && e.request_id === reqAfterRevokeAccept).code,
    "not_accepted",
  );

  // 5. Re-accept on B and revoke Grant on A (no restart) -> next send is refused not_granted on A with no new Peer Channel post.
  assertOk(await afterRouterReload(routerB, () => ccdmOn(workspaceB, ["agent-messages", "accept", "mac:alpha", "beta-win"])));
  assertOk(await afterRouterReload(routerA, () => ccdmOn(workspaceA, ["agent-messages", "revoke", "alpha", "win:beta-win"])));
  const postsBeforeRevokedSend = peerPosts().length;
  const afterRevokeGrant = await alpha.request("agent_request", {
    target: "win:beta-win",
    text: "after revoke grant",
    idempotency_key: "hr-after-revoke-grant",
  });
  assert.equal(afterRevokeGrant.ok, false);
  assert.equal(afterRevokeGrant.error.code, "not_granted");
  assert.equal(peerPosts().length, postsBeforeRevokedSend);

  // Neither Router was restarted.
  assert.equal(routerA.stdout.split("router ready").length - 1, 1);
  assert.equal(routerB.stdout.split("router ready").length - 1, 1);
});

test("on a legacy Windows label, peer accept and peer allow refuse naming scripts/ccdm peer label <label> while local grants still work", async () => {
  const legacyCli = (top) => {
    const { workspace, ccdm } = cliWorkspace();
    const reg = readRegistry(workspace);
    seedRegistry(workspace, { ...reg, ...top });
    return { workspace, ccdm };
  };

  // Without peers configured (standard existing Windows install).
  const legacyOnly = legacyCli({
    machine: { id: "win", label: "Windows" },
  });
  const rawOnly = fs.readFileSync(registryPath(legacyOnly.workspace), "utf8");
  assertFailed(
    await legacyOnly.ccdm(["agent-messages", "accept", "mac:alpha", "beta"]),
    /scripts\/ccdm peer label <label>/,
  );
  assertFailed(
    await legacyOnly.ccdm(["agent-messages", "allow", "alpha", "mac:beta"]),
    /scripts\/ccdm peer label <label>/,
  );
  assert.equal(fs.readFileSync(registryPath(legacyOnly.workspace), "utf8"), rawOnly);

  // Even if a hand-edited peers map is present alongside a legacy label, accept and peer allow still refuse.
  const legacyWithPeer = legacyCli({
    machine: { id: "win", label: "Studio PC" },
    peers: { mac: { bot_user_id: "1234567890" } },
  });
  const rawWithPeer = fs.readFileSync(registryPath(legacyWithPeer.workspace), "utf8");
  assertFailed(
    await legacyWithPeer.ccdm(["agent-messages", "accept", "mac:alpha", "beta"]),
    /scripts\/ccdm peer label <label>/,
  );
  assertFailed(
    await legacyWithPeer.ccdm(["agent-messages", "allow", "alpha", "mac:beta"]),
    /scripts\/ccdm peer label <label>/,
  );
  assert.equal(fs.readFileSync(registryPath(legacyWithPeer.workspace), "utf8"), rawWithPeer);

  // Local Agent Message commands still work unchanged on a legacy Windows registry.
  assertOk(await legacyOnly.ccdm(["agent-messages", "allow", "alpha", "beta"]));
  const listed = await legacyOnly.ccdm(["agent-messages", "list"]);
  assertOk(listed);
  assert.match(listed.stdout, /^alpha -> beta$/m);
});

test("on a registry with no machine object, accept refuses naming peer label and succeeds after peer label while peer allow matches the Router", async () => {
  // Fresh registry with no machine object and no peers: accept refuses naming peer label, file unchanged.
  const fresh = cliWorkspace();
  assert.equal("machine" in readRegistry(fresh.workspace), false);
  const rawFresh = fs.readFileSync(registryPath(fresh.workspace), "utf8");
  assertFailed(
    await fresh.ccdm(["agent-messages", "accept", "win:beta-win", "alpha"]),
    /machine label is not set; run `scripts\/ccdm peer label <label>` first/,
  );
  assert.equal(fs.readFileSync(registryPath(fresh.workspace), "utf8"), rawFresh);

  // Registry with no machine object but a recorded peer: accept still refuses naming peer label and changes nothing,
  // then succeeds once peer label is set.
  const withPeer = cliWorkspace();
  seedRegistry(withPeer.workspace, {
    ...readRegistry(withPeer.workspace),
    peer_channel_id: "2345678901",
    peers: { win: { bot_user_id: "1234567890" } },
  });
  assert.equal("machine" in readRegistry(withPeer.workspace), false);
  const rawWithPeer = fs.readFileSync(registryPath(withPeer.workspace), "utf8");

  assertFailed(
    await withPeer.ccdm(["agent-messages", "accept", "win:beta-win", "alpha"]),
    /machine label is not set; run `scripts\/ccdm peer label <label>` first/,
  );
  assert.equal(fs.readFileSync(registryPath(withPeer.workspace), "utf8"), rawWithPeer);

  assertOk(await withPeer.ccdm(["peer", "label", "mac"]));
  assertOk(await withPeer.ccdm(["agent-messages", "accept", "win:beta-win", "alpha"]));
  assert.deepEqual(readRegistry(withPeer.workspace).machine, { label: "mac" });
  assert.deepEqual(readRegistry(withPeer.workspace).projects.alpha.agent_message_accepts, ["win:beta-win"]);

  // agent_message_targets is not a peer setting in Router's hasPeerSettings, so peer allow is not made stricter when machine is absent.
  const allowNoMachine = cliWorkspace();
  seedRegistry(allowNoMachine.workspace, {
    ...readRegistry(allowNoMachine.workspace),
    peers: { win: { bot_user_id: "1234567890" } },
  });
  assertOk(await allowNoMachine.ccdm(["agent-messages", "allow", "alpha", "win:beta-win"]));
  assert.deepEqual(readRegistry(allowNoMachine.workspace).projects.alpha.agent_message_targets, ["win:beta-win"]);
});
