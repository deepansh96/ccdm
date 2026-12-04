import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { assertPrivate, platformGate, PYTHON } from "./support/platform.js";
import { createBridgeWorkspace } from "./support/bridge.js";
import { runScript } from "./support/runner.js";
import { cleanup } from "./support/teardown.js";

test.afterEach(cleanup);

const WIN = process.platform === "win32";
const AWKWARD_HOME = "openrouter 'quoted' & 50% 🚀";
const NODE_PRINTS_FILE = "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8').trim())";

function setupFixture(options = {}) {
  const workspace = createBridgeWorkspace();
  const home = path.join(workspace.homeDir, options.homeName ?? ".codex-openrouter");
  return { workspace, home };
}

function setup(fixture, { key = "sk-or-v1-fixture-testing-only", args = [], env = {} } = {}) {
  return runScript(fixture.workspace, "scripts/setup-codex-openrouter.py", {
    args: ["--home", fixture.home, ...args],
    input: key + "\n",
    env,
  });
}

test("OpenRouter setup creates private Codex state without touching the registry", async () => {
  const fixture = setupFixture();
  const result = await setup(fixture);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /sk-or-v1-fixture-testing-only/);
  assertPrivate(fixture.home);
  for (const file of ["api-key", "config.toml", "ccdm-openrouter.json"]) {
    assertPrivate(path.join(fixture.home, file));
  }
  const config = fs.readFileSync(path.join(fixture.home, "config.toml"), "utf8");
  assert.match(config, /model = "~deepseek\/deepseek-flash-latest"/);
  assert.match(config, /base_url = "https:\/\/openrouter\.ai\/api\/v1"/);
  assert.match(config, /wire_api = "responses"/);
  assert.match(config, /supports_websockets = false/);
  assert.match(config, /\[model_providers\.openrouter\.auth\]/);
  assert.doesNotMatch(config, /sk-or-v1-fixture|experimental_bearer_token|env_key/);
  assert.equal(fs.existsSync(path.join(fixture.workspace.repoDir, "registry.json")), false);
});

test("OpenRouter setup accepts an environment key and quoted Unicode paths", async () => {
  const fixture = setupFixture({ homeName: "openrouter 'quoted' & 50% 🚀" });
  const result = await setup(fixture, {
    key: "sk-or-v1-ignored-stdin-key",
    env: { OPENROUTER_API_KEY: "sk-or-v1-environment-testing-only" },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const config = fs.readFileSync(path.join(fixture.home, "config.toml"), "utf8");
  assert.ok(config.includes(JSON.stringify(path.join(fixture.home, "api-key"))));
  assert.equal(
    fs.readFileSync(path.join(fixture.home, "api-key"), "utf8"),
    "sk-or-v1-environment-testing-only\n",
  );
  assert.doesNotMatch(
    result.stdout + result.stderr + config,
    /sk-or-v1-environment-testing-only/,
  );
});

test("OpenRouter setup rejects invalid keys, existing homes, checkout paths, and symlinks", async () => {
  for (const invalid of ["wrong-key", "sk-v1-wrong-prefix", "sk-or-v1-line\nbreak"]) {
    const fixture = setupFixture();
    const result = await setup(fixture, { key: invalid });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /A valid OpenRouter API key is required/);
    assert.equal(fs.existsSync(fixture.home), false);
  }

  const fixture = setupFixture();
  fs.mkdirSync(fixture.home);
  const sentinel = path.join(fixture.home, "config.toml");
  fs.writeFileSync(sentinel, "existing configuration\n");
  assert.equal((await setup(fixture)).exitCode, 1);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "existing configuration\n");

  const link = path.join(fixture.workspace.homeDir, "linked-home");
  fs.symlinkSync(fixture.home, link);
  assert.equal((await setup({ ...fixture, home: link })).exitCode, 1);

  const trackedHome = path.join(fixture.workspace.repoDir, ".codex-openrouter");
  assert.equal((await setup({ ...fixture, home: trackedHome })).exitCode, 1);
  assert.equal(fs.existsSync(trackedHome), false);
});

