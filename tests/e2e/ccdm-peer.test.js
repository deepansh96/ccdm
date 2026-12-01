// Root's `scripts/ccdm peer` subcommand: label, channel, add, remove, list, lock, and live Router reload.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { gitBashTool, platformGate } from "./support/platform.js";
import {
  OWNER_ID,
  createRouterWorkspace,
  routerRegistry,
  runRouterCli,
  startRouter,
  waitFor,
} from "./support/router.js";
import { createWorkspace, runScript, scaledTimeout } from "./support/runner.js";
import { seedRegistry } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

test.afterEach(cleanup);

const onlyWindows = platformGate("win32", "PowerShell, cmd and Git Bash exist together only on Windows");

const unix = text => text.replaceAll("\r\n", "\n");
const registryPath = workspace => path.join(workspace.repoDir, "registry.json");
const readRegistry = workspace => JSON.parse(fs.readFileSync(registryPath(workspace), "utf8"));

function cliWorkspace(overrides = {}) {
  const workspace = createWorkspace();
  seedRegistry(workspace, {
    discord_user_id: "100000000000000001",
    guild_id: "200000000000000001",
    root_channels: ["300000000000000001"],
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
    },
    ...overrides,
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

async function afterRouterReload(router, change) {
  await new Promise(resolve => setTimeout(resolve, 100));
  const reloads = () => router.stdout.split("registry reloaded").length - 1;
  const before = reloads();
  const result = await change();
  await waitFor(() => reloads() > before, () => `registry reload:\n${router.stdout}\n${router.stderr}`);
  return result;
}

test("scripts/ccdm --help lists peer and its five verbs; label, channel, and add hot-reload in a live Router and repeat idempotently", async () => {
  const workspace = createRouterWorkspace({
    ...routerRegistry(),
    discord_user_id: OWNER_ID,
    root_channels: ["300000000000000001"],
  });
  const ccdm = async (args, options = {}) => {
    const result = await runScript(workspace, "scripts/ccdm", { args, timeoutMs: 20000, ...options });
    return { ...result, stdout: unix(result.stdout), stderr: unix(result.stderr) };
  };

  const help = await ccdm(["--help"]);
  assertOk(help);
  assert.match(help.stdout, /^\s+peer\s/m);
  assert.doesNotMatch(help.stderr, /skipping subcommand/);

  const peerHelp = await ccdm(["peer", "--help"]);
  assertOk(peerHelp);
  for (const verb of ["label", "channel", "add", "remove", "list"]) {
    assert.match(peerHelp.stdout, new RegExp(`^ {4}${verb}(?:\\s|$)`, "m"), `peer --help missing ${verb}`);
  }

  const router = await startRouter(workspace, {
    env: { CCDM_ROUTER_REGISTRY_DEBOUNCE_MS: "20" },
  });

  const before = readRegistry(workspace);
  const labelRes = await afterRouterReload(router, () => ccdm(["peer", "label", "mac"]));
  assertOk(labelRes);
  const channelRes = await afterRouterReload(router, () => ccdm(["peer", "channel", "2345678901"]));
  assertOk(channelRes);
  const addRes = await afterRouterReload(router, () => ccdm(["peer", "add", "win", "1234567890"]));
  assertOk(addRes);

  const after = readRegistry(workspace);
  const expected = structuredClone(before);
  expected.machine = { label: "mac" };
  expected.peer_channel_id = "2345678901";
  expected.peers = { win: { bot_user_id: "1234567890" } };
  assert.deepEqual(after, expected);

  const statusJson = JSON.parse((await runRouterCli(workspace, ["status", "--json"])).stdout);
  assert.equal(statusJson.registry_error, null);
  assert.deepEqual(statusJson.peer, {
    label: "mac",
    channel_id: "2345678901",
    channel_exists: true,
    missing_permissions: [],
    everyone_can_view: false,
    peers: [{ label: "win", bot_user_id: "1234567890", ignored: false }],
    last_catch_up_at: null,
  });
  const statusText = unix((await runRouterCli(workspace, ["status"])).stdout);
  assert.match(statusText, /\npeer: label=mac channel=2345678901 peers=1\n  win bot_user_id=1234567890\n/);
  // Still the single original Router process — no restart.
  assert.equal(router.stdout.split("router ready").length - 1, 1);

  // Repeating each command with the same values changes nothing and exits 0.
  const rawAfter = fs.readFileSync(registryPath(workspace), "utf8");
  assertOk(await ccdm(["peer", "label", "mac"]));
  assertOk(await ccdm(["peer", "channel", "2345678901"]));
  assertOk(await ccdm(["peer", "add", "win", "1234567890"]));
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);
});

test("peer add before label or channel is set exits 1, names what is missing, and leaves the registry unchanged", async () => {
  // Neither label nor channel set.
  const neither = cliWorkspace();
  const rawNeither = fs.readFileSync(registryPath(neither.workspace), "utf8");
  const resNeither = await neither.ccdm(["peer", "add", "win", "1234567890"]);
  assertFailed(resNeither, /label/i);
  assert.match(resNeither.stderr, /channel/i);
  assert.equal(fs.readFileSync(registryPath(neither.workspace), "utf8"), rawNeither);

  // Label set, channel missing.
  const noChannel = cliWorkspace({ machine: { label: "mac" } });
  const rawNoChannel = fs.readFileSync(registryPath(noChannel.workspace), "utf8");
  assertFailed(await noChannel.ccdm(["peer", "add", "win", "1234567890"]), /channel/i);
  assert.equal(fs.readFileSync(registryPath(noChannel.workspace), "utf8"), rawNoChannel);

  // Channel set, label missing.
  const noLabel = cliWorkspace({ peer_channel_id: "2345678901" });
  const rawNoLabel = fs.readFileSync(registryPath(noLabel.workspace), "utf8");
  assertFailed(await noLabel.ccdm(["peer", "add", "win", "1234567890"]), /label/i);
  assert.equal(fs.readFileSync(registryPath(noLabel.workspace), "utf8"), rawNoLabel);
});

test("invalid inputs for label, channel, and add exit 1 with ccdm: … and leave the registry unchanged", async () => {
  const { workspace, ccdm } = cliWorkspace({
    machine: { label: "mac", id: "machine-uuid-1" },
    peer_channel_id: "2345678901",
    peers: {
      win: { bot_user_id: "1234567890", link: { host: "win.ts.net" } },
    },
  });
  const rawBefore = fs.readFileSync(registryPath(workspace), "utf8");
  const label33 = "a".repeat(33);

  // Label syntax violations on peer label.
  for (const bad of ["Mac", "mac_1", "mac!", "", label33]) {
    assertFailed(await ccdm(["peer", "label", bad]), /label/i);
  }
  assertFailed(await ccdm(["peer", "label", "--", "-mac"]), /label/i);

  // peer label set to a label a peer already has.
  assertFailed(await ccdm(["peer", "label", "win"]), /peer/i);

  // Label syntax violations on peer add.
  for (const bad of ["Win", "win_1", "win!", "", label33]) {
    assertFailed(await ccdm(["peer", "add", bad, "9876543210"]), /label/i);
  }
  assertFailed(await ccdm(["peer", "add", "--", "-win", "9876543210"]), /label/i);

  // Peer label equal to own label.
  assertFailed(await ccdm(["peer", "add", "mac", "9876543210"]), /label/i);

  // Bot user ID that is not a Discord ID.
  for (const badId of ["", "not-an-id", "not an id", "123abc", "<@1234567890>"]) {
    assertFailed(await ccdm(["peer", "add", "linux", badId]), /discord id/i);
  }

  // Bot user ID already recorded under another label.
  assertFailed(await ccdm(["peer", "add", "linux", "1234567890"]), /win/);

  // Channel ID that is not a Discord ID.
  for (const badCh of ["", "not-an-id", "not an id", "#peer-channel"]) {
    assertFailed(await ccdm(["peer", "channel", badCh]), /discord id/i);
  }

  // Channel ID that is already a project channel or a root channel.
  assertFailed(await ccdm(["peer", "channel", "400000000000000001"]), /project alpha/i);
  assertFailed(await ccdm(["peer", "channel", "300000000000000001"]), /root channel/i);

  // Registry is byte-for-byte unchanged after every refusal.
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBefore);

  // Updating own label and an existing peer preserves extra keys (#261 compatibility).
  assertOk(await ccdm(["peer", "label", "mac-studio"]));
  assertOk(await ccdm(["peer", "add", "win", "9876543210"]));
  const updated = readRegistry(workspace);
  assert.deepEqual(updated.machine, { label: "mac-studio", id: "machine-uuid-1" });
  assert.deepEqual(updated.peers.win, { bot_user_id: "9876543210", link: { host: "win.ts.net" } });
});

