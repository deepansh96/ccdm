import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { assertPrivate } from "./support/platform.js";
import { createBridgeWorkspace } from "./support/bridge.js";
import { runScript } from "./support/runner.js";
import { cleanup } from "./support/teardown.js";

test.afterEach(cleanup);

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
