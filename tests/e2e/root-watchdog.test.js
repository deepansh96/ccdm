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
  waitFor,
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

test("check skips when Router is down, respects grace period, dry-run is read-only, and real check restarts root Claude once", async () => {
  const workspace = rootWorkspace();
  const stateDir = watchdogStateDir(workspace);
  const t0 = 1700000000;

  // Router not started yet: watchdog skips without restarting or failing.
  const down = await runWatchdog(workspace, ["check", "--json"], { CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0) });
  assert.equal(down.exitCode, 0, down.stderr || down.stdout);
  assert.equal(down.json.action, "router_unavailable");
  assert.equal(down.json.restarted, false);
  assert.equal(fs.existsSync(path.join(stateDir, "state.json")), false);

  await routerWithWebhooks(workspace, ["demo"]);

  // Dry-run with --grace-period 0 sees root disconnected and reports would_restart without mutating state.
  const dry = await runWatchdog(workspace, ["check", "--grace-period", "0", "--dry-run", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0),
  });
  assert.equal(dry.exitCode, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.action, "would_restart");
  assert.equal(dry.json.restarted, false);
  assert.equal(dry.json.dry_run, true);
  assert.equal(fs.existsSync(path.join(stateDir, "state.json")), false);

  // First real tick with default grace period (90s) records disconnected_since without restarting.
  const grace1 = await runWatchdog(workspace, ["check", "--grace-period", "90", "--cooldown", "60", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0),
  });
  assert.equal(grace1.exitCode, 0, grace1.stderr || grace1.stdout);
  assert.equal(grace1.json.action, "grace_period");
  assert.equal(grace1.json.restarted, false);
  assert.equal(grace1.json.grace_remaining_seconds, 90);

  // Mid-grace tick (45s later) still does not restart a briefly reconnecting root.
  const grace2 = await runWatchdog(workspace, ["check", "--grace-period", "90", "--cooldown", "60", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 45),
  });
  assert.equal(grace2.exitCode, 0, grace2.stderr || grace2.stdout);
  assert.equal(grace2.json.action, "grace_period");
  assert.equal(grace2.json.grace_remaining_seconds, 45);

  // Past grace period (91s later): starts root Claude and waits for Router hello.
  const restarted = await runWatchdog(workspace, ["check", "--grace-period", "90", "--cooldown", "60", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 91),
  });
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

  // Next check in text mode stays quiet when root is connected (no log spam).
  const quietText = await runWatchdog(workspace, ["check", "--grace-period", "90", "--cooldown", "60"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 120),
  });
  assert.equal(quietText.exitCode, 0, quietText.stderr || quietText.stdout);
  assert.equal(quietText.stdout, "");

  // Status reports healthy root, cooldown still active at t0+120, and cleared after stability window.
  const status = await runWatchdog(workspace, ["status", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 200),
  });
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