test("peer remove removes the peer, prints every Grant and Accept still naming <label>:, and exits 0 for an unknown label", async () => {
  const { workspace, ccdm } = cliWorkspace({
    machine: { label: "mac" },
    peer_channel_id: "2345678901",
    peers: {
      win: { bot_user_id: "1234567890" },
      linux: { bot_user_id: "1234567891" },
    },
    projects: {
      alpha: {
        path: "/tmp/alpha",
        screen_name: "alpha_s",
        channel_id: "400000000000000001",
        type: "claude",
        webhook_id: "500000000000000001",
        agent_message_targets: ["beta", "win:beta-win", "linux:gamma-lin"],
        agent_message_accepts: ["win:ops-win", "linux:gamma-lin"],
      },
      beta: {
        path: "/tmp/beta",
        screen_name: "beta_s",
        channel_id: "400000000000000002",
        type: "codex",
        webhook_id: "500000000000000002",
        agent_message_targets: ["win:api-win"],
        agent_message_accepts: ["win:beta-win"],
      },
    },
  });

  const removed = await ccdm(["peer", "remove", "win"]);
  assertOk(removed);
  assert.match(removed.stdout, /^Stale Agent Message Grants still naming win:$/m);
  assert.match(removed.stdout, /^Stale Agent Message Accepts still naming win:$/m);
  assert.match(removed.stdout, /alpha -> win:beta-win/);
  assert.match(removed.stdout, /beta -> win:api-win/);
  assert.match(removed.stdout, /win:ops-win => alpha/);
  assert.match(removed.stdout, /win:beta-win => beta/);
  assert.doesNotMatch(removed.stdout, /linux:gamma-lin/);

  // Only `win` was removed from peers; Grants and Accepts remain in registry.json as stale entries.
  const afterWin = readRegistry(workspace);
  assert.deepEqual(afterWin.peers, { linux: { bot_user_id: "1234567891" } });
  assert.deepEqual(afterWin.projects.alpha.agent_message_targets, ["beta", "win:beta-win", "linux:gamma-lin"]);
  assert.deepEqual(afterWin.projects.alpha.agent_message_accepts, ["win:ops-win", "linux:gamma-lin"]);
  assert.deepEqual(afterWin.projects.beta.agent_message_targets, ["win:api-win"]);
  assert.deepEqual(afterWin.projects.beta.agent_message_accepts, ["win:beta-win"]);

  // Removing the last peer removes the empty peers object cleanly.
  const removedLinux = await ccdm(["peer", "remove", "linux"]);
  assertOk(removedLinux);
  assert.match(removedLinux.stdout, /^Stale Agent Message Grants still naming linux:$/m);
  assert.match(removedLinux.stdout, /^Stale Agent Message Accepts still naming linux:$/m);
  assert.match(removedLinux.stdout, /alpha -> linux:gamma-lin/);
  assert.match(removedLinux.stdout, /linux:gamma-lin => alpha/);
  assert.equal("peers" in readRegistry(workspace), false);

  // Removing an unknown label exits 0, says nothing to remove, and leaves the file untouched.
  const rawAfter = fs.readFileSync(registryPath(workspace), "utf8");
  const unknown = await ccdm(["peer", "remove", "win"]);
  assertOk(unknown);
  assert.match(unknown.stdout, /nothing to remove/i);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawAfter);
});