test("OpenRouter rotation replaces only the key and rejects a model mismatch", async () => {
  const fixture = setupFixture();
  assert.equal((await setup(fixture)).exitCode, 0);
  const configPath = path.join(fixture.home, "config.toml");
  fs.appendFileSync(configPath, '\n[mcp_servers.local_test]\ncommand = "test"\n');
  const config = fs.readFileSync(configPath, "utf8");
  const result = await setup(fixture, {
    key: "sk-or-v1-replacement-testing-only",
    args: ["--rotate-key"],
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /replacement-testing-only/);
  const keyPath = path.join(fixture.home, "api-key");
  assert.equal(fs.readFileSync(keyPath, "utf8"), "sk-or-v1-replacement-testing-only\n");
  assertPrivate(keyPath);
  assert.equal(fs.readFileSync(configPath, "utf8"), config);

  const mismatch = await setup(fixture, {
    args: ["--rotate-key", "--model", "deepseek/another-model"],
  });
  assert.equal(mismatch.exitCode, 1);
  assert.equal(fs.readFileSync(keyPath, "utf8"), "sk-or-v1-replacement-testing-only\n");
});

function expectedConfig(home, model = "~deepseek/deepseek-flash-latest") {
  const keyFile = JSON.stringify(path.join(home, "api-key"));
  return [
    "# Generated by CCDM setup-codex-openrouter.py. Credentials stay in api-key.",
    `model = ${JSON.stringify(model)}`,
    'model_provider = "openrouter"',
    'model_reasoning_effort = "high"',
    'model_reasoning_summary = "none"',
    'web_search = "disabled"',
    "",
    "[model_providers.openrouter]",
    'name = "OpenRouter"',
    'base_url = "https://openrouter.ai/api/v1"',
    'wire_api = "responses"',
    "supports_websockets = false",
    "",
    "[model_providers.openrouter.auth]",
    ...(WIN
      ? ['command = "node"', `args = ["-e", ${JSON.stringify(NODE_PRINTS_FILE)}, ${keyFile}]`]
      : ['command = "/bin/cat"', `args = [${keyFile}]`]),
    "",
  ].join("\n");
}

function authCommand(home) {
  const block = fs.readFileSync(path.join(home, "config.toml"), "utf8").split("[model_providers.openrouter.auth]\n")[1];
  return {
    command: JSON.parse(/^command = (.*)$/m.exec(block)[1]),
    args: JSON.parse(/^args = (.*)$/m.exec(block)[1]),
  };
}

function runAuthCommand({ command, args }) {
  return spawnSync(command, args, {
    encoding: "utf8",
    env: { PATH: path.dirname(process.execPath), ...(WIN ? { SystemRoot: process.env.SystemRoot } : {}) },
    shell: false,
    windowsHide: true,
  });
}

test("OpenRouter setup writes LF-only files, exact config.toml, and a working shell-free auth command", async () => {
  const fixture = setupFixture({ homeName: AWKWARD_HOME });
  const customModel = "openai/gpt-5-mini";
  const result = await setup(fixture, { args: ["--model", customModel] });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(fixture.home, "config.toml"), "utf8"), expectedConfig(fixture.home, customModel));
  for (const file of ["api-key", "config.toml", "ccdm-openrouter.json"]) {
    assert.equal(fs.readFileSync(path.join(fixture.home, file)).includes("\r"), false, `${file} has a carriage return`);
  }
  const marker = JSON.parse(fs.readFileSync(path.join(fixture.home, "ccdm-openrouter.json"), "utf8"));
  assert.deepEqual(marker, { version: 1, provider: "openrouter", model: customModel });

  const auth = authCommand(fixture.home);
  assert.equal(auth.command, WIN ? "node" : "/bin/cat");
  assert.equal(auth.args.at(-1), path.join(fixture.home, "api-key"));
  assert.doesNotMatch(JSON.stringify(auth), /sk-or-v1-fixture/);
  const first = runAuthCommand(auth);
  assert.equal(first.status, 0, first.stderr || String(first.error));
  assert.equal(first.stdout.trim(), "sk-or-v1-fixture-testing-only");
  assert.equal(first.stderr, "");

  const rotated = await setup(fixture, {
    key: "sk-or-v1-replacement-testing-only",
    args: ["--rotate-key", "--model", customModel],
  });
  assert.equal(rotated.exitCode, 0, rotated.stderr);
  assert.deepEqual(authCommand(fixture.home), auth);
  assert.equal(runAuthCommand(auth).stdout.trim(), "sk-or-v1-replacement-testing-only");
});

