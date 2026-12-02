import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import nodeTest from "node:test";

import { startFakeCodexServer } from "./support/bridge.js";
import { PYTHON, assertPrivate, suiteTest } from "./support/platform.js";
import {
  createRouterWorkspace,
  routerEnv,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
} from "./support/router.js";
import { runScript } from "./support/runner.js";
import { readState, updateState } from "./support/state.js";
import { cleanup } from "./support/teardown.js";

const test = suiteTest(nodeTest, import.meta.url);

test.afterEach(async () => {
  await cleanup();
});

const LABEL = "com.ccdm.root-watchdog";
const INSTALLER = "scripts/install-root-watchdog.sh";
const plistPath = (workspace) => path.join(workspace.homeDir, "Library", "LaunchAgents", `${LABEL}.plist`);
const watchdogStateDir = (workspace) => path.join(workspace.homeDir, ".local", "state", "ccdm", "root-watchdog");

function rootWorkspace() {
  const workspace = createRouterWorkspace({
    ...routerRegistry(),
    root_channels: ["root-channel", "other-channel"],
  });
  fs.mkdirSync(path.join(workspace.homeDir, ".codex"), { recursive: true });
  return workspace;
}

function operations(workspace) {
  return readState(workspace.stateDir).fixtures.launchctl.invocations.map(({ operation }) => operation);
}

function renderedAgent(workspace) {
  const parsed = spawnSync(
    PYTHON,
    ["-c", "import json,plistlib,sys; print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))))", plistPath(workspace)],
    { encoding: "utf8" },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  return JSON.parse(parsed.stdout);
}

function install(workspace, args = [], extraEnv = {}) {
  return runScript(workspace, INSTALLER, {
    args,
    env: routerEnv(workspace, extraEnv),
    timeoutMs: 20000,
  });
}

test("installer renders a secret-free Claude root watchdog LaunchAgent and loads it", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);

  const result = await install(workspace, ["--interval", "45", "--cooldown", "90", "--max-backoff", "600"], {
    DISCORD_BOT_TOKEN: "should-never-appear-in-plist",
    OPENAI_API_KEY: "should-never-appear-either",
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /LaunchAgent 'com\.ccdm\.root-watchdog' loaded/);
  assert.deepEqual(operations(workspace), ["list", "unload", "load", "list"]);
  assert.deepEqual(readState(workspace.stateDir).fixtures.launchctl.loaded, [LABEL]);

  const rawPlist = fs.readFileSync(plistPath(workspace), "utf8");
  for (const text of [rawPlist, result.stdout, result.stderr]) {
    assert.doesNotMatch(text, /should-never-appear|DISCORD_BOT_TOKEN|OPENAI_API_KEY|root-bot-token/);
  }

  const repo = fs.realpathSync(workspace.repoDir);
  const stateDir = watchdogStateDir(workspace);
  const agent = renderedAgent(workspace);
  assert.equal(agent.Label, LABEL);
  assert.equal(agent.WorkingDirectory, repo);
  assert.equal(agent.RunAtLoad, true);
  assert.equal(agent.StartInterval, 45);
  assert.equal(agent.Umask, 63);
  assert.deepEqual(agent.ProgramArguments.slice(1), [
    path.join(repo, "scripts", "ccdm.py"),
    "root-watchdog",
    "check",
    "--provider",
    "claude",
    "--cooldown",
    "90",
    "--max-backoff",
    "600",
    "--state-dir",
    stateDir,
  ]);
  assert.deepEqual(Object.keys(agent.EnvironmentVariables).sort(), [
    "CCDM_ROOT_WATCHDOG_STATE_DIR",
    "CCDM_ROUTER_NODE",
    "CCDM_ROUTER_STATE_DIR",
    "PATH",
  ]);
  assert.equal(agent.StandardOutPath, path.join(stateDir, "watchdog.log"));
  assert.equal(agent.StandardErrorPath, path.join(stateDir, "watchdog.err"));

  assertPrivate(stateDir);
  assertPrivate(path.join(stateDir, "watchdog.log"));
  assertPrivate(path.join(stateDir, "watchdog.err"));
});

