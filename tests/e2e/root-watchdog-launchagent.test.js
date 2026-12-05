import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import nodeTest from "node:test";

import { startFakeCodexServer } from "./support/bridge.js";
import { PYTHON, assertPosixMode, assertPrivate, suiteTest } from "./support/platform.js";
import {
  createRouterWorkspace,
  routerEnv,
  routerRegistry,
  routerWithWebhooks,
  runRouterCli,
} from "./support/router.js";
import { runScript } from "./support/runner.js";
import { readState, updateState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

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

  const result = await install(workspace, ["--interval", "45", "--grace-period", "75", "--cooldown", "90", "--max-backoff", "600"], {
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
  assert.equal(agent.AbandonProcessGroup, true);

  // Because AbandonProcessGroup keeps launchd from reaping descendants on unload,
  // SIGTERM to root-watchdog must terminate and reap an in-flight restart-root child.
  const fakeRoot = path.join(workspace.tmpDir, "sigterm-fake-root");
  const pidFile = path.join(fakeRoot, "child.pid");
  fs.mkdirSync(path.join(fakeRoot, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeRoot, "scripts", "ccdm.py"),
    `import os, pathlib, time\ntmp = pathlib.Path(${JSON.stringify(`${pidFile}.tmp`)})\ntmp.write_text(str(os.getpid()), encoding="utf-8")\nos.replace(tmp, ${JSON.stringify(pidFile)})\ntime.sleep(60)\n`,
  );
  const runnerScript = [
    "import pathlib, sys",
    `sys.path.insert(0, ${JSON.stringify(path.join(workspace.repoDir, "scripts"))})`,
    "from ccdmlib.cli import root_watchdog",
    `root_watchdog._run_restart_root(pathlib.Path(${JSON.stringify(fakeRoot)}), "claude", None)`,
  ].join("\n");
  const parent = spawn(PYTHON, ["-c", runnerScript], { stdio: ["ignore", "pipe", "pipe"] });
  let childPid = null;
  registerTeardownCallback(() => {
    try { parent.kill("SIGKILL"); } catch {}
    if (childPid) {
      try { process.kill(childPid, "SIGKILL"); } catch {}
    }
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !fs.existsSync(pidFile)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(fs.existsSync(pidFile), "fake restart-root child never started");
  childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  parent.kill("SIGTERM");
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("parent did not exit after SIGTERM")), 8000);
    parent.once("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exitCode, 143, "watchdog should exit 128+SIGTERM after terminating child");
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" }, "restart-root child must not be orphaned");
  assert.equal(agent.Umask, 63);
  assert.deepEqual(agent.ProgramArguments.slice(1), [
    path.join(repo, "scripts", "ccdm.py"),
    "root-watchdog",
    "check",
    "--provider",
    "claude",
    "--grace-period",
    "75",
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

test("installer promotes ROOT_CODEX_CHANNEL_ID and executes rendered LaunchAgent command to recover root Codex", async () => {
  const workspace = rootWorkspace();
  const codex = await startFakeCodexServer(workspace);
  await routerWithWebhooks(workspace, ["demo"]);
  const customHome = path.join(workspace.tmpDir, "codex-root-home");
  fs.mkdirSync(customHome, { recursive: true, mode: 0o700 });

  // Pass ROOT_CODEX_CHANNEL_ID and ROOT_CODEX_WS_PORT in shell env (no explicit --channel).
  const result = await install(workspace, ["--provider", "codex", "--grace-period", "0"], {
    ROOT_CODEX_HOME: customHome,
    ROOT_CODEX_CHANNEL_ID: "root-channel",
    ROOT_CODEX_WS_PORT: String(codex.port),
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);

  const agent = renderedAgent(workspace);
  assert.ok(agent.ProgramArguments.includes("--provider"));
  assert.ok(agent.ProgramArguments.includes("codex"));
  assert.ok(agent.ProgramArguments.includes("--channel"));
  assert.ok(agent.ProgramArguments.includes("root-channel"));
  assert.equal(agent.EnvironmentVariables.ROOT_CODEX_HOME, customHome);
  assert.equal(agent.EnvironmentVariables.ROOT_CODEX_WS_PORT, String(codex.port));
  assert.equal(agent.EnvironmentVariables.ROOT_CODEX_CHANNEL_ID, undefined);

  // Execute the rendered LaunchAgent command, WorkingDirectory, and EnvironmentVariables.
  const [pythonBin, ccdmPy, ...args] = agent.ProgramArguments;
  const repo = fs.realpathSync(workspace.repoDir);
  assert.equal(ccdmPy, path.join(repo, "scripts", "ccdm.py"));
  const { PATH: _renderedPath, ...renderedEnv } = agent.EnvironmentVariables;
  const check = await runScript(workspace, "scripts/ccdm", {
    args: [...args, "--json"],
    cwd: agent.WorkingDirectory,
    env: routerEnv(workspace, { ...renderedEnv, CCDM_PYTHON: pythonBin }),
    timeoutMs: 30000,
  });
  assert.equal(check.exitCode, 0, check.stderr || check.stdout);
  const parsed = JSON.parse(check.stdout.trim());
  assert.equal(parsed.action, "restarted");
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.channel, "root-channel");
  assert.equal(parsed.root_connected, true);

  const routerStatus = await runRouterCli(workspace, ["status", "--json"]);
  assert.equal(routerStatus.exitCode, 0, routerStatus.stderr);
  assert.ok(JSON.parse(routerStatus.stdout).sessions.some((s) => s.role === "root"));
});

test("a failing preflight, symlinked state dir, or invalid options refuse installation and touch nothing", async () => {
  const cases = [
    { name: "Router down", start: false, args: [], expected: /the Router is not reachable/ },
    { name: "channel with claude", start: true, args: ["--provider", "claude", "--channel", "root-channel"], expected: /--channel is only valid with --provider codex/ },
    { name: "multiple root channels without --channel", start: true, args: ["--provider", "codex"], expected: /multiple root_channels/ },
    { name: "unregistered --channel", start: true, args: ["--provider", "codex", "--channel", "typo-channel"], expected: /not listed in registry\.json root_channels/ },
    { name: "relative ROOT_CODEX_HOME", start: true, args: ["--provider", "codex", "--channel", "root-channel"], env: { ROOT_CODEX_HOME: "relative/home" }, expected: /ROOT_CODEX_HOME must be an absolute path/ },
    { name: "oversized --interval", start: true, args: ["--interval", "99999999999999999999"], expected: /--interval must be an integer/ },
    { name: "oversized --cooldown", start: true, args: ["--cooldown", "99999999999999999999"], expected: /--cooldown must be an integer/ },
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

  // Symlinked and broken-symlinked state dirs are refused by preflight, check, disable, and enable.
  const workspace = rootWorkspace();
  await routerWithWebhooks(workspace, ["demo"]);
  const targetDir = path.join(workspace.tmpDir, "real-target");
  fs.mkdirSync(targetDir);
  fs.chmodSync(targetDir, 0o755);
  const validLink = path.join(workspace.tmpDir, "valid-link");
  fs.symlinkSync(targetDir, validLink);
  const brokenLink = path.join(workspace.tmpDir, "broken-link");
  fs.symlinkSync(path.join(workspace.tmpDir, "does-not-exist"), brokenLink);

  for (const badPath of [validLink, brokenLink]) {
    const inst = await install(workspace, [], { CCDM_ROOT_WATCHDOG_STATE_DIR: badPath });
    assert.equal(inst.exitCode, 2, `${badPath}: ${inst.stderr || inst.stdout}`);
    assert.match(inst.stderr, /must not be a symlink/);
    for (const verb of ["check", "disable", "enable"]) {
      const cli = await runScript(workspace, "scripts/ccdm", {
        args: ["root-watchdog", verb, "--state-dir", badPath],
        env: routerEnv(workspace),
        timeoutMs: 15000,
      });
      assert.equal(cli.exitCode, 2, `${verb} on ${badPath}: ${cli.stderr || cli.stdout}`);
      assert.match(cli.stderr, /must not be a symlink/);
    }
  }
  // Verify the symlink target directory mode was never mutated by check/disable.
  assertPosixMode(targetDir, 0o755);

  // Read-only 0500 state dir fails preflight (mode must be 0700).
  const roDir = path.join(workspace.tmpDir, "ro-state");
  fs.mkdirSync(roDir, { mode: 0o500 });
  const roRes = await install(workspace, [], { CCDM_ROOT_WATCHDOG_STATE_DIR: roDir });
  assert.equal(roRes.exitCode, 2, roRes.stderr || roRes.stdout);
  assert.match(roRes.stderr, /mode 0500/);

  // A template missing AbandonProcessGroup is refused before loading.
  const noAbandonWorkspace = rootWorkspace();
  await routerWithWebhooks(noAbandonWorkspace, ["demo"]);
  const templateFile = path.join(noAbandonWorkspace.repoDir, "scripts", "com.ccdm.root-watchdog.plist.in");
  const withoutKey = fs.readFileSync(templateFile, "utf8")
    .replace("<key>AbandonProcessGroup</key>\n<true/>\n", "");
  fs.writeFileSync(templateFile, withoutKey);
  const noAbandon = await install(noAbandonWorkspace);
  assert.equal(noAbandon.exitCode, 1, noAbandon.stderr || noAbandon.stdout);
  assert.match(noAbandon.stderr, /AbandonProcessGroup/);
  assert.deepEqual(readState(noAbandonWorkspace.stateDir).fixtures.launchctl.invocations, []);
  assert.equal(fs.existsSync(plistPath(noAbandonWorkspace)), false);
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