test("check enforces cooldown and exponential backoff on failure and flapping, then resets once stable", async () => {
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
  const fail1 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0));
  assert.equal(fail1.exitCode, 1, fail1.stderr || fail1.stdout);
  assert.equal(fail1.json.action, "restart_failed");
  assert.equal(fail1.json.consecutive_failures, 1);
  assert.equal(fail1.json.backoff_seconds, 60);

  // 30s later -> still cooling down, does not retry.
  const cool1 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 30));
  assert.equal(cool1.exitCode, 0, cool1.stderr || cool1.stdout);
  assert.equal(cool1.json.action, "cooling_down");
  assert.equal(cool1.json.retry_in_seconds, 30);

  // 61s later -> Attempt 2 fails -> backoff doubles to 120s.
  const fail2 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 61));
  assert.equal(fail2.exitCode, 1, fail2.stderr || fail2.stdout);
  assert.equal(fail2.json.action, "restart_failed");
  assert.equal(fail2.json.consecutive_failures, 2);
  assert.equal(fail2.json.backoff_seconds, 120);

  // 100s after attempt 2 -> still cooling down inside 120s window.
  const cool2 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 161));
  assert.equal(cool2.exitCode, 0, cool2.stderr || cool2.stdout);
  assert.equal(cool2.json.action, "cooling_down");
  assert.equal(cool2.json.retry_in_seconds, 20);

  // Past 120s -> Attempt 3 fails -> backoff capped at max-backoff (180s, not 240s).
  const fail3 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], failEnv(t0 + 182));
  assert.equal(fail3.exitCode, 1, fail3.stderr || fail3.stdout);
  assert.equal(fail3.json.action, "restart_failed");
  assert.equal(fail3.json.consecutive_failures, 3);
  assert.equal(fail3.json.backoff_seconds, 180);

  // Restore Claude launch: restart 1 succeeds (cooldown 60s).
  updateState(workspace.stateDir, (state) => {
    delete state.fixtures.tmux.devChannelPrompt;
  });
  const recovered1 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 400),
  });
  assert.equal(recovered1.exitCode, 0, recovered1.stderr || recovered1.stdout);
  assert.equal(recovered1.json.action, "restarted");
  assert.equal(recovered1.json.consecutive_failures, 0);
  assert.equal(recovered1.json.recent_restarts_count, 1);
  assert.equal(recovered1.json.cooldown_seconds, 60);

  // A connected tick inside the cooldown window must NOT wipe the cooldown (prevents flapping bypass).
  const briefConnected = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 420),
  });
  assert.equal(briefConnected.exitCode, 0, briefConnected.stderr || briefConnected.stdout);
  assert.equal(briefConnected.json.action, "root_connected");

  const statusStillCooling = await runWatchdog(workspace, ["status", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 420),
  });
  assert.equal(statusStillCooling.json.cooling_down, true);

  // Simulate root dying right after connecting by rotating/removing its Router key.
  const rootKeyFile = path.join(workspace.routerStateDir, "keys", ".root.key");
  fs.rmSync(rootKeyFile, { force: true });
  await waitFor(
    async () => {
      const st = await runRouterCli(workspace, ["status", "--json"]);
      return st.exitCode === 0 && !JSON.parse(st.stdout).sessions.some((s) => s.role === "root");
    },
    () => "root session disconnect after key removal",
    10000,
  );

  // At t0+430 (only 30s after restart 1), watchdog still honors cooldown despite briefConnected.
  const flapCool = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 430),
  });
  assert.equal(flapCool.exitCode, 0, flapCool.stderr || flapCool.stdout);
  assert.equal(flapCool.json.action, "cooling_down");

  // At t0+470 (past 60s cooldown), restart 2 succeeds and grows flap cooldown to 120s.
  const recovered2 = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 470),
  });
  assert.equal(recovered2.exitCode, 0, recovered2.stderr || recovered2.stdout);
  assert.equal(recovered2.json.action, "restarted");
  assert.equal(recovered2.json.recent_restarts_count, 2);
  assert.equal(recovered2.json.cooldown_seconds, 120);

  // Once root stays connected past the stability window (t0+600), flap history and cooldown clear.
  const stable = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 600),
  });
  assert.equal(stable.exitCode, 0, stable.stderr || stable.stdout);
  assert.equal(stable.json.action, "root_connected");
  assert.equal(stable.json.backoff_reset, true);

  const statusClean = await runWatchdog(workspace, ["status", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0 + 600),
  });
  assert.equal(statusClean.json.consecutive_failures, 0);
  assert.equal(statusClean.json.recent_restarts_count, 0);
  assert.equal(statusClean.json.cooling_down, false);
  assert.equal(statusClean.json.last_error, null);
});