test("installer configures --provider codex with --channel and ROOT_CODEX_HOME, and check recovers root Codex", async () => {
  const workspace = rootWorkspace();
  const codex = await startFakeCodexServer(workspace);
  await routerWithWebhooks(workspace, ["demo"]);
  const customHome = path.join(workspace.tmpDir, "codex-root-home");
  fs.mkdirSync(customHome, { recursive: true, mode: 0o700 });

  const result = await install(workspace, ["--provider", "codex", "--channel", "root-channel"], {
    ROOT_CODEX_HOME: customHome,
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);

  const agent = renderedAgent(workspace);
  assert.ok(agent.ProgramArguments.includes("--provider"));
  assert.ok(agent.ProgramArguments.includes("codex"));
  assert.ok(agent.ProgramArguments.includes("--channel"));
  assert.ok(agent.ProgramArguments.includes("root-channel"));
  assert.equal(agent.EnvironmentVariables.ROOT_CODEX_HOME, customHome);

  // Run the watchdog check for Codex root and confirm root connects to the Router.
  const check = await runScript(workspace, "scripts/ccdm", {
    args: [
      "root-watchdog",
      "check",
      "--provider",
      "codex",
      "--channel",
      "root-channel",
      "--state-dir",
      watchdogStateDir(workspace),
      "--json",
    ],
    env: routerEnv(workspace, {
      ROOT_CODEX_HOME: customHome,
      ROOT_CODEX_WS_PORT: String(codex.port),
    }),
    timeoutMs: 30000,
  });
  assert.equal(check.exitCode, 0, check.stderr || check.stdout);
  const parsed = JSON.parse(check.stdout.trim());
  assert.equal(parsed.action, "restarted");
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.channel, "root-channel");

  const routerStatus = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(routerStatus.exitCode, 0, routerStatus.stderr);
  assert.ok(JSON.parse(routerStatus.stdout).sessions.some((s) => s.role === "root"));
});

test("a failing preflight or invalid options refuse installation and touch nothing", async () => {
  const cases = [
    { name: "Router down", start: false, args: [], expected: /the Router is not reachable/ },
    { name: "channel with claude", start: true, args: ["--provider", "claude", "--channel", "root-channel"], expected: /--channel is only valid with --provider codex/ },
    { name: "multiple root channels without --channel", start: true, args: ["--provider", "codex"], expected: /multiple root_channels/ },
    { name: "relative ROOT_CODEX_HOME", start: true, args: ["--provider", "codex", "--channel", "root-channel"], env: { ROOT_CODEX_HOME: "relative/home" }, expected: /ROOT_CODEX_HOME must be an absolute path/ },
  ];

  for (const scenario of cases) {
    const workspace = rootWorkspace();
    if (scenario.start) await routerWithWebhooks(workspace, ["demo"]);

    const result = await install(workspace, scenario.args, scenario.env || {});
    assert.equal(result.exitCode, 2, `${scenario.name}: ${result.stderr || result.stdout}`);
    assert.match(result.stderr, scenario.expected, scenario.name);
    assert.deepEqual(readState(workspace.stateDir).fixtures.launchctl.invocations, [], scenario.name);
    assert.equal(fs.existsSync(plistPath(workspace)), false, scenario.name);
    assert.equal(fs.existsSync(watchdogStateDir(workspace)), false, scenario.name);
  }
});

test("a failed replacement load restores the previous plist and loaded LaunchAgent", async () => {
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);

  const first = await install(workspace, ["--interval", "60"]);
  assert.equal(first.exitCode, 0, first.stderr || first.stdout);
  const prior = fs.readFileSync(plistPath(workspace), "utf8");

  updateState(workspace.stateDir, (state) => {
    state.fixtures.launchctl.loadFailuresRemaining = 1;
  });

  const second = await install(workspace, ["--interval", "120"]);
  assert.equal(second.exitCode, 1, second.stderr || second.stdout);
  assert.match(second.stderr, /restored the previous LaunchAgent/);
  assert.equal(fs.readFileSync(plistPath(workspace), "utf8"), prior);
  assert.deepEqual(readState(workspace.stateDir).fixtures.launchctl.loaded, [LABEL]);
  assert.deepEqual(operations(workspace), ["list", "unload", "load", "list", "list", "unload", "load", "unload", "load"]);
  assert.deepEqual(fs.readdirSync(path.dirname(plistPath(workspace))), [`${LABEL}.plist`]);
});
