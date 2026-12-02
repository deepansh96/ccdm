import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { PYTHON, assertPrivate } from "./support/platform.js";
import { runScript } from "./support/runner.js";
import {
  createRouterWorkspace,
  routerEnv,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
} from "./support/router.js";
import { startFakeHost } from "./support/session-fixture.js";
import { updateState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

test.afterEach(async () => {
  await cleanup();
});

const WIN = process.platform === "win32";
const fakeHosts = new WeakMap();

function rootWorkspace() {
  return createRouterWorkspace({
    ...routerRegistry(),
    root_channels: ["root-channel"],
  });
}

async function launcherEnv(workspace) {
  if (!WIN) return {};
  if (!fakeHosts.has(workspace)) {
    fakeHosts.set(workspace, await startFakeHost(workspace, { env: routerEnv(workspace) }));
  }
  return fakeHosts.get(workspace).env;
}

function watchdogStateDir(workspace) {
  return path.join(workspace.tmpDir, "root-watchdog-state");
}

async function runWatchdog(workspace, args, extraEnv = {}) {
  const hostEnv = await launcherEnv(workspace);
  const env = routerEnv(workspace, {
    ...hostEnv,
    CCDM_ROOT_WATCHDOG_STATE_DIR: watchdogStateDir(workspace),
    ...extraEnv,
  });
  const result = await runScript(workspace, "scripts/ccdm", {
    args: ["root-watchdog", ...args],
    env,
    timeoutMs: 30000,
  });
  let json = null;
  if (args.includes("--json") && result.stdout.trim()) {
    json = JSON.parse(result.stdout.trim());
  }
  return { ...result, json };
}

function editRegistry(workspace, edit) {
  const file = path.join(workspace.repoDir, "registry.json");
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  edit(registry);
  fs.writeFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
}

test("check skips when Router is down, dry-run is read-only, and real check restarts root Claude once", async () => {
  const workspace = rootWorkspace();
  const stateDir = watchdogStateDir(workspace);

  // Router not started yet: watchdog skips without restarting or failing.
  const down = await runWatchdog(workspace, ["check", "--json"]);
  assert.equal(down.exitCode, 0, down.stderr || down.stdout);
  assert.equal(down.json.action, "router_unavailable");
  assert.equal(down.json.restarted, false);
  assert.equal(fs.existsSync(path.join(stateDir, "state.json")), false);

  await routerWithWebhooks(workspace, ["demo"]);

  // Dry-run sees root disconnected and reports would_restart without mutating state.
  const dry = await runWatchdog(workspace, ["check", "--dry-run", "--json"]);
  assert.equal(dry.exitCode, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.action, "would_restart");
  assert.equal(dry.json.restarted, false);
  assert.equal(dry.json.dry_run, true);
  assert.equal(fs.existsSync(path.join(stateDir, "state.json")), false);

  // Real check starts root Claude and waits for Router hello.
  const restarted = await runWatchdog(workspace, ["check", "--cooldown", "60", "--json"]);
  assert.equal(restarted.exitCode, 0, restarted.stderr || restarted.stdout);
  assert.equal(restarted.json.action, "restarted");
  assert.equal(restarted.json.restarted, true);
  assert.equal(restarted.json.root_connected, true);
  assertPrivate(stateDir);
  assertPrivate(path.join(stateDir, "state.json"));

  const routerStatus = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(routerStatus.exitCode, 0, routerStatus.stderr);
  const sessions = JSON.parse(routerStatus.stdout).sessions;
  assert.ok(sessions.some((s) => s.role === "root"), "root should be connected to Router");

  // Next check sees root already connected and does nothing.
  const steady = await runWatchdog(workspace, ["check", "--cooldown", "60", "--json"]);
  assert.equal(steady.exitCode, 0, steady.stderr || steady.stdout);
  assert.equal(steady.json.action, "root_connected");
  assert.equal(steady.json.restarted, false);

  // Status reports healthy root and cleared backoff.
  const status = await runWatchdog(workspace, ["status", "--json"]);
  assert.equal(status.exitCode, 0, status.stderr || status.stdout);
  assert.equal(status.json.enabled, true);
  assert.equal(status.json.disabled, false);
  assert.equal(status.json.router_reachable, true);
  assert.equal(status.json.gateway_ready, true);
  assert.equal(status.json.root_connected, true);
  assert.equal(status.json.consecutive_failures, 0);
  assert.equal(status.json.cooling_down, false);
  assert.ok(status.json.last_restart_at);
});

test("check enforces cooldown and exponential backoff on failure, then resets when root recovers", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);

  // Prevent Claude from showing the development-channel prompt so `restart-root` fails quickly.
  updateState(workspace.stateDir, (state) => {
    state.fixtures.tmux.devChannelPrompt = "never";
  });

  const t0 = 1700000000;
  const failEnv = (nowEpoch) => ({
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(nowEpoch),
    CCDM_CLAUDE_LAUNCH_TIMEOUT_S: "0.5",
  });

  // Attempt 1 fails -> backoff 60s.
  const fail1 = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0));
  assert.equal(fail1.exitCode, 1, fail1.stderr || fail1.stdout);
  assert.equal(fail1.json.action, "restart_failed");
  assert.equal(fail1.json.consecutive_failures, 1);
  assert.equal(fail1.json.backoff_seconds, 60);

  // 30s later -> still cooling down, does not retry.
  const cool1 = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 30));
  assert.equal(cool1.exitCode, 0, cool1.stderr || cool1.stdout);
  assert.equal(cool1.json.action, "cooling_down");
  assert.equal(cool1.json.retry_in_seconds, 30);

  // 61s later -> Attempt 2 fails -> backoff doubles to 120s.
  const fail2 = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 61));
  assert.equal(fail2.exitCode, 1, fail2.stderr || fail2.stdout);
  assert.equal(fail2.json.action, "restart_failed");
  assert.equal(fail2.json.consecutive_failures, 2);
  assert.equal(fail2.json.backoff_seconds, 120);

  // 100s after attempt 2 -> still cooling down inside 120s window.
  const cool2 = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 161));
  assert.equal(cool2.exitCode, 0, cool2.stderr || cool2.stdout);
  assert.equal(cool2.json.action, "cooling_down");
  assert.equal(cool2.json.retry_in_seconds, 20);

  // Past 120s -> Attempt 3 fails -> backoff capped at max-backoff (180s, not 240s).
  const fail3 = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 182));
  assert.equal(fail3.exitCode, 1, fail3.stderr || fail3.stdout);
  assert.equal(fail3.json.action, "restart_failed");
  assert.equal(fail3.json.consecutive_failures, 3);
  assert.equal(fail3.json.backoff_seconds, 180);

  // Restore Claude launch and verify watchdog restarts root and resets backoff.
  updateState(workspace.stateDir, (state) => {
    delete state.fixtures.tmux.devChannelPrompt;
  });
  const recovered = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 400),
  });
  assert.equal(recovered.exitCode, 0, recovered.stderr || recovered.stdout);
  assert.equal(recovered.json.action, "restarted");
  assert.equal(recovered.json.consecutive_failures, 0);

  // Confirm next steady-state check sees root connected and clears cooldown window.
  const steady = await runWatchdog(workspace, ["check", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 410),
  });
  assert.equal(steady.exitCode, 0, steady.stderr || steady.stdout);
  assert.equal(steady.json.action, "root_connected");
  assert.equal(steady.json.backoff_reset, true);

  const status = await runWatchdog(workspace, ["status", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 410),
  });
  assert.equal(status.json.consecutive_failures, 0);
  assert.equal(status.json.cooling_down, false);
  assert.equal(status.json.last_error, null);
});