test("OpenRouter setup rejects blank or whitespace model slugs before creating state", async () => {
  for (const badModel of ["", "   ", "openai/gpt 5", "openai/gpt\n5"]) {
    const fixture = setupFixture();
    const result = await setup(fixture, { args: ["--model", badModel] });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /A valid OpenRouter model slug is required/);
    assert.equal(fs.existsSync(fixture.home), false);
  }
});

const CHECK_USAGE_POSTER_HOME = `
import importlib.util, json, pathlib, sys
sys.dont_write_bytecode = True
poster_path, home_path = sys.argv[1:3]
spec = importlib.util.spec_from_file_location("usage_stats_poster", poster_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
home = pathlib.Path(home_path)
print(json.dumps({
    "is_openrouter_home": mod.is_openrouter_home(home),
    "key": mod.read_openrouter_key(home),
}))
`;

test("Usage Stats Poster recognizes the home and private api-key created and rotated by OpenRouter setup", async () => {
  const fixture = setupFixture();
  assert.equal((await setup(fixture)).exitCode, 0);
  const poster = path.join(fixture.workspace.repoDir, "scripts", "usage-stats-poster.py");
  const check = () => spawnSync(PYTHON, ["-c", CHECK_USAGE_POSTER_HOME, poster, fixture.home], {
    encoding: "utf8",
    env: fixture.workspace.env,
    windowsHide: true,
  });

  const before = check();
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual(JSON.parse(before.stdout), {
    is_openrouter_home: true,
    key: "sk-or-v1-fixture-testing-only",
  });

  const rotated = await setup(fixture, {
    key: "sk-or-v1-rotated-poster-check",
    args: ["--rotate-key"],
  });
  assert.equal(rotated.exitCode, 0, rotated.stderr);

  const after = check();
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout), {
    is_openrouter_home: true,
    key: "sk-or-v1-rotated-poster-check",
  });
});

const REFUSING_PRIVACY = `
import runpy, sys
sys.dont_write_bytecode = True
scripts, helper = sys.argv[1:3]
sys.path.insert(0, scripts)
from ccdmlib.platform import private_fs
def refuse(path):
    raise PermissionError("cannot make the home private: refused for this test")
private_fs.ensure_private_dir = refuse
sys.argv = sys.argv[2:]
runpy.run_path(helper, run_name="__main__")
`;

test("OpenRouter setup stops before writing a key when the home cannot be made private", () => {
  const fixture = setupFixture();
  const scripts = path.join(fixture.workspace.repoDir, "scripts");
  const result = spawnSync(PYTHON, [
    "-c", REFUSING_PRIVACY, scripts, path.join(scripts, "setup-codex-openrouter.py"),
    "--home", fixture.home,
  ], { encoding: "utf8", env: fixture.workspace.env, input: "sk-or-v1-fixture-testing-only\n", windowsHide: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /OpenRouter setup failed: cannot make the home private/);
  assert.doesNotMatch(result.stdout + result.stderr, /sk-or-v1-fixture/);
  assert.equal(fs.existsSync(fixture.home), false);
});

const onlyWindows = platformGate("win32", "POSIX rotation leaves the home's mode as the operator set it");

test("on Windows, OpenRouter rotation makes the home private again before it writes the key", onlyWindows, async () => {
  const fixture = setupFixture();
  assert.equal((await setup(fixture)).exitCode, 0);
  const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  assert.equal(spawnSync(icacls, [fixture.home, "/inheritance:e"], { windowsHide: true }).status, 0);
  assert.throws(() => assertPrivate(fixture.home));

  const result = await setup(fixture, { key: "sk-or-v1-replacement-testing-only", args: ["--rotate-key"] });
  assert.equal(result.exitCode, 0, result.stderr);
  assertPrivate(fixture.home);
  assertPrivate(path.join(fixture.home, "api-key"));
  assert.equal(fs.readFileSync(path.join(fixture.home, "api-key"), "utf8"), "sk-or-v1-replacement-testing-only\n");
  assert.deepEqual(fs.readdirSync(fixture.home).filter(name => name.startsWith(".api-key-")), []);
});