test("peer list and peer list --json show own label, channel, and peers, and handle an empty setup", async () => {
  const empty = cliWorkspace();
  const emptyText = await empty.ccdm(["peer", "list"]);
  assertOk(emptyText);
  assert.equal(emptyText.stderr, "");
  assert.match(emptyText.stdout, /label:/i);
  assert.match(emptyText.stdout, /channel:/i);
  assert.match(emptyText.stdout, /peers:/i);

  const emptyJson = await empty.ccdm(["peer", "list", "--json"]);
  assertOk(emptyJson);
  assert.deepEqual(JSON.parse(emptyJson.stdout), {
    label: null,
    channel_id: null,
    peers: [],
  });

  const populated = cliWorkspace({
    machine: { label: "mac" },
    peer_channel_id: "2345678901",
    peers: {
      win: { bot_user_id: "1234567890" },
      linux: { bot_user_id: "1234567891" },
    },
  });

  const text = await populated.ccdm(["peer", "list"]);
  assertOk(text);
  assert.match(text.stdout, /label:\s*mac/i);
  assert.match(text.stdout, /channel:\s*2345678901/i);
  assert.match(text.stdout, /win\b.*1234567890/);
  assert.match(text.stdout, /linux\b.*1234567891/);

  const json = await populated.ccdm(["peer", "list", "--json"]);
  assertOk(json);
  assert.deepEqual(JSON.parse(json.stdout), {
    label: "mac",
    channel_id: "2345678901",
    peers: [
      { label: "win", bot_user_id: "1234567890" },
      { label: "linux", bot_user_id: "1234567891" },
    ],
  });
});