test("corrupt state.json, backwards clock, and invalid NOW_EPOCH recover cleanly without crashing", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);
  const stateDir = watchdogStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  // Plant corrupt fields + a far-future next_eligible_epoch simulating a 30-day backwards clock jump.
  const t0 = 1700000000;
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    JSON.stringify({
      consecutive_failures: "oops",
      next_eligible_epoch: t0 + 30 * 86400,
      disconnected_since_epoch: t0 + 5000,
      recent_restarts: ["bad", true, 1e30],
    }),
    { mode: 0o600 },
  );

  // Status handles corrupt state cleanly without ValueError/OverflowError.
  const status = await runWatchdog(workspace, ["status", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: "inf",
  });
  assert.equal(status.exitCode, 0, status.stderr || status.stdout);
  assert.equal(status.json.consecutive_failures, 0);
  assert.equal(status.json.cooling_down, false);

  // Check with backwards clock treats far-future next_eligible_epoch as expired (does not stall 30 days).
  const dry = await runWatchdog(workspace, ["check", "--grace-period", "0", "--cooldown", "60", "--max-backoff", "180", "--dry-run", "--json"], {
    CCDM_ROOT_WATCHDOG_NOW_EPOCH: String(t0),
  });
  assert.equal(dry.exitCode, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.action, "would_restart");
});

test("disable pauses automatic restarts and enable resumes them", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);

  const disabled = await runWatchdog(workspace, ["disable", "--json"]);
  assert.equal(disabled.exitCode, 0, disabled.stderr || disabled.stdout);
  assert.equal(disabled.json.disabled, true);
  assert.equal(disabled.json.enabled, false);

  const skipped = await runWatchdog(workspace, ["check", "--grace-period", "0", "--json"]);
  assert.equal(skipped.exitCode, 0, skipped.stderr || skipped.stdout);
  assert.equal(skipped.json.action, "disabled");
  assert.equal(skipped.json.restarted, false);

  const routerStatus = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(JSON.parse(routerStatus.stdout).sessions.some((s) => s.role === "root"), false);

  const enabled = await runWatchdog(workspace, ["enable", "--json"]);
  assert.equal(enabled.exitCode, 0, enabled.stderr || enabled.stdout);
  assert.equal(enabled.json.disabled, false);
  assert.equal(enabled.json.enabled, true);

  const dry = await runWatchdog(workspace, ["check", "--grace-period", "0", "--dry-run", "--json"]);
  assert.equal(dry.exitCode, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.action, "would_restart");
});

test("concurrent check exits cleanly when the single-instance lock is held", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);
  const stateDir = watchdogStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(stateDir, "watchdog.lock");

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
    const contested = await runWatchdog(workspace, ["check", "--grace-period", "0", "--json"]);
    assert.equal(contested.exitCode, 0, contested.stderr || contested.stdout);
    assert.equal(contested.json.action, "locked");
    assert.equal(contested.json.restarted, false);
  } finally {
    holder.stdin.end();
    await new Promise((resolve) => holder.once("close", resolve));
  }
});

test("preflight and verbs reject invalid state paths (file, relative) and missing Router or owner", async () => {
  const workspace = rootWorkspace();
  const stateDir = watchdogStateDir(workspace);

  const down = await runWatchdog(workspace, ["preflight", "--json"]);
  assert.equal(down.exitCode, 2, down.stderr || down.stdout);
  assert.equal(down.json.status, "blocked");
  assert.ok(down.json.blockers.some((b) => /Router is not reachable/.test(b)));
  assert.equal(fs.existsSync(stateDir), false, "preflight must not create state_dir");

  // Relative --state-dir refused cleanly.
  const rel = await runWatchdog(workspace, ["check", "--state-dir", "relative/path"]);
  assert.equal(rel.exitCode, 2, rel.stderr || rel.stdout);
  assert.match(rel.stderr, /must be an absolute path/);

  // Regular file as state_dir refused cleanly across preflight, check, disable, enable.
  const filePath = path.join(workspace.tmpDir, "not-a-dir");
  fs.writeFileSync(filePath, "hello");
  for (const verb of ["preflight", "check", "disable", "enable"]) {
    const res = await runWatchdog(workspace, [verb, "--state-dir", filePath]);
    assert.equal(res.exitCode, 2, `${verb}: ${res.stderr || res.stdout}`);
    assert.match(res.stderr, /not a directory/, verb);
  }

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