test("disable pauses automatic restarts and enable resumes them", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);

  const disabled = await runWatchdog(workspace, ["disable", "--json"]);
  assert.equal(disabled.exitCode, 0, disabled.stderr || disabled.stdout);
  assert.equal(disabled.json.disabled, true);
  assert.equal(disabled.json.enabled, false);

  const skipped = await runWatchdog(workspace, ["check", "--json"]);
  assert.equal(skipped.exitCode, 0, skipped.stderr || skipped.stdout);
  assert.equal(skipped.json.action, "disabled");
  assert.equal(skipped.json.restarted, false);

  const routerStatus = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(JSON.parse(routerStatus.stdout).sessions.some((s) => s.role === "root"), false);

  const enabled = await runWatchdog(workspace, ["enable", "--json"]);
  assert.equal(enabled.exitCode, 0, enabled.stderr || enabled.stdout);
  assert.equal(enabled.json.disabled, false);
  assert.equal(enabled.json.enabled, true);

  const dry = await runWatchdog(workspace, ["check", "--dry-run", "--json"]);
  assert.equal(dry.exitCode, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.action, "would_restart");
});

test("concurrent check exits cleanly when the single-instance lock is held", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);
  const stateDir = watchdogStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(stateDir, "watchdog.lock");

  // Hold the cross-platform file lock in a helper Python process.
  const holderScript = [
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(path.join(workspace.repoDir, "scripts"))})`,
    "from ccdmlib.platform import filelock",
    `handle = open(${JSON.stringify(lockFile)}, 'a+b')`,
    "assert filelock.try_lock(handle), 'expected lock'",
    "print('LOCKED', flush=True)",
    "sys.stdin.read()",
    "filelock.unlock(handle)",
    "handle.close()",
  ].join("\n");

  const holder = spawn(PYTHON, ["-c", holderScript], { stdio: ["pipe", "pipe", "pipe"] });
  registerTeardownCallback(() => {
    try { holder.kill(); } catch {}
  });

  await new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    holder.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (out.includes("LOCKED")) resolve();
    });
    holder.stderr.on("data", (chunk) => { err += chunk.toString("utf8"); });
    holder.on("exit", (code) => {
      if (!out.includes("LOCKED")) reject(new Error(`lock holder exited ${code}: ${err}`));
    });
  });

  try {
    const contested = await runWatchdog(workspace, ["check", "--json"]);
    assert.equal(contested.exitCode, 0, contested.stderr || contested.stdout);
    assert.equal(contested.json.action, "locked");
    assert.equal(contested.json.restarted, false);
  } finally {
    holder.stdin.end();
    await new Promise((resolve) => holder.once("close", resolve));
  }
});

test("preflight is read-only and blocks when Router is down or registry lacks owner", async () => {
  const workspace = rootWorkspace();
  const stateDir = watchdogStateDir(workspace);

  const down = await runWatchdog(workspace, ["preflight", "--json"]);
  assert.equal(down.exitCode, 2, down.stderr || down.stdout);
  assert.equal(down.json.status, "blocked");
  assert.ok(down.json.blockers.some((b) => /Router is not reachable/.test(b)));
  assert.equal(fs.existsSync(stateDir), false, "preflight must not create state_dir");

  await routerWithWebhooks(workspace, ["demo"]);

  const ok = await runWatchdog(workspace, ["preflight", "--json"]);
  assert.equal(ok.exitCode, 0, ok.stderr || ok.stdout);
  assert.equal(ok.json.status, "ok");
  assert.deepEqual(ok.json.blockers, []);
  assert.equal(fs.existsSync(stateDir), false, "preflight must stay read-only");

  editRegistry(workspace, (reg) => { delete reg.discord_user_id; });
  const noOwner = await runWatchdog(workspace, ["preflight", "--json"]);
  assert.equal(noOwner.exitCode, 2, noOwner.stderr || noOwner.stdout);
  assert.equal(noOwner.json.status, "blocked");
  assert.ok(noOwner.json.blockers.some((b) => /discord_user_id/.test(b)));
});