test("while another writer holds the registry lock, a peer write reports the lock and changes nothing; concurrent writes both land", async () => {
  const { workspace, ccdm } = cliWorkspace();
  const lock = `${registryPath(workspace)}.lock`;
  const rawBefore = fs.readFileSync(registryPath(workspace), "utf8");

  // Live lock held by this test process -> refused with lock message, registry and lock untouched.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), `${process.pid}\n`);
  try {
    const refused = await ccdm(["peer", "label", "mac"], {
      env: { CCDM_REGISTRY_LOCK_TIMEOUT_MS: "200" },
    });
    assertFailed(refused, new RegExp(`registry\\.json is locked \\(held by pid ${process.pid}\\)`));
    assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBefore);
    assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8"), `${process.pid}\n`);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }

  // Two concurrent peer writes (label + channel) both land under the shared registry lock.
  const hold = path.join(workspace.tmpRoot, "registry-hold");
  const env = { CCDM_TEST_REGISTRY_HOLD: hold };
  fs.writeFileSync(`${hold}.armed`, "");

  const first = ccdm(["peer", "label", "mac"], { env });
  await waitFor(() => fs.existsSync(`${hold}.waiting`), () => "first peer write to pause holding the lock", 15000);

  const second = ccdm(["peer", "channel", "2345678901"], { env });
  await waitFor(() => fs.existsSync(`${hold}.blocked`), () => "second peer write to wait on the lock", 15000);

  fs.writeFileSync(`${hold}.release`, "");
  const [firstRes, secondRes] = await Promise.all([first, second]);
  assertOk(firstRes);
  assertOk(secondRes);

  const registry = readRegistry(workspace);
  assert.deepEqual(registry.machine, { label: "mac" });
  assert.equal(registry.peer_channel_id, "2345678901");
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

test("scripts/ccdm peer works through both scripts/ccdm (Git Bash) and scripts\\ccdm.cmd (cmd and PowerShell) on Windows", onlyWindows, async () => {
  const { workspace } = cliWorkspace();
  const env = { ...workspace.env, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  const bash = gitBashTool("bash");

  const labelBash = await runWin(bash, ["-c", "scripts/ccdm peer label win"], { cwd: workspace.repoDir, env });
  assertOk(labelBash);

  const channelCmd = await runWin(process.env.ComSpec, ["/d", "/s", "/c", "\"scripts\\ccdm.cmd peer channel 2345678901\""], {
    cwd: workspace.repoDir, env, windowsVerbatimArguments: true,
  });
  assertOk(channelCmd);

  const where = path.join(process.env.SystemRoot, "System32", "where.exe");
  const foundPwsh = spawnSync(where, ["pwsh.exe"], { encoding: "utf8", windowsHide: true });
  const ps = foundPwsh.status === 0
    ? foundPwsh.stdout.split(/\r?\n/).filter(Boolean)[0]
    : path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

  const addPs = await runWin(ps, ["-NoProfile", "-NonInteractive", "-Command", "scripts\\ccdm.cmd peer add mac 1234567890"], {
    cwd: workspace.repoDir, env,
  });
  assertOk(addPs);

  const listCmd = await runWin(process.env.ComSpec, ["/d", "/s", "/c", "\"scripts\\ccdm.cmd peer list --json\""], {
    cwd: workspace.repoDir, env, windowsVerbatimArguments: true,
  });
  assertOk(listCmd);
  assert.deepEqual(JSON.parse(listCmd.stdout), {
    label: "win",
    channel_id: "2345678901",
    peers: [{ label: "mac", bot_user_id: "1234567890" }],
  });
});

test("on a legacy Windows label, peer add and peer channel refuse naming scripts/ccdm peer label <label>, peer list works, and peer label upgrades in place", async () => {
  for (const legacyLabel of ["Windows", "Studio PC"]) {
    const { workspace, ccdm } = cliWorkspace({
      machine: { id: "win", label: legacyLabel },
    });
    const rawBefore = fs.readFileSync(registryPath(workspace), "utf8");

    const addRefused = await ccdm(["peer", "add", "mac", "1234567890"]);
    assertFailed(addRefused, /scripts\/ccdm peer label <label>/);
    const channelRefused = await ccdm(["peer", "channel", "2345678901"]);
    assertFailed(channelRefused, /scripts\/ccdm peer label <label>/);
    assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBefore);

    const listText = await ccdm(["peer", "list"]);
    assertOk(listText);
    assert.match(listText.stdout, /^label: none$/m);
    assert.match(listText.stdout, /scripts\/ccdm peer label <label>/);
    const listJson = await ccdm(["peer", "list", "--json"]);
    assertOk(listJson);
    assert.deepEqual(JSON.parse(listJson.stdout), {
      label: null,
      legacy_label: legacyLabel,
      channel_id: null,
      peers: [],
    });

    // peer label upgrades the legacy label in place while preserving machine.id.
    assertOk(await ccdm(["peer", "label", "win"]));
    assert.deepEqual(readRegistry(workspace).machine, { id: "win", label: "win" });

    // Once upgraded, peer channel and peer add succeed.
    assertOk(await ccdm(["peer", "channel", "2345678901"]));
    assertOk(await ccdm(["peer", "add", "mac", "1234567890"]));
    assert.equal(readRegistry(workspace).peer_channel_id, "2345678901");
    assert.deepEqual(readRegistry(workspace).peers, { mac: { bot_user_id: "1234567890" } });
  }
});

test("on a registry with no machine object, peer channel refuses naming peer label and succeeds after peer label", async () => {
  const { workspace, ccdm } = cliWorkspace();
  assert.equal("machine" in readRegistry(workspace), false);
  const rawBefore = fs.readFileSync(registryPath(workspace), "utf8");

  const channelRefused = await ccdm(["peer", "channel", "2345678901"]);
  assertFailed(channelRefused, /machine label is not set; run `scripts\/ccdm peer label <label>` first/);
  assert.equal(fs.readFileSync(registryPath(workspace), "utf8"), rawBefore);

  assertOk(await ccdm(["peer", "label", "mac"]));
  assertOk(await ccdm(["peer", "channel", "2345678901"]));
  assert.deepEqual(readRegistry(workspace).machine, { label: "mac" });
  assert.equal(readRegistry(workspace).peer_channel_id, "2345678901");
});

test("peer list and peer list --json refuse machine: null with machine must be an object while succeeding without a machine key", async () => {
  const withNull = cliWorkspace({ machine: null });
  assert.equal("machine" in readRegistry(withNull.workspace), true);
  assert.equal(readRegistry(withNull.workspace).machine, null);
  const textNull = await withNull.ccdm(["peer", "list"]);
  assertFailed(textNull, /machine must be an object/);
  const jsonNull = await withNull.ccdm(["peer", "list", "--json"]);
  assertFailed(jsonNull, /machine must be an object/);

  const withoutKey = cliWorkspace();
  assert.equal("machine" in readRegistry(withoutKey.workspace), false);
  const textMissing = await withoutKey.ccdm(["peer", "list"]);
  assertOk(textMissing);
  assert.match(textMissing.stdout, /^label: none$/m);
  const jsonMissing = await withoutKey.ccdm(["peer", "list", "--json"]);
  assertOk(jsonMissing);
  assert.deepEqual(JSON.parse(jsonMissing.stdout), {
    label: null,
    channel_id: null,
    peers: [],
  });
});
