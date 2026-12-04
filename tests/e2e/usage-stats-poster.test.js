import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

import { PYTHON, assertPrivate, assertPosixMode, fixtureLauncher, platformGate } from "./support/platform.js";
import { createWorkspace, runScript } from "./support/runner.js";
import { readState, updateState, writeState } from "./support/state.js";
import { cleanup, registerTeardownCallback } from "./support/teardown.js";

test.afterEach(async () => {
  await cleanup();
});

const WIN = process.platform === "win32";
const WINDOWS_ONLY = platformGate("win32", "Windows-only poster behaviour");
const POSTER = "scripts/usage-stats-poster.py";

// Windows never posts usage. These cases cover what the Mac posts, so on Windows
// the same code runs with the collect-only gate switched off, against the Local
// Fake Discord. The cases about the gate itself use runScript.
const POSTING_DRIVER = `import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("poster", Path(__file__).parent / "scripts" / "usage-stats-poster.py")
poster = importlib.util.module_from_spec(spec)
spec.loader.exec_module(poster)
poster.COLLECT_ONLY_PLATFORM = False
raise SystemExit(poster.main(sys.argv[1:]))
`;

async function runPoster(workspace, options = {}) {
  if (!WIN) return runScript(workspace, POSTER, options);
  const env = {
    CCDM_CLAUDE_CREDENTIALS_STORE: "keychain",
    CCDM_CODEX_PATH: path.join(workspace.fixtureDir, "codex.exe"),
    ...options.env,
  };
  const args = options.args ?? [];
  if (args.includes("--collect-only") || args.includes("--validate-config") || args.includes("--help")) {
    return runScript(workspace, POSTER, { ...options, env });
  }
  const driver = "poster-posting-driver.py";
  fs.writeFileSync(path.join(workspace.repoDir, driver), POSTING_DRIVER);
  return runScript(workspace, driver, { ...options, env });
}

// A directory the privacy check accepts: mode 0700, or a protected DACL on Windows.
function protectDir(dir) {
  if (WIN) createRequire(import.meta.url)("../../scripts/platform/privacy.js").ensurePrivateDirSync(dir);
  else fs.chmodSync(dir, 0o700);
}

// The fake Codex finds its response by CODEX_HOME, which the poster sets to the
// resolved Codex Home. On Windows that resolve also spells out an 8.3 short name
// (a CI runner's temp folder is one), and only the native realpath does the same.
const codexHomeKey = (home) => (WIN ? fs.realpathSync.native(home) : fs.realpathSync(home));

function serviceFor(configDir) {
  return `Claude Code-credentials-${crypto.createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;
}

async function startPosterApi({ organization = { organization_type: "pro" }, unauthorizedTokens = [], acceptDashboard = false, usage = {}, resetGrants = null, accounts = {}, failedPosts = 0, droppedPosts = 0 } = {}) {
  let remainingPostFailures = failedPosts;
  let remainingPostDrops = droppedPosts;
  const emails = { "fixture-oauth-token": "fixture@example.test", ...accounts };
  const requests = [];
  const unauthorized = new Set(unauthorizedTokens);
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({
        authorization: request.headers.authorization,
        body,
        contentType: request.headers["content-type"],
        method: request.method,
        path: request.url,
        userAgent: request.headers["user-agent"],
      });

      if (request.method === "GET" && request.url === "/api/oauth/profile") {
        if (unauthorized.has(request.headers.authorization?.replace(/^Bearer /, ""))) {
          response.statusCode = 401;
          response.end();
          return;
        }
        if (!Object.hasOwn(emails, request.headers.authorization?.replace(/^Bearer /, "") ?? "")) {
          response.statusCode = 401;
          response.end();
          return;
        }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          account: {
            display_name: "Fixture User",
            email: emails[request.headers.authorization.replace(/^Bearer /, "")],
          },
          organization,
        }));
        return;
      }
      const resetGrantsRequest = request.url === "/api/oauth/usage?cedar_ember=1";
      if (request.method === "GET" && (request.url === "/api/oauth/usage" || resetGrantsRequest)) {
        if (unauthorized.has(request.headers.authorization?.replace(/^Bearer /, ""))) {
          response.statusCode = 401;
          response.end();
          return;
        }
        if (!Object.hasOwn(emails, request.headers.authorization?.replace(/^Bearer /, "") ?? "")) {
          response.statusCode = 401;
          response.end();
          return;
        }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          extra_usage: { is_enabled: true, used_credits: 1250 },
          five_hour: { utilization: request.headers.authorization === "Bearer fixture-oauth-token" ? 37 : 5 },
          seven_day: { utilization: 62 },
          // Like Anthropic, report reset grants only to a Claude Code client.
          ...(resetGrantsRequest && resetGrants
            ? { cedar_ember: request.headers["user-agent"]?.startsWith("claude-cli/") ? resetGrants : { eligible: false, ineligible_reason: "surface", grants: [] } }
            : {}),
          ...usage,
        }));
        return;
      }
      if (request.method === "POST" && request.url === "/api/v10/channels/fixture-channel/messages") {
        if (remainingPostDrops > 0) {
          // The full request arrived but the reply is lost, as after a read timeout.
          remainingPostDrops -= 1;
          request.socket.destroy();
          return;
        }
        if (remainingPostFailures > 0) {
          remainingPostFailures -= 1;
          response.statusCode = 503;
          response.end();
          return;
        }
        if (acceptDashboard && request.headers["content-type"]?.startsWith("multipart/form-data;")) {
          if (
            request.headers.authorization !== "Bot fixture-root-token" ||
            !request.headers["content-type"].includes("boundary=") ||
            !body.includes('name="payload_json"') ||
            !body.includes('filename="claude-usage-dashboard.png"') ||
            !body.includes('filename="codex-usage-dashboard.png"') ||
            !body.includes("Content-Type: image/png")
          ) {
            response.statusCode = 401;
            response.end();
            return;
          }
          response.statusCode = 200;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ id: "dashboard-1" }));
          return;
        }
        let payload;
        try {
          payload = JSON.parse(body);
        } catch {
          response.statusCode = 400;
          response.end();
          return;
        }
        if (
          request.headers.authorization !== "Bot fixture-root-token" ||
          request.headers["content-type"] !== "application/json" ||
          !Array.isArray(payload.embeds) ||
          payload.embeds.length !== 1
        ) {
          response.statusCode = 401;
          response.end();
          return;
        }
        response.statusCode = 200;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "message-1" }));
        return;
      }
      response.statusCode = 404;
      response.end("not found");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  registerTeardownCallback(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function seedPosterWorkspace(workspace, baseUrl, extraConfig = {}) {
  const rootState = path.join(workspace.homeDir, ".claude", "channels", "discord");
  fs.mkdirSync(rootState, { recursive: true });
  fs.writeFileSync(path.join(rootState, ".env"), "DISCORD_BOT_TOKEN=fixture-root-token\n");
  fs.writeFileSync(
    path.join(workspace.repoDir, ".usage-stats-poster.json"),
    `${JSON.stringify({
      discord_channel_id: "fixture-channel",
      anthropic_base_url: baseUrl,
      discord_base_url: baseUrl,
      ...extraConfig,
    }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      projects: {},
    }, null, 2)}\n`,
  );
  updateState(workspace.stateDir, (state) => {
    state.fixtures.security = {
      credentials: {
        "Claude Code-credentials": {
          claudeAiOauth: { accessToken: "fixture-oauth-token" },
        },
      },
      invocations: [],
    };
  });
}

test("poster posts a Claude usage embed through the configured Discord endpoint", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);

  const result = await runPoster(workspace, { cwd: workspace.tmpDir });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Posted \(message ID: message-1\)/);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  assert.equal(post.authorization, "Bot fixture-root-token");
  assert.equal(post.userAgent, "ccdm-usage-stats-poster/1.0");
  const payload = JSON.parse(post.body);
  assert.equal(payload.embeds[0].title, "Usage Report");
  assert.deepEqual(payload.embeds[0].fields, [
    {
      name: "Claude Code",
      value: "**claude** (Pro)\n5-Hour: `[######.........]` **37%**\n7-Day: `[#########......]` **62%**\nExtra usage: **$12.50** spent",
      inline: true,
    },
  ]);
  assert.deepEqual(
    api.requests.map(({ method, path: requestPath }) => ({ method, path: requestPath })),
    [
      { method: "GET", path: "/api/oauth/profile" },
      { method: "GET", path: "/api/oauth/usage" },
      { method: "POST", path: "/api/v10/channels/fixture-channel/messages" },
    ],
  );
  assert.deepEqual(readState(workspace.stateDir).fixtures.security.invocations.map((entry) => entry.args), [
    ["find-generic-password", "-s", serviceFor(path.join(workspace.homeDir, ".claude")), "-w"],
    ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
  ]);
});

// A native Claude Code install. Its binary logs each run beside the test state
// and, when `refreshed` maps the Keychain item the run uses to a new
// credential, saves that credential like Claude Code's own token refresh.
function installNativeClaude(workspace, version, { refreshed = {}, exitCode = 0, credentialsFile = null } = {}) {
  const versionsDir = path.join(workspace.homeDir, ".local", "share", "claude", "versions");
  const binDir = path.join(workspace.homeDir, ".local", "bin");
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const stateLock = path.resolve("tests/e2e/support/state-lock.cjs");
  // The Windows form has no versions/<version> link: a launcher that prints its version.
  const scriptPath = path.join(versionsDir, WIN ? `${version}.cjs` : version);
  fs.writeFileSync(
    scriptPath,
    `#!${process.execPath}
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { withStateLock } = require(${JSON.stringify(stateLock)});
if (process.argv[2] === "--version") {
  console.log(${JSON.stringify(`${version} (Claude Code)`)});
  process.exit(0);
}
const stateDir = process.env.CCDM_TEST_STATE;
const configDir = process.env.CLAUDE_CONFIG_DIR ?? null;
const service = configDir
  ? "Claude Code-credentials-" + crypto.createHash("sha256").update(configDir).digest("hex").slice(0, 8)
  : "Claude Code-credentials";
fs.appendFileSync(path.join(stateDir, "native-claude.log"), JSON.stringify({ args: process.argv.slice(2), configDir, cwd: process.cwd(), service }) + "\\n");
const credentialsFile = ${JSON.stringify(credentialsFile)};
if (credentialsFile) {
  fs.writeFileSync(path.join(credentialsFile.dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: credentialsFile.oauth }));
}
const refreshed = ${JSON.stringify(refreshed)};
if (refreshed[service]) {
  withStateLock(stateDir, () => {
    const file = path.join(stateDir, "state.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    state.fixtures.security.credentials[service] = { claudeAiOauth: refreshed[service] };
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
  });
}
process.exit(${exitCode});
`,
    { mode: 0o755 },
  );
  if (WIN) {
    fs.copyFileSync(fixtureLauncher(), path.join(binDir, "claude.exe"));
    fs.writeFileSync(path.join(binDir, "claude.shim"), `${process.execPath}\n${scriptPath}\n`);
    return;
  }
  fs.symlinkSync(path.join(versionsDir, version), path.join(binDir, "claude"));
}

function nativeClaudeRuns(workspace) {
  const log = path.join(workspace.stateDir, "native-claude.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
}

function seedClaudeHome(workspace, name, email) {
  const dir = path.join(workspace.homeDir, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, ".claude.json"), `${JSON.stringify({ oauthAccount: { emailAddress: email } })}\n`);
  return dir;
}

test("poster has Claude Code refresh an expired Claude login before reporting it", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({ accounts: { "fixture-iv-fresh": "iv@example.test" } });
  seedPosterWorkspace(workspace, api.baseUrl);
  const ivDir = seedClaudeHome(workspace, ".claude-iv", "iv@example.test");
  const ivService = serviceFor(ivDir);
  const future = Date.now() + 8 * 60 * 60 * 1000;
  const state = readState(workspace.stateDir);
  state.fixtures.security.credentials[ivService] = {
    claudeAiOauth: { accessToken: "fixture-iv-stale", refreshToken: "fixture-iv-refresh", expiresAt: Date.now() - 6 * 86_400_000 },
  };
  writeState(state, workspace.stateDir);
  installNativeClaude(workspace, "2.1.293", {
    refreshed: { [ivService]: { accessToken: "fixture-iv-fresh", refreshToken: "fixture-iv-rotated", expiresAt: future } },
  });

  const result = await runPoster(workspace, { cwd: workspace.tmpDir });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const runs = nativeClaudeRuns(workspace);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].args, [
    "-p", "/usage", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "", "--output-format", "json",
  ]);
  assert.equal(runs[0].configDir, ivDir);
  assert.ok(!runs[0].cwd.startsWith(workspace.repoDir));
  const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*claude-iv\*\* \(Pro\)\n5-Hour: /);
  assert.doesNotMatch(claudeValue, /expired/i);
  assert.ok(api.requests.some((request) => request.authorization === "Bearer fixture-iv-fresh"));
  assert.ok(!api.requests.some((request) => request.authorization === "Bearer fixture-iv-stale"));
});

test("poster refreshes a rejected Claude login once and retries", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({
    unauthorizedTokens: ["fixture-revoked-token"],
    accounts: { "fixture-retry-token": "fixture@example.test" },
  });
  seedPosterWorkspace(workspace, api.baseUrl);
  const defaultService = serviceFor(path.join(workspace.homeDir, ".claude"));
  const state = readState(workspace.stateDir);
  state.fixtures.security.credentials = {
    "Claude Code-credentials": {
      claudeAiOauth: { accessToken: "fixture-revoked-token", refreshToken: "fixture-refresh-token", expiresAt: Date.now() + 60_000 },
    },
  };
  writeState(state, workspace.stateDir);
  // ~/.claude has no hashed item, so Claude Code refreshes it as a default
  // session, without CLAUDE_CONFIG_DIR.
  installNativeClaude(workspace, "2.1.293", {
    refreshed: {
      "Claude Code-credentials": { accessToken: "fixture-retry-token", refreshToken: "fixture-rotated", expiresAt: Date.now() + 3_600_000 },
    },
  });

  const result = await runPoster(workspace, { cwd: workspace.tmpDir });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.deepEqual(nativeClaudeRuns(workspace).map((run) => [run.configDir, run.service]), [[null, "Claude Code-credentials"]]);
  assert.ok(!readState(workspace.stateDir).fixtures.security.credentials[defaultService]);
  const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
  assert.match(claudeValue, /^\*\*claude\*\* \(Pro\)\n5-Hour: /);
});

test("poster keeps the expired-login notice when Claude Code cannot refresh it", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  const failedDir = seedClaudeHome(workspace, ".claude-failed", "failed@example.test");
  const noRefreshDir = seedClaudeHome(workspace, ".claude-norefresh", "norefresh@example.test");
  const past = Date.now() - 60 * 60 * 1000;
  const state = readState(workspace.stateDir);
  state.fixtures.security.credentials[serviceFor(failedDir)] = {
    claudeAiOauth: { accessToken: "fixture-failed-stale", refreshToken: "fixture-failed-refresh", expiresAt: past },
  };
  state.fixtures.security.credentials[serviceFor(noRefreshDir)] = {
    claudeAiOauth: { accessToken: "fixture-norefresh-stale", expiresAt: past },
  };
  writeState(state, workspace.stateDir);
  installNativeClaude(workspace, "2.1.293", { exitCode: 1 });

  const result = await runPoster(workspace, { cwd: workspace.tmpDir });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  // Only the login with a refresh token is attempted, and only once.
  assert.deepEqual(nativeClaudeRuns(workspace).map((run) => run.configDir), [failedDir]);
  const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*claude-failed\*\*\n\*OAuth token expired — start a session on this account to refresh\*/);
  assert.match(claudeValue, /\*\*claude-norefresh\*\*[\s\S]*Needs re-login: `CLAUDE_CONFIG_DIR=~\/\.claude-norefresh claude \/login`/);
});

test("poster shows Claude limit resets available when Claude Code is installed", async () => {
  const workspace = createWorkspace();
  const future = (days) => new Date(Date.now() + days * 86_400_000 + 1_800_000).toISOString();
  const general = ["seven_day", "seven_day_overage_included"];
  const fable = ["seven_day_overage_included"];
  const api = await startPosterApi({
    resetGrants: {
      eligible: true,
      ineligible_reason: null,
      grants: [
        { id: "launch", resets_total: 2, resets_left: 2, ends_at: future(14), paused: false, clears: general },
        { id: "soon", resets_total: 1, resets_left: 1, ends_at: future(3), paused: false, clears: general },
        { id: "spent", resets_total: 1, resets_left: 0, ends_at: future(1), paused: false, clears: general },
        { id: "paused", resets_total: 1, resets_left: 1, ends_at: future(2), paused: true, clears: general },
        { id: "expired", resets_total: 1, resets_left: 1, ends_at: future(-2), paused: false, clears: general },
        { id: "launch-fable", label: "One Fable reset", resets_left: 1, ends_at: future(40), paused: false, clears: fable },
      ],
    },
  });
  seedPosterWorkspace(workspace, api.baseUrl);
  installNativeClaude(workspace, "2.1.293");

  const result = await runPoster(workspace, { cwd: workspace.tmpDir });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const usageRequest = api.requests.find((request) => request.path.startsWith("/api/oauth/usage"));
  assert.equal(usageRequest.path, "/api/oauth/usage?cedar_ember=1");
  assert.equal(usageRequest.userAgent, "claude-cli/2.1.293 (external, cli)");
  const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
  // This account has no model-scoped weekly row, so the Fable label names the group.
  assert.match(claudeValue, /\nResets: \*\*3\*\* general \(use within 3d 0h\) · \*\*1\*\* Fable \(use within 40d 0h\)$/);
});

test("poster omits Claude limit resets for an ineligible account or without Claude Code", async () => {
  const ineligible = createWorkspace();
  const ineligibleApi = await startPosterApi({
    resetGrants: { eligible: false, ineligible_reason: "tier", grants: [] },
  });
  seedPosterWorkspace(ineligible, ineligibleApi.baseUrl);
  installNativeClaude(ineligible, "2.1.293");
  const missing = createWorkspace();
  const missingApi = await startPosterApi({
    resetGrants: { eligible: true, grants: [{ id: "launch", resets_left: 1, paused: false }] },
  });
  seedPosterWorkspace(missing, missingApi.baseUrl);

  for (const [workspace, api, usagePath] of [
    [ineligible, ineligibleApi, "/api/oauth/usage?cedar_ember=1"],
    [missing, missingApi, "/api/oauth/usage"],
  ]) {
    const result = await runPoster(workspace, { cwd: workspace.tmpDir });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.ok(api.requests.some((request) => request.path === usagePath));
    const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
    assert.match(claudeValue, /Extra usage: \*\*\$12\.50\*\* spent$/);
    assert.doesNotMatch(claudeValue, /Resets:/);
  }
});

test("Claude limit resets split general and model-scoped grants, each with its own deadline", () => {
  const probe = probePoster([
    "import json",
    "from datetime import datetime, timezone",
    "now = datetime(2026, 11, 16, 13, 40, tzinfo=timezone.utc)",
    "def grant(id, clears, left=1, ends='2027-03-09T07:59:00+00:00', label='New model launch: one Fable reset', **extra):",
    "    return {'id': id, 'label': label, 'resets_total': 1, 'resets_left': left, 'starts_at': '2026-11-09T18:00:00+00:00',",
    "            'ends_at': ends, 'clears': clears, 'paused': False, 'usable_now': left > 0, 'unavailable_reason': None if left > 0 else 'unavailable',",
    "            'type': 'full', **extra}",
    "GENERAL = grant('full-reset-2611', ['seven_day', 'seven_day_overage_included'], ends='2026-12-10T22:00:00+00:00', label='One full limit reset (November 2026)')",
    "TEAM_GENERAL = grant('full-reset-2611', ['five_hour', 'seven_day', 'seven_day_overage_included'], ends='2026-12-10T22:00:00+00:00', label='One full limit reset (November 2026)')",
    "def fable(id, team=False, **extra):",
    "    return grant(id, (['five_hour'] if team else []) + ['seven_day_overage_included'], **extra)",
    "def status(*grants, eligible=True):",
    "    return {'eligible': eligible, 'ineligible_reason': None, 'grants': list(grants)}",
    "cases = {",
    "  # claude-p: one general reset and three Fable resets.",
    "  'max': poster.format_claude_limit_resets(status(GENERAL, fable('launch-2610-fable'), fable('launch-2610-fable-12mo'), fable('launch-2610-fable-6mo')), now, 'Fable'),",
    "  # claude-af (Team): both kinds also clear five_hour.",
    "  'team': poster.format_claude_limit_resets(status(TEAM_GENERAL, fable('launch-2610-fable', True), fable('launch-2610-fable-6mo', True)), now, 'Fable'),",
    "  # claude-iv: its first Fable grant is used up (resets_left 0, not usable now).",
    "  'used': poster.format_claude_limit_resets(status(GENERAL, fable('launch-2610-fable', left=0), fable('launch-2610-fable-6mo')), now, 'Fable'),",
    "  # Each group keeps its own earliest deadline.",
    "  'deadlines': poster.format_claude_limit_resets(status(",
    "      GENERAL, grant('full-2', ['seven_day'], ends='2026-11-19T13:40:00+00:00'),",
    "      fable('a', ends='2027-01-01T13:40:00+00:00'), fable('b', ends='2026-12-01T13:40:00+00:00')), now, 'Fable'),",
    "  'scope_name': poster.format_claude_limit_resets(status(fable('a')), now, 'Opus'),",
    "  'label_fallback': poster.format_claude_limit_resets(status(fable('a')), now),",
    "  'model_fallback': poster.format_claude_limit_resets(status(fable('a', label='One more reset')), now),",
    "  'excluded': poster.format_claude_limit_resets(status(",
    "      fable('paused', paused=True), fable('expired', ends='2026-11-01T00:00:00+00:00'), fable('zero', left=0),",
    "      grant('bool', ['seven_day'], left=True), grant('no-clears', None), grant('empty-clears', []),",
    "      grant('not-a-list', 'seven_day'), grant('junk', [None, 7, {}]), 'not-a-grant'), now, 'Fable'),",
    "  # A grant that clears the 5-hour session but no 7-day bucket is general.",
    "  'five_hour_only': poster.format_claude_limit_resets(status(GENERAL, grant('five-hour-only', ['five_hour'], ends='2026-11-20T13:40:00+00:00')), now, 'Fable'),",
    "  # A bucket that names a model wins over the account's scoped row; overage-included keeps the scoped name.",
    "  'named_bucket': poster.format_claude_limit_resets(status(",
    "      grant('opus', ['seven_day_opus'], label='One Opus reset'), fable('fable')), now, 'Fable'),",
    "  'unknown_bucket': poster.format_claude_limit_resets(status(grant('other', ['seven_day_cowork'], label='One reset')), now, 'Fable'),",
    "  'general_only': poster.format_claude_limit_resets(status(GENERAL, grant('no-end', ['seven_day'], ends=None)), now),",
    "  'ineligible': poster.format_claude_limit_resets(status(GENERAL, eligible=False), now),",
    "  'missing': poster.format_claude_limit_resets(None, now),",
    "}",
    "print(json.dumps(cases))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), {
    max: "Resets: **1** general (use within 24d 8h) · **3** Fable (use within 112d 18h)",
    team: "Resets: **1** general (use within 24d 8h) · **2** Fable (use within 112d 18h)",
    used: "Resets: **1** general (use within 24d 8h) · **1** Fable (use within 112d 18h)",
    deadlines: "Resets: **2** general (use within 3d 0h) · **2** Fable (use within 15d 0h)",
    scope_name: "Resets: **1** Opus (use within 112d 18h)",
    label_fallback: "Resets: **1** Fable (use within 112d 18h)",
    model_fallback: "Resets: **1** model (use within 112d 18h)",
    excluded: "Resets: **0** available",
    general_only: "Resets: **2** general (use within 24d 8h)",
    five_hour_only: "Resets: **2** general (use within 4d 0h)",
    named_bucket: "Resets: **1** Opus (use within 112d 18h) · **1** Fable (use within 112d 18h)",
    unknown_bucket: "Resets: **1** Fable (use within 112d 18h)",
    ineligible: null,
    missing: null,
  });
});

test("manual JSON posting never creates, writes, or changes the configured history database", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const sharedParent = path.join(workspace.homeDir, "shared-state");
  const historyPath = path.join(sharedParent, "usage.sqlite3");
  fs.mkdirSync(sharedParent);
  fs.chmodSync(sharedParent, 0o755);
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(historyPath), false);
  assert.equal(fs.existsSync(path.join(sharedParent, ".history.lock")), false);
  assertPosixMode(sharedParent, 0o755);
  assert.equal(api.requests.filter((request) => request.method === "POST").length, 1);

  // With an existing database and sidecars, the manual path may read history
  // but leaves every file byte-identical and creates none.
  const created = spawnSync(PYTHON, ["-c", [
    "import json, sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "connection.execute('CREATE TABLE snapshots (slot_utc TEXT PRIMARY KEY, generated_at TEXT NOT NULL, payload_json TEXT NOT NULL)')",
    "connection.execute('INSERT INTO snapshots VALUES (?, ?, ?)', ('2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z', json.dumps({'cards': [{'provider': 'codex', 'account': 'fixture', 'credits_balance': 5}]})))",
    "connection.commit()",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const digests = () => Object.fromEntries(fs.readdirSync(sharedParent).sort().map((name) => [
    name, crypto.createHash("sha256").update(fs.readFileSync(path.join(sharedParent, name))).digest("hex"),
  ]));
  const allSidecars = [".history.lock", "usage.sqlite3-journal", "usage.sqlite3-wal", "usage.sqlite3-shm"];
  for (const sidecars of [[".history.lock"], [".history.lock", "usage.sqlite3-journal"], allSidecars]) {
    for (const name of allSidecars) fs.rmSync(path.join(sharedParent, name), { force: true });
    for (const name of sidecars) fs.writeFileSync(path.join(sharedParent, name), `sidecar fixture ${name}\n`);
    const before = digests();
    const again = await runPoster(workspace);
    assert.equal(again.exitCode, 0, again.stderr || again.stdout);
    assert.deepEqual(digests(), before, `after a manual post with ${sidecars.join(", ")}`);
  }
  assert.equal(api.requests.filter((request) => request.method === "POST").length, 4);
});

test("missing or malformed Claude utilization is recorded as unavailable", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({
    usage: { five_hour: {}, seven_day: { utilization: "not-a-number" } },
  });
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });

  const result = await runPoster(workspace, { args: ["--collect-only"] });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const payloadProbe = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(connection.execute('select payload_json from snapshots').fetchone()[0])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(payloadProbe.status, 0, payloadProbe.stderr);
  assert.match(payloadProbe.stdout, /\"available\":false/);
  assert.doesNotMatch(payloadProbe.stdout, /\"used_percent\":0/);
});

// Anthropic's `limits` array, shaped like a live `/api/oauth/usage` response.
function claudeLimit(kind, percent, resetsAt, model = null, surface = null) {
  return {
    kind,
    group: kind === "session" ? "session" : "weekly",
    percent,
    severity: "normal",
    resets_at: resetsAt,
    scope: kind === "weekly_scoped" ? { model: model === null ? null : { id: null, display_name: model }, surface } : null,
    is_active: false,
  };
}

function claudeLegacyWindow(utilization, resetsAt) {
  return { utilization, resets_at: resetsAt, limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null };
}

const claudeFutureReset = (hours) => new Date(Date.now() + hours * 3_600_000 + 1_800_000).toISOString();

function postedClaudeValue(api) {
  return JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
}

test("scheduled poster shows Claude 7-day usage for all models and for Fable, and keeps them separate in history", async () => {
  const workspace = createWorkspace();
  const session = claudeFutureReset(3);
  const weekly = claudeFutureReset(100);
  const api = await startPosterApi({
    usage: {
      extra_usage: { is_enabled: false },
      five_hour: claudeLegacyWindow(45.0, session),
      seven_day: claudeLegacyWindow(39.0, weekly),
      seven_day_opus: null,
      seven_day_sonnet: null,
      limits: [
        claudeLimit("session", 45, session),
        claudeLimit("weekly_all", 39, weekly),
        claudeLimit("weekly_scoped", 40, weekly, "Fable"),
      ],
      weekly_scoped_shares: [{ limit_index: 2, used_percent_of_weekly: 20, allowance_percent_of_weekly: 50 }],
    },
  });
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });

  const result = await runPoster(workspace, {
    args: ["--scheduled"],
    env: { CCDM_USAGE_STATS_NOTIFY: "0" },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const lines = postedClaudeValue(api).split("\n");
  assert.equal(lines[0], "**claude** (Pro)");
  assert.match(lines[1], /^5-Hour: `\[#######\.{8}\]` \*\*45%\*\*  resets in 3h \d+m$/);
  assert.match(lines[2], /^7-Day \(all\): `\[######\.{9}\]` \*\*39%\*\*  resets in 4d 4h$/);
  assert.match(lines[3], /^7-Day \(Fable\): `\[######\.{9}\]` \*\*40%\*\*  resets in 4d 4h$/);
  assert.equal(lines.length, 4);

  const probe = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(connection.execute('select payload_json from snapshots').fetchone()[0])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  assert.doesNotMatch(probe.stdout, /fixture-oauth-token|weekly_scoped_shares|display_name/);
  const cards = JSON.parse(probe.stdout).cards.filter((card) => card.provider === "claude");
  assert.deepEqual(cards.map(({ window, scope, used_percent: used }) => ({ window, scope, used })), [
    { window: "5-hour", scope: undefined, used: 45 },
    { window: "7-day", scope: undefined, used: 39 },
    { window: "7-day (Fable)", scope: "Fable", used: 40 },
  ]);
  assert.equal(cards[2].resets_at, cards[1].resets_at);
  assert.match(cards[2].resets_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
});

test("poster shows a Max account's all-models and Fable weekly limits without a 5-hour row", async () => {
  const workspace = createWorkspace();
  const weekly = claudeFutureReset(50);
  const api = await startPosterApi({
    organization: { organization_type: "claude_max" },
    usage: {
      extra_usage: { is_enabled: false },
      five_hour: null,
      seven_day: claudeLegacyWindow(80.0, weekly),
      limits: [claudeLimit("weekly_all", 80, weekly), claudeLimit("weekly_scoped", 89, weekly, "Fable")],
    },
  });
  seedPosterWorkspace(workspace, api.baseUrl);

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const lines = postedClaudeValue(api).split("\n");
  assert.equal(lines[0], "**claude** (Claude Max)");
  assert.match(lines[1], /^7-Day \(all\): `\[############\.{3}\]` \*\*80%\*\*  resets in 2d 2h$/);
  assert.match(lines[2], /^7-Day \(Fable\): `\[#############\.{2}\]` \*\*89%\*\*  resets in 2d 2h$/);
  assert.equal(lines.length, 3);
});

test("poster keeps the legacy Claude rows when the limits array is missing or malformed", async () => {
  const weekly = claudeFutureReset(30);
  const cases = [
    // No `limits` at all: today's 5-Hour and 7-Day rows, unchanged labels.
    [{}, ["5-Hour: `[######.........]` **37%**", "7-Day: `[#########......]` **62%**"]],
    [{ limits: "not-a-list" }, ["5-Hour: `[######.........]` **37%**", "7-Day: `[#########......]` **62%**"]],
    [{ limits: { kind: "weekly_scoped" } }, ["5-Hour: `[######.........]` **37%**", "7-Day: `[#########......]` **62%**"]],
    // Legacy weekly field gone, but the limits array still reports the window.
    [
      { five_hour: null, seven_day: null, limits: [claudeLimit("weekly_all", 14, weekly), claudeLimit("weekly_scoped", 2, weekly, "Fable")] },
      [/^7-Day \(all\): `\[#{2}\.{13}\]` \*\*14%\*\*  resets in 1d 6h$/, /^7-Day \(Fable\): `\[\.{15}\]` \*\*2%\*\*  resets in 1d 6h$/],
    ],
    // Legacy five_hour gone: the 5-hour row comes from the `session` entry.
    [
      { five_hour: null, limits: [claudeLimit("session", 45, claudeFutureReset(2)), claudeLimit("weekly_all", 62, weekly)] },
      [/^5-Hour: `\[#######\.{8}\]` \*\*45%\*\*  resets in 2h \d+m$/, "7-Day: `[#########......]` **62%**"],
    ],
    // Legacy dicts present but with unusable utilization: the limits entries win.
    [
      {
        five_hour: claudeLegacyWindow(null, null),
        seven_day: claudeLegacyWindow("not-a-number", null),
        limits: [claudeLimit("session", 10, claudeFutureReset(2)), claudeLimit("weekly_all", 20, weekly)],
      },
      [/^5-Hour: `\[##\.{13}\]` \*\*10%\*\*  resets in 2h \d+m$/, /^7-Day: `\[###\.{12}\]` \*\*20%\*\*  resets in 1d 6h$/],
    ],
    // Both sources unusable: the row stays unavailable rather than 0%.
    [
      { five_hour: claudeLegacyWindow(null, null), limits: [claudeLimit("session", "bad", null)] },
      ["5-Hour: *unavailable*", "7-Day: `[#########......]` **62%**"],
    ],
  ];
  for (const [usage, expected] of cases) {
    const workspace = createWorkspace();
    const api = await startPosterApi({ usage: { extra_usage: { is_enabled: false }, ...usage } });
    seedPosterWorkspace(workspace, api.baseUrl);

    const result = await runPoster(workspace);

    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    const lines = postedClaudeValue(api).split("\n").slice(1);
    assert.equal(lines.length, expected.length, JSON.stringify(lines));
    expected.forEach((line, index) => (typeof line === "string" ? assert.equal(lines[index], line) : assert.match(lines[index], line)));
  }
});

test("poster ignores malformed and unknown Claude limit entries", async () => {
  const workspace = createWorkspace();
  const weekly = claudeFutureReset(30);
  const api = await startPosterApi({
    usage: {
      extra_usage: { is_enabled: false },
      limits: [
        null,
        "weekly_scoped",
        claudeLimit("monthly_scoped", 70, weekly, "Fable"),
        claudeLimit("weekly_scoped", 11, weekly, null, { id: "desktop" }),
        claudeLimit("weekly_scoped", 12, weekly, "Haiku", { id: "desktop" }),
        claudeLimit("weekly_scoped", 13, weekly, "   "),
        { ...claudeLimit("weekly_scoped", 14, weekly), scope: "Fable" },
        { ...claudeLimit("weekly_scoped", 15, weekly), scope: { model: { display_name: 42 }, surface: null } },
        claudeLimit("weekly_scoped", true, weekly, "Fable"),
        claudeLimit("weekly_scoped", 99, weekly, "fable"),
        claudeLimit("weekly_scoped", 33, weekly, "Opus `*4*`"),
      ],
    },
  });
  seedPosterWorkspace(workspace, api.baseUrl);

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.deepEqual(postedClaudeValue(api).split("\n").slice(1).map((line) => line.replace(/  resets in .*$/, "")), [
    "5-Hour: `[######.........]` **37%**",
    "7-Day (all): `[#########......]` **62%**",
    // A boolean percent is unavailable, never 1% or 0%; a later "fable" duplicate is dropped.
    "7-Day (Fable): *unavailable*",
    "7-Day (Opus 4): `[#####..........]` **33%**",
  ]);
});

test("Claude scoped limits validate percentages like utilization and clamp at the 0/100 boundary", () => {
  const probe = probePoster([
    "import json, math",
    "def scoped(percent, name='Fable'):",
    "    return {'kind': 'weekly_scoped', 'percent': percent, 'resets_at': '2026-11-20T19:59:59.955104+00:00', 'scope': {'model': {'id': None, 'display_name': name}, 'surface': None}}",
    "cases = [0, 100, -5, 250, 0.4, '40', True, False, None, 'nan', float('inf'), [1], {}]",
    "out = []",
    "for value in cases:",
    "    [entry] = poster._claude_scoped_limits({'limits': [scoped(value)]})",
    "    legacy = poster._claude_limit_entry('7-day', value, None)",
    "    out.append([entry['used_percent'], entry['available'], entry['status'], legacy['used_percent'], legacy['available']])",
    "print(json.dumps({",
    "  'cases': out,",
    "  'entry': poster._claude_scoped_limits({'limits': [scoped(100)]})[0],",
    "  'cards': poster._safe_history_cards([{'provider': 'claude', 'account': 'claude-p', 'limits': [",
    "      poster._claude_limit_entry('7-day', 0, None),",
    "      poster._claude_scoped_limits({'limits': [scoped(100)]})[0],",
    "  ]}]),",
    "  'none': poster._claude_scoped_limits({'limits': None}) + poster._claude_scoped_limits(None) + poster._claude_scoped_limits({}),",
    "}))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  assert.deepEqual(result.cases, [
    [0, true, "available", 0, true],
    [100, true, "available", 100, true],
    [0, true, "available", 0, true],
    [100, true, "available", 100, true],
    [0.4, true, "available", 0.4, true],
    [40, true, "available", 40, true],
    [null, false, "unavailable", null, false],
    [null, false, "unavailable", null, false],
    [null, false, "unavailable", null, false],
    [null, false, "unavailable", null, false],
    [null, false, "unavailable", null, false],
    [null, false, "unavailable", null, false],
    [null, false, "unavailable", null, false],
  ]);
  assert.deepEqual(result.entry, {
    window: "7-day (Fable)",
    scope: "Fable",
    used_percent: 100,
    available: true,
    status: "available",
    reason: null,
    resets_at: "2026-11-20T19:59:59.955104Z",
  });
  // History keeps the all-models and Fable series apart: distinct windows, and only the scoped card has `scope`.
  assert.deepEqual(result.cards, [
    { provider: "claude", account: "claude-p", window: "7-day", available: true, status: "available", used_percent: 0 },
    {
      provider: "claude", account: "claude-p", window: "7-day (Fable)", available: true, status: "available",
      scope: "Fable", used_percent: 100, resets_at: "2026-11-20T19:59:59.955104Z",
    },
  ]);
  assert.deepEqual(result.none, []);
});

test("history store preserves shared parents and rejects unsupported schemas and symlink paths", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const sharedParent = path.join(workspace.homeDir, "shared");
  const featureDir = path.join(sharedParent, "usage-stats");
  const historyPath = path.join(featureDir, "history.sqlite3");
  fs.mkdirSync(sharedParent);
  fs.chmodSync(sharedParent, 0o755);
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const collected = await runPoster(workspace, { args: ["--collect-only"] });
  assert.equal(collected.exitCode, 0, collected.stderr || collected.stdout);
  assertPosixMode(sharedParent, 0o755);
  assertPrivate(featureDir);

  const probe = (code, ...args) => spawnSync(PYTHON, ["-c", [
    "import importlib.util, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    code,
  ].join("\n"), path.join("scripts", "usage-stats-poster.py"), ...args], { encoding: "utf8" });
  const schemaDir = path.join(workspace.tmpDir, "schema");
  fs.mkdirSync(schemaDir, 0o700);
  protectDir(schemaDir);
  const unsupportedDb = path.join(schemaDir, "unsupported.sqlite3");
  const created = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1]); connection.execute('pragma user_version=99'); connection.commit()",
  ].join("\n"), unsupportedDb], { encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const schemaFailure = probe(
    "try:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error); raise SystemExit(1)",
    unsupportedDb,
  );
  assert.equal(schemaFailure.status, 1);
  assert.match(schemaFailure.stdout, /unsupported usage history schema version 99/);

  const legacyDb = path.join(schemaDir, "legacy-v0.sqlite3");
  const legacy = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "connection.executescript('CREATE TABLE snapshots (slot_utc TEXT PRIMARY KEY, generated_at TEXT NOT NULL, payload_json TEXT NOT NULL); CREATE TABLE posts (slot_utc TEXT PRIMARY KEY, posted_at TEXT NOT NULL, message_id TEXT NOT NULL); CREATE TABLE warnings (warning_key TEXT PRIMARY KEY, warned_at TEXT NOT NULL);')",
    "connection.execute(\"insert into snapshots values (?, ?, ?)\", ('2026-08-18T12:00:00Z', '2026-08-18T12:00:00Z', '{\\\"generated_at\\\":\\\"2026-08-18T12:00:00Z\\\",\\\"cards\\\":[]}'))",
    "connection.commit()",
  ].join("\n"), legacyDb], { encoding: "utf8" });
  assert.equal(legacy.status, 0, legacy.stderr);
  const migrated = probe(
    "try:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error); raise SystemExit(1)",
    legacyDb,
  );
  assert.equal(migrated.status, 0, migrated.stderr || migrated.stdout);
  const migrationProbe = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(connection.execute('pragma user_version').fetchone()[0])",
    "print(connection.execute('select payload_json from snapshots').fetchone()[0])",
  ].join("\n"), legacyDb], { encoding: "utf8" });
  assert.equal(migrationProbe.status, 0, migrationProbe.stderr);
  assert.match(migrationProbe.stdout, /^1\r?\n/);
  assert.match(migrationProbe.stdout, /cards/);

  const atomicInitialization = probe(
    "import sqlite3\nconnection = sqlite3.connect(':memory:')\ncreated = [0]\ndef authorize(action, arg1, arg2, database, source):\n if action == sqlite3.SQLITE_CREATE_TABLE:\n  created[0] += 1\n  if created[0] == 2:\n   return sqlite3.SQLITE_DENY\n return sqlite3.SQLITE_OK\nconnection.set_authorizer(authorize)\ntry:\n poster.HistoryStore._validate_schema(None, connection)\nexcept poster.PosterError as error:\n print(error)\nelse:\n raise SystemExit(2)\nconnection.set_authorizer(lambda *args: sqlite3.SQLITE_OK)\nprint(connection.execute(\"select count(*) from sqlite_master where type = 'table' and name not like 'sqlite_%'\").fetchone()[0])\nprint(connection.execute('pragma user_version').fetchone()[0])",
    path.join(schemaDir, "atomic-probe.sqlite3"),
  );
  assert.equal(atomicInitialization.status, 0, atomicInitialization.stderr);
  assert.match(atomicInitialization.stdout, /unable to initialize usage history schema atomically/);
  assert.match(atomicInitialization.stdout, /\r?\n0\r?\n0\s*$/);

  // Made ahead: on Windows protecting a new directory starts icacls, which needs os.open.
  const permissionDir = path.join(workspace.tmpDir, "permission");
  fs.mkdirSync(permissionDir, 0o700);
  protectDir(permissionDir);
  const deniedOpen = probe(
    "def denied(*args, **kwargs):\n raise PermissionError('fixture lock permission denied')\nposter.os.open = denied\ntry:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error); raise SystemExit(1)",
    path.join(permissionDir, "history.sqlite3"),
  );
  assert.equal(deniedOpen.status, 1);
  assert.match(deniedOpen.stdout, /unable to open usage history lock/);

  // Windows has no fchmod; the DACL of the new lock file comes from its directory.
  if (!WIN) {
    const deniedFchmod = probe(
      "closed = []\nreal_close = poster.os.close\ndef tracked_close(fd):\n closed.append(fd)\n return real_close(fd)\nposter.os.close = tracked_close\ndef denied(*args, **kwargs):\n raise PermissionError('fixture fchmod permission denied')\nposter.os.fchmod = denied\ntry:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error)\nprint('closed', len(closed))",
      path.join(workspace.tmpDir, "fchmod-permission", "history.sqlite3"),
    );
    assert.equal(deniedFchmod.status, 0);
    assert.match(deniedFchmod.stdout, /unable to open usage history lock/);
    assert.match(deniedFchmod.stdout, /closed 1/);
  }

  const deniedFlock = probe(
    "def denied(*args, **kwargs):\n raise PermissionError('fixture flock permission denied')\nposter.filelock.lock = denied\ntry:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error); raise SystemExit(1)",
    path.join(workspace.tmpDir, "flock-permission", "history.sqlite3"),
  );
  assert.equal(deniedFlock.status, 1);
  assert.match(deniedFlock.stdout, /unable to acquire usage history lock/);

  const deniedUnlock = probe(
    "closed = []\nreal_close = poster.os.close\ndef tracked_close(fd):\n closed.append(fd)\n return real_close(fd)\nposter.os.close = tracked_close\ndef deny_unlock(fd):\n raise PermissionError('fixture unlock permission denied')\nposter.filelock.unlock = deny_unlock\ntry:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error)\nprint('closed', len(closed))",
    path.join(workspace.tmpDir, "unlock-permission", "history.sqlite3"),
  );
  assert.equal(deniedUnlock.status, 0);
  assert.match(deniedUnlock.stdout, /unable to release usage history lock/);
  assert.match(deniedUnlock.stdout, /closed [2-9]/);

  const targetDir = path.join(workspace.tmpDir, "real-history");
  fs.mkdirSync(targetDir);
  const ancestorAlias = path.join(workspace.tmpDir, "history-alias");
  fs.symlinkSync(targetDir, ancestorAlias, "dir");
  const ancestorFailure = probe(
    "try:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error); raise SystemExit(1)",
    path.join(ancestorAlias, "history.sqlite3"),
  );
  assert.equal(ancestorFailure.status, 1);
  assert.match(ancestorFailure.stdout, /cannot contain symlink/);

  const lockDir = path.join(workspace.tmpDir, "lock-history");
  fs.mkdirSync(lockDir, 0o700);
  protectDir(lockDir);
  fs.symlinkSync(path.join(workspace.tmpDir, "lock-target"), path.join(lockDir, ".history.lock"));
  const lockFailure = probe(
    "try:\n with poster.HistoryStore(sys.argv[2]).locked(): pass\nexcept poster.PosterError as error:\n print(error); raise SystemExit(1)",
    path.join(lockDir, "history.sqlite3"),
  );
  assert.equal(lockFailure.status, 1);
  assert.match(lockFailure.stdout, /cannot contain symlink/);
});

test("dashboard image read failures are surfaced as PosterError", () => {
  const missingImage = path.join(os.tmpdir(), `ccdm-missing-dashboard-${process.pid}.png`);
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "from datetime import datetime, timezone",
    "try:",
    " poster.post_dashboard_to_discord({'discord_base_url': 'http://127.0.0.1:1', 'discord_channel_id': 'x'}, 'token', {'claude': sys.argv[2], 'codex': sys.argv[2]}, 'Claude usage')",
    "except poster.PosterError as error:",
    " print(error); raise SystemExit(0)",
    "raise SystemExit(2)",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py"), missingImage], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /unable to read rendered usage dashboard image/);
});

test("Codex structured metrics reject invalid percentages and preserve numeric reset epochs", () => {
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, json, math, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "invalid = []",
    "for value in (True, float('nan'), float('inf'), float('-inf'), 10 ** 1000, 'not-a-number'):",
    " metric = poster._metric_from_codex_rate_limits({'primary': {'usedPercent': value, 'resetsAt': 1735689600}}, 'fixture')",
    " invalid.append(metric['limits'][0])",
    "legacy = [poster.format_codex_rate_limits({'primary': {'usedPercent': value}}, 'fixture') for value in (True, float('nan'), float('inf'), float('-inf'), 10 ** 1000, 'not-a-number')]",
    "valid = poster._metric_from_codex_rate_limits({'primary': {'usedPercent': 25, 'resetsAt': 1735689600}}, 'fixture')",
    "safe = poster._safe_history_cards([{'provider': 'codex', 'account': 'fixture', 'limits': [{'window': '5-hour', 'available': True, 'used_percent': float('nan'), 'resets_at': 1735689600}]}])",
    "print(json.dumps({'invalid': invalid, 'legacy': legacy, 'valid': valid['limits'][0], 'safe': safe}))",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  for (const limit of result.invalid) {
    assert.equal(limit.available, false);
    assert.equal(limit.used_percent, null);
    assert.equal(limit.resets_at, "2025-01-01T00:00:00Z");
  }
  for (const text of result.legacy) {
    assert.match(text, /Weekly: \*unavailable\*/);
    assert.doesNotMatch(text, /(?:5-Hour|7-Day):/);
    assert.doesNotMatch(text, /\*\*\s*(?:0|1|100)%/);
  }
  assert.equal(result.valid.available, true);
  assert.equal(result.valid.used_percent, 25);
  assert.equal(result.valid.resets_at, "2025-01-01T00:00:00Z");
  assert.equal(result.safe[0].available, false);
  assert.equal(Object.hasOwn(result.safe[0], "used_percent"), false);
  assert.equal(result.safe[0].resets_at, "2025-01-01T00:00:00Z");
});

test("Codex dashboard metrics are weekly only and old SQLite cards are translated at render time", () => {
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "metric = poster._metric_from_codex_rate_limits({'primary': {'usedPercent': 12, 'windowDurationMins': 10080}, 'secondary': {'usedPercent': 99}}, 'fixture')",
    "current = {'generated_at': '2026-08-18T12:30:00Z', 'cards': poster._safe_history_cards([metric])}",
    "old = {'generated_at': '2026-08-18T12:20:00Z', 'cards': [{'provider': 'codex', 'account': 'fixture', 'window': '5-hour', 'available': True, 'used_percent': 10}]}",
    "payload = poster._provider_dashboard_input(current, [old], 'codex', [metric])",
    "print(json.dumps({'current': payload['cards'], 'history': payload['history'], 'old': old}))",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  assert.equal(result.current.length, 1);
  assert.equal(result.current[0].window, "Weekly");
  assert.equal(result.history[0].cards[0].window, "Weekly");
  assert.equal(result.old.cards[0].window, "5-hour");
});

test("history uses valid SQLite slots as the authoritative chronological timestamp", () => {
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, json, sqlite3, sys, tempfile",
    "from pathlib import Path",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "root = Path(tempfile.mkdtemp()); root.chmod(0o700); poster.ensure_private_dir(root)",
    "store = poster.HistoryStore(root / 'history.sqlite3')",
    "with store.locked() as connection:",
    " connection.execute(\"insert into snapshots values (?, ?, ?)\", ('2026-08-18T12:20:00Z', 'wrong', json.dumps({'generated_at': '2099-01-01T00:00:00Z', 'cards': []})) )",
    " connection.execute(\"insert into snapshots values (?, ?, ?)\", ('not-a-slot', 'wrong', json.dumps({'generated_at': '2026-01-01T00:00:00Z', 'cards': []})) )",
    " connection.execute(\"insert into snapshots values (?, ?, ?)\", ('2026-08-18T12:10:00Z', 'wrong', json.dumps({'generated_at': '1999-01-01T00:00:00Z', 'cards': []})) )",
    " connection.commit(); print(json.dumps([item['generated_at'] for item in store.history(connection)]))",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), ["2026-08-18T12:10:00Z", "2026-08-18T12:20:00Z"]);
});

test("Codex credits parse a decimal balance and render remaining credits compactly", () => {
  const probe = probePoster([
    "import json",
    "def limits(credits, used=40, reached=None, spend=False):",
    "    return {'planType': 'prolite', 'primary': {'usedPercent': used, 'windowDurationMins': 10080}, 'credits': credits,",
    "            'rateLimitReachedType': reached, 'spendControlReached': spend}",
    "def credits(balance, has=True, unlimited=False):",
    "    return {'hasCredits': has, 'unlimited': unlimited, 'balance': balance}",
    "balances = ['61285.3747500000', '1234567.5', '99.94', '12.25', '3.5', '0.004', '0', '-0', '-0.00', '-0.01', '-5', 'NaN', 'nan', 'Infinity', '1e400',",
    "            'abc', '', ' ', '1' * 41, True, False, None, 7, 2.5, float('nan'), float('inf'), -1, [], {}]",
    "out = {",
    "  'balances': [poster.format_codex_credits(limits(credits(value))) for value in balances],",
    "  'no_credits_object': poster.format_codex_credits(limits(None)),",
    "  'credits_not_dict': poster.format_codex_credits(limits('61285')),",
    "  'has_false_zero': poster.format_codex_credits(limits(credits('0', has=False))),",
    "  'has_false_none': poster.format_codex_credits(limits(credits(None, has=False))),",
    "  'has_false_positive': poster.format_codex_credits(limits(credits('25.5', has=False))),",
    "  'unlimited': poster.format_codex_credits(limits(credits(None, unlimited=True))),",
    "  'on_credits': poster.format_codex_credits(limits(credits('61285.37475'), used=100, reached='rate_limit_reached')),",
    "  'reached_by_percent': poster.format_codex_credits(limits(credits('10'), used=100)),",
    "  'reached_no_balance': poster.format_codex_credits(limits(credits('0'), used=100, reached='rate_limit_reached')),",
    "  'depleted': poster.format_codex_credits(limits(credits('0'), reached='workspace_member_credits_depleted')),",
    "  'spend': poster.format_codex_credits(limits(credits('5'), spend=True)),",
    "  'used': poster.format_codex_credits(limits(credits('61285.37')), {'24h': 1240.4, '7d': 8900}),",
    "  'used_week_unknown': poster.format_codex_credits(limits(credits('61285.37')), {'24h': 0.0, '7d': None}),",
    "  'used_none': poster.format_codex_credits(limits(credits('61285.37')), {'24h': None, '7d': None}),",
    "}",
    "print(json.dumps(out))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  assert.deepEqual(result.balances, [
    "Credits: **61,285** left", "Credits: **1,234,568** left", "Credits: **99.9** left", "Credits: **12.2** left",
    "Credits: **3.5** left", "Credits: **0** left", "Credits: **0** left",
    // "-0" is zero, never "-0".
    "Credits: **0** left", "Credits: **0** left",
    null, null, null, null, null, null, null, null, null, null, null, null, null,
    "Credits: **7** left", "Credits: **2.5** left", null, null, null, null, null,
  ]);
  assert.equal(result.no_credits_object, null);
  assert.equal(result.credits_not_dict, null);
  assert.equal(result.has_false_zero, null);
  assert.equal(result.has_false_none, null);
  assert.equal(result.has_false_positive, "Credits: **25.5** left");
  assert.equal(result.unlimited, "Credits: **unlimited**");
  assert.equal(result.on_credits, "Credits: **61,285** left · running on credits");
  assert.equal(result.reached_by_percent, "Credits: **10** left · running on credits");
  assert.equal(result.reached_no_balance, "Credits: **0** left");
  assert.equal(result.depleted, "Credits: **0** left · credits depleted");
  assert.equal(result.spend, "Credits: **5** left · spend limit reached");
  assert.equal(result.used, "Credits: **61,285** left · used 1,240 in 24h · 8,900 in 7d");
  assert.equal(result.used_week_unknown, "Credits: **61,285** left · used 0 in 24h");
  assert.equal(result.used_none, "Credits: **61,285** left");
});

test("Codex used credits sum balance decreases from history and skip top-ups and missing history", () => {
  const probe = probePoster([
    "import json, sqlite3, tempfile",
    "from datetime import datetime, timedelta, timezone",
    "from pathlib import Path",
    "now = datetime(2026, 11, 16, 12, 0, tzinfo=timezone.utc)",
    "ago = lambda **delta: now - timedelta(**delta)",
    "A = poster._codex_credit_account_key('fixture-account-a')",
    "B = poster._codex_credit_account_key('fixture-account-b')",
    "names = {A: 'A', B: 'B', None: None}",
    "points = [",
    "  (ago(days=7, minutes=10), 9000.0),  # older than the 7-day baseline: ignored",
    "  (ago(days=7), 5000.0), (ago(days=3), 4000.0),",
    "  (ago(hours=24), 3000.0), (ago(hours=12), 2500.0),",
    "  (ago(hours=6), 4500.0),  # a top-up: the increase is ignored",
    "  (ago(hours=1), 4200.0),",
    "]",
    "out = {",
    "  'used': poster._codex_credits_used(points, 4000.0, now),",
    "  'missing': poster._codex_credits_used([], 4000.0, now),",
    "  # History that starts inside a window has no baseline for it yet.",
    "  'partial': poster._codex_credits_used([(ago(hours=20), 4100.0)], 4000.0, now),",
    "  # A sleep across the window start still has an older baseline (here 5h before it).",
    "  'baseline_before_gap': poster._codex_credits_used([(ago(hours=29), 4300.0), (ago(hours=2), 4100.0)], 4000.0, now),",
    "  # A baseline more than 6 hours before the window start is too old.",
    "  'baseline_too_old': poster._codex_credits_used([(ago(hours=31), 4300.0), (ago(hours=2), 4100.0)], 4000.0, now),",
    "  'unchanged': poster._codex_credits_used([(ago(hours=24), 4000.0), (ago(hours=1), 4000.0)], 4000.0, now),",
    "  'key': [A, len(A), A == poster._codex_credit_account_key('fixture-account-a'), A != B,",
    "          poster._codex_credit_account_key(''), poster._codex_credit_account_key(None), poster._codex_credit_account_key(7)],",
    "}",
    "root = Path(tempfile.mkdtemp()); root.chmod(0o700); poster.ensure_private_dir(root)",
    "db = root / 'history.sqlite3'",
    "out['missing_db'] = poster.read_codex_credit_history(db, ago(days=8))",
    "out['missing_db_created'] = db.exists()",
    "def live(balance, key=None):",
    "    limits = {'primary': {'usedPercent': 100, 'windowDurationMins': 10080}, 'credits': {'hasCredits': True, 'unlimited': False, 'balance': balance}}",
    "    if key: limits['creditAccountKey'] = key",
    "    return limits",
    "metric = poster._metric_from_codex_rate_limits(live('4000.25', A), 'codex-iv-large', now=now)",
    "out['metric_balance'] = [metric['credits_balance'], names[metric['credits_account']]]",
    "out['first_text'] = metric['text']",
    "store = poster.HistoryStore(db)",
    "def card(balance, key=A, **extra):",
    "    return {'provider': 'codex', 'account': 'codex-iv-large', 'window': 'Weekly', 'credits_balance': balance, 'credits_account': key, **extra}",
    "with store.locked() as connection:",
    "    for at, balance in points:",
    "        cards = [card(balance, available=True, status='available', used_percent=50.0), card(1.0, window='Other'),",
    "                 {'provider': 'claude', 'account': 'codex-iv-large', 'window': '7-day', 'credits_balance': 99.0},",
    "                 {'provider': 'codex', 'account': 'other', 'window': 'Weekly', 'credits_balance': True}]",
    "        store.write_snapshot(connection, at, {'generated_at': poster._iso_utc(at), 'cards': cards})",
    "    # Another account's balance under the same label, a keyless balance, and a bad key.",
    "    store.write_snapshot(connection, ago(hours=3), {'generated_at': 'x', 'cards': [card(61285.0, B)]})",
    "    store.write_snapshot(connection, ago(hours=2), {'generated_at': 'x', 'cards': [card(9999.0, None)]})",
    "    store.write_snapshot(connection, ago(hours=4), {'generated_at': 'x', 'cards': [card(8888.0, 'NOT-A-KEY')]})",
    "    store.write_snapshot(connection, ago(minutes=30), {'generated_at': 'x', 'cards': [card(float('nan'))]})",
    "    connection.execute(\"insert into snapshots values ('2026-11-16T11:40:00Z', 'x', 'not json')\")",
    "    connection.commit()",
    "history = poster.read_codex_credit_history(db, ago(days=7, hours=6))",
    "out['history'] = {account: [[poster._iso_utc(at), value, names.get(key, key)] for at, value, key in rows] for account, rows in history.items()}",
    "metric = poster._metric_from_codex_rate_limits(live('4000', A), 'codex-iv-large', credit_history=history, now=now)",
    "out['text'] = metric['text']",
    "out['cards'] = [{**c, 'credits_account': names.get(c.get('credits_account'))} for c in poster._safe_history_cards([metric])]",
    "# The home switched to account B under the same label: A's 61,285-style history is never diffed into B.",
    "switched = poster._metric_from_codex_rate_limits(live('500', B), 'codex-iv-large', credit_history=history, now=now)",
    "out['switched'] = [switched['text'].split('\\n')[2], names[poster._safe_history_cards([switched])[0]['credits_account']]]",
    "# A live read without an account id is not comparable with any stored series.",
    "keyless = poster._metric_from_codex_rate_limits(live('4000'), 'codex-iv-large', credit_history=history, now=now)",
    "out['keyless'] = [keyless['text'].split('\\n')[2], poster._safe_history_cards([keyless])[0]]",
    "stale = poster._metric_from_codex_rate_limits({'primary': {'usedPercent': 10}, 'credits': {'hasCredits': True, 'balance': '12'}, 'creditAccountKey': A}, 'codex-iv-large', 'local_session', credit_history=history, now=now)",
    "out['stale'] = [stale.get('credits_balance'), stale['text'], poster._safe_history_cards([stale])]",
    "(root / 'corrupt.sqlite3').write_text('not a database')",
    "out['corrupt'] = poster.read_codex_credit_history(root / 'corrupt.sqlite3', ago(days=8))",
    "out['directory'] = poster.read_codex_credit_history(root, ago(days=8))",
    "out['relative'] = poster.read_codex_credit_history('history.sqlite3', ago(days=8))",
    "print(json.dumps(out))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  // 24h: baseline 3000 -> 2500 (500), top-up to 4500 ignored, 4500 -> 4200 (300), 4200 -> 4000 now (200).
  // 7d: baseline 5000 -> 4000 -> 3000 (2000) plus the same 1000.
  assert.deepEqual(result.used, { "24h": 1000, "7d": 3000 });
  assert.deepEqual(result.missing, { "24h": null, "7d": null });
  assert.deepEqual(result.partial, { "24h": null, "7d": null });
  assert.deepEqual(result.baseline_before_gap, { "24h": 300, "7d": null });
  assert.deepEqual(result.baseline_too_old, { "24h": null, "7d": null });
  assert.deepEqual(result.unchanged, { "24h": 0, "7d": null });
  assert.match(result.key[0], /^[0-9a-f]{16}$/);
  assert.deepEqual(result.key.slice(1), [16, true, true, null, null, null]);
  assert.doesNotMatch(probe.stdout, /fixture-account-[ab]/);
  assert.deepEqual(result.missing_db, {});
  assert.equal(result.missing_db_created, false);
  assert.deepEqual(result.metric_balance, [4000.25, "A"]);
  assert.equal(result.first_text.split("\n")[2], "Credits: **4,000** left · running on credits");
  // One balance per label per snapshot, Codex only, malformed rows and values skipped; bad keys read as none.
  assert.deepEqual(result.history, {
    "codex-iv-large": [
      ["2026-11-09T11:50:00Z", 9000, "A"], ["2026-11-09T12:00:00Z", 5000, "A"], ["2026-11-13T12:00:00Z", 4000, "A"],
      ["2026-11-15T12:00:00Z", 3000, "A"], ["2026-11-16T00:00:00Z", 2500, "A"], ["2026-11-16T06:00:00Z", 4500, "A"],
      ["2026-11-16T08:00:00Z", 8888, null], ["2026-11-16T09:00:00Z", 61285, "B"], ["2026-11-16T10:00:00Z", 9999, null],
      ["2026-11-16T11:00:00Z", 4200, "A"],
    ],
  });
  // Only account A's balances are compared, so B's and keyless points change nothing.
  assert.equal(
    result.text.split("\n")[2],
    "Credits: **4,000** left · used 1,000 in 24h · 3,000 in 7d · running on credits",
  );
  assert.deepEqual(result.cards, [{
    provider: "codex", account: "codex-iv-large", window: "Weekly", available: true, status: "available",
    used_percent: 100, credits_balance: 4000, credits_account: "A",
  }]);
  assert.deepEqual(result.switched, ["Credits: **500** left · running on credits", "B"]);
  assert.equal(result.keyless[0], "Credits: **4,000** left · running on credits");
  assert.equal(result.keyless[1].credits_balance, 4000);
  assert.equal(Object.hasOwn(result.keyless[1], "credits_account"), false);
  // A session-file balance is shown but never recorded or compared.
  assert.equal(result.stale[0], null);
  assert.match(result.stale[1], /\nCredits: \*\*12\*\* left$/);
  assert.equal(Object.hasOwn(result.stale[2][0], "credits_balance"), false);
  assert.equal(Object.hasOwn(result.stale[2][0], "credits_account"), false);
  assert.deepEqual(result.corrupt, {});
  assert.deepEqual(result.directory, {});
  assert.deepEqual(result.relative, {});
});

test("legacy Codex 5-hour and 7-day cards collapse to one weekly 7-day value", () => {
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "snapshot = {'cards': [{'provider': 'codex', 'account': 'one', 'window': '5-hour', 'used_percent': 8}, {'provider': 'codex', 'account': 'one', 'window': '7-day', 'used_percent': 77}]}",
    "payload = poster._provider_dashboard_input(snapshot, [snapshot], 'codex', [])",
    "print(json.dumps(payload['cards']))",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const cards = JSON.parse(probe.stdout);
  assert.equal(cards.length, 1);
  assert.deepEqual([cards[0].window, cards[0].used_percent], ["Weekly", 77]);
});

test("Claude API estimate notes retain only local costs, counts, and status", () => {
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "note = poster._claude_api_dashboard_note('Example/API', {'status': 'estimated_local', 'today_cost': 1.25, 'month_cost': 3.5, 'today_requests': 2, 'month_requests': 4})",
    "cards = poster._safe_history_cards([{'provider': 'claude', 'account': 'Example/API', 'limits': [], 'dashboard_note': note}])",
    "print(json.dumps({'note': note, 'cards': cards}))",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const { note, cards } = JSON.parse(probe.stdout);
  assert.match(note.title, /Example·API/);
  assert.match(note.lines.join("\n"), /Today  \$1\.2500 · 2 requests/);
  assert.match(note.lines.join("\n"), /This month  \$3\.5000 · 4 requests/);
  assert.match(note.lines.join("\n"), /no rate-limit graph/);
  assert.deepEqual(cards, []);
});

test("missing Claude API config keeps the unavailable/manual status", () => {
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, json, sys",
    "from pathlib import Path",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "estimate = poster.get_claude_api_estimate(Path('/definitely-missing-ccdm-api-config'))",
    "print(json.dumps({'status': estimate['status'], 'text': poster.get_claude_api_stats(Path('/definitely-missing-ccdm-api-config'), 'Fixture', estimate=estimate), 'note': poster._claude_api_dashboard_note('Fixture', estimate)}))",
  ].join("\n"), path.join("scripts", "usage-stats-poster.py")], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  assert.equal(result.status, "unavailable");
  assert.match(result.text, /Unable to read local usage/);
  assert.match(result.note.lines.join("\n"), /Local usage unavailable/);
});

test("poster labels each Claude home with its claude_accounts alias, else claude / the folder name", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const teamDir = path.join(workspace.homeDir, ".claude-team");
  const otherDir = path.join(workspace.homeDir, ".claude-other");
  for (const dir of [teamDir, otherDir]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".claude.json"), `${JSON.stringify({ oauthAccount: { organizationName: "Fixture Org" } })}\n`);
  }
  seedPosterWorkspace(workspace, api.baseUrl);
  // The default home and .claude-team have aliases (one written as an absolute
  // path); .claude-other has none, and a malformed entry is ignored.
  fs.writeFileSync(path.join(workspace.repoDir, "registry.json"), `${JSON.stringify({
    claude_accounts: { "claude-main": "~/.claude", "claude-work": teamDir, "broken": 42 },
    projects: {},
  }, null, 2)}\n`);
  const state = readState(workspace.stateDir);
  for (const dir of [teamDir, otherDir]) state.fixtures.security.credentials[serviceFor(dir)] = { claudeAiOauth: { accessToken: "fixture-oauth-token" } };
  writeState(state, workspace.stateDir);

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
  assert.deepEqual(claudeValue.split("\n\n").map((block) => block.split("\n")[0].replace(/^\*\*([^*]+)\*\*.*$/, "$1")), [
    "claude-main", "claude-other", "claude-work",
  ]);
});

test("poster discovers labeled extra Claude OAuth config directories with derived Keychain services", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const emailDir = path.join(workspace.homeDir, ".claude-email");
  const organizationDir = path.join(workspace.homeDir, ".claude-organization");
  fs.mkdirSync(emailDir);
  fs.mkdirSync(organizationDir);
  fs.writeFileSync(
    path.join(emailDir, ".claude.json"),
    `${JSON.stringify({ oauthAccount: { emailAddress: "Fixture@Example.test" } })}\n`,
  );
  fs.writeFileSync(
    path.join(organizationDir, ".claude.json"),
    `${JSON.stringify({ oauthAccount: { organizationName: "Fixture Organization" } })}\n`,
  );
  fs.mkdirSync(path.join(workspace.homeDir, ".claude-malformed"));
  fs.writeFileSync(path.join(workspace.homeDir, ".claude-malformed", ".claude.json"), "{broken\n");
  fs.writeFileSync(path.join(workspace.homeDir, ".claude-not-a-directory"), "fixture\n");
  seedPosterWorkspace(workspace, api.baseUrl);

  const emailService = serviceFor(emailDir);
  const organizationService = serviceFor(organizationDir);
  const state = readState(workspace.stateDir);
  state.fixtures.security.credentials[emailService] = {
    claudeAiOauth: { accessToken: "fixture-oauth-token" },
  };
  state.fixtures.security.credentials[organizationService] = {
    claudeAiOauth: { accessToken: "fixture-oauth-token" },
  };
  writeState(state, workspace.stateDir);

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const claudeValue = JSON.parse(post.body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*claude\*\* \(Pro\)/);
  assert.match(claudeValue, /\*\*claude-email\*\* \(Pro\)/);
  assert.match(claudeValue, /\*\*claude-organization\*\* \(Pro\)/);
  assert.deepEqual(
    readState(workspace.stateDir).fixtures.security.invocations.map((entry) => entry.service),
    [serviceFor(path.join(workspace.homeDir, ".claude")), "Claude Code-credentials", emailService, organizationService],
  );
  assert.deepEqual(
    api.requests.filter((request) => request.method === "GET").map((request) => request.path),
    [
      "/api/oauth/profile",
      "/api/oauth/usage",
      "/api/oauth/profile",
      "/api/oauth/usage",
      "/api/oauth/profile",
      "/api/oauth/usage",
    ],
  );
});

test("poster gives each Claude OAuth HTTP 401 an account-specific login action", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({
    unauthorizedTokens: ["fixture-personal-401", "fixture-login-401", "fixture-refresh-401"],
  });
  const loginDir = path.join(workspace.homeDir, ".claude-login");
  const refreshDir = path.join(workspace.homeDir, ".claude-refresh");
  fs.mkdirSync(loginDir);
  fs.mkdirSync(refreshDir);
  fs.writeFileSync(
    path.join(loginDir, ".claude.json"),
    `${JSON.stringify({ oauthAccount: { organizationName: "Fixture Login" } })}\n`,
  );
  fs.writeFileSync(
    path.join(refreshDir, ".claude.json"),
    `${JSON.stringify({ oauthAccount: { organizationName: "Fixture Refresh" } })}\n`,
  );
  seedPosterWorkspace(workspace, api.baseUrl);
  const loginService = serviceFor(loginDir);
  const refreshService = serviceFor(refreshDir);
  const state = readState(workspace.stateDir);
  state.fixtures.security.credentials = {
    "Claude Code-credentials": {
      claudeAiOauth: { accessToken: "fixture-personal-401" },
    },
    [loginService]: {
      claudeAiOauth: { accessToken: "fixture-login-401" },
    },
    [refreshService]: {
      claudeAiOauth: { accessToken: "fixture-refresh-401", refreshToken: "fixture-refresh-token" },
    },
  };
  writeState(state, workspace.stateDir);

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const claudeValue = JSON.parse(post.body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*claude\*\*[\s\S]*Needs re-login: `CLAUDE_CONFIG_DIR=~\/\.claude claude \/login`/);
  assert.match(claudeValue, /\*\*claude-login\*\*[\s\S]*Needs re-login: `CLAUDE_CONFIG_DIR=~\/\.claude-login claude \/login`/);
  assert.match(claudeValue, /\*\*claude-refresh\*\*[\s\S]*Auth expired — start a session on this account to refresh/);
  assert.deepEqual(
    readState(workspace.stateDir).fixtures.security.invocations.map((entry) => entry.service),
    [serviceFor(path.join(workspace.homeDir, ".claude")), "Claude Code-credentials", loginService, refreshService],
  );
  assert.equal(api.requests.filter((request) => request.method === "GET").length, 3);
});

async function runPosterWithDefaultHomeCredentials(credentialsFor) {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  const hashedService = serviceFor(path.join(workspace.homeDir, ".claude"));
  updateState(workspace.stateDir, (state) => {
    state.fixtures.security.credentials = credentialsFor(hashedService);
  });

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  return {
    claudeValue: JSON.parse(post.body).embeds[0].fields[0].value,
    oauthAuthorizations: api.requests
      .filter((request) => request.method === "GET")
      .map((request) => request.authorization),
  };
}

test("poster reads a default-home login saved only in the hashed Keychain item", async () => {
  const { claudeValue, oauthAuthorizations } = await runPosterWithDefaultHomeCredentials((hashedService) => ({
    [hashedService]: { claudeAiOauth: { accessToken: "fixture-oauth-token" } },
  }));

  assert.match(claudeValue, /\*\*claude\*\* \(Pro\)/);
  assert.deepEqual(oauthAuthorizations, ["Bearer fixture-oauth-token", "Bearer fixture-oauth-token"]);
});

test("poster uses whichever default-home Keychain item expires last", async () => {
  const past = Date.now() - 60 * 60 * 1000;
  const future = Date.now() + 60 * 60 * 1000;
  const stale = {
    claudeAiOauth: { accessToken: "fixture-stale-token", refreshToken: "fixture-refresh-token", expiresAt: past },
  };
  const fresh = { claudeAiOauth: { accessToken: "fixture-oauth-token", expiresAt: future } };

  for (const credentialsFor of [
    (hashedService) => ({ [hashedService]: stale, "Claude Code-credentials": fresh }),
    (hashedService) => ({ [hashedService]: fresh, "Claude Code-credentials": stale }),
  ]) {
    const { claudeValue, oauthAuthorizations } = await runPosterWithDefaultHomeCredentials(credentialsFor);
    assert.match(claudeValue, /\*\*claude\*\* \(Pro\)/);
    assert.doesNotMatch(claudeValue, /expired/);
    assert.deepEqual(oauthAuthorizations, ["Bearer fixture-oauth-token", "Bearer fixture-oauth-token"]);
  }

  // Without expiry data neither item is known to be fresher, so the hashed one wins.
  const { oauthAuthorizations } = await runPosterWithDefaultHomeCredentials((hashedService) => ({
    [hashedService]: { claudeAiOauth: { accessToken: "fixture-oauth-token" } },
    "Claude Code-credentials": { claudeAiOauth: { accessToken: "fixture-other-token" } },
  }));
  assert.deepEqual(oauthAuthorizations, ["Bearer fixture-oauth-token", "Bearer fixture-oauth-token"]);
});

test("poster falls back to the other unexpired Keychain item when the API rejects a token", async () => {
  const revoked = {
    claudeAiOauth: { accessToken: "fixture-revoked-token", expiresAt: Date.now() + 2 * 60 * 60 * 1000 },
  };
  const fallback = await runPosterWithDefaultHomeCredentials((hashedService) => ({
    [hashedService]: revoked,
    "Claude Code-credentials": {
      claudeAiOauth: { accessToken: "fixture-oauth-token", expiresAt: Date.now() + 60 * 60 * 1000 },
    },
  }));
  assert.match(fallback.claudeValue, /\*\*claude\*\* \(Pro\)/);
  assert.deepEqual(fallback.oauthAuthorizations, [
    "Bearer fixture-revoked-token",
    "Bearer fixture-oauth-token",
    "Bearer fixture-oauth-token",
  ]);

  // An expired fallback is not tried; the rejected token's own action is reported.
  const noFallback = await runPosterWithDefaultHomeCredentials((hashedService) => ({
    [hashedService]: revoked,
    "Claude Code-credentials": {
      claudeAiOauth: { accessToken: "fixture-oauth-token", expiresAt: Date.now() - 60 * 60 * 1000 },
    },
  }));
  assert.match(noFallback.claudeValue, /\*\*claude\*\*[\s\S]*Needs re-login: `CLAUDE_CONFIG_DIR=~\/\.claude claude \/login`/);
  assert.deepEqual(noFallback.oauthAuthorizations, ["Bearer fixture-revoked-token"]);
});

test("poster reports each Claude home only with a login that belongs to its account", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({ accounts: { "fixture-work-token": "work@example.test" } });
  const future = Date.now() + 60 * 60 * 1000;
  const defaultDir = path.join(workspace.homeDir, ".claude");
  const workDir = path.join(workspace.homeDir, ".claude-work");
  const otherDir = path.join(workspace.homeDir, ".claude-other");
  for (const [dir, email] of [[defaultDir, "fixture@example.test"], [workDir, "Work@Example.test"], [otherDir, "other@example.test"]]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude.json"), `${JSON.stringify({ oauthAccount: { emailAddress: email } })}\n`);
  }
  seedPosterWorkspace(workspace, api.baseUrl);
  const state = readState(workspace.stateDir);
  // The plain item holds the work login and expires last; the work home's own item has expired.
  state.fixtures.security.credentials = {
    [serviceFor(defaultDir)]: { claudeAiOauth: { accessToken: "fixture-oauth-token", expiresAt: future } },
    "Claude Code-credentials": { claudeAiOauth: { accessToken: "fixture-work-token", expiresAt: future + 60_000 } },
    [serviceFor(workDir)]: {
      claudeAiOauth: { accessToken: "fixture-expired-token", refreshToken: "fixture-refresh-token", expiresAt: Date.now() - 1000 },
    },
    [serviceFor(otherDir)]: { claudeAiOauth: { accessToken: "fixture-oauth-token", expiresAt: future } },
  };
  writeState(state, workspace.stateDir);

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const claudeValue = JSON.parse(post.body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*claude\*\* \(Pro\)\n5-Hour: `[^`]*` \*\*37%\*\*/);
  assert.match(claudeValue, /\*\*claude-work\*\* \(Pro\)\n5-Hour: `[^`]*` \*\*5%\*\*/);
  // A home whose account has no readable login is never shown another account's usage.
  assert.match(claudeValue, /\*\*claude-other\*\*\n\*Needs re-login: `CLAUDE_CONFIG_DIR=~\/\.claude-other claude \/login`\*/);
  assert.doesNotMatch(claudeValue, /Personal|@example/);
  // The shared plain item is read from the Keychain once per run.
  const reads = readState(workspace.stateDir).fixtures.security.invocations.map((entry) => entry.service);
  assert.equal(reads.filter((service) => service === "Claude Code-credentials").length, 1);
});

test("poster uses N/A when the Claude organization value is malformed", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({ organization: ["not", "an", "object"] });
  seedPosterWorkspace(workspace, api.baseUrl);

  const result = await runPoster(workspace, { cwd: workspace.tmpDir });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  assert.match(JSON.parse(post.body).embeds[0].fields[0].value, /^\*\*claude\*\* \(N\/A\)/);
});

test("poster falls back when Codex JSON-RPC returns a non-object response", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const codexHome = path.join(workspace.homeDir, ".codex-non-object");
  fs.mkdirSync(codexHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "codex-non-object": codexHome },
      default_codex_account: "codex-non-object",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: { mode: "non-object" },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /\*\*codex-non-object\*\*/);
  assert.match(codexValue, /Live rate limits unavailable; no recent usage data/);
});

test("poster reads Codex JSON-RPC lines already buffered above the descriptor", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const codexHome = path.join(workspace.homeDir, ".codex-buffered");
  fs.mkdirSync(codexHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "codex-buffered": codexHome },
      default_codex_account: "codex-buffered",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: {
      mode: "buffered",
      result: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 27 } } },
    },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /\*\*codex-buffered\*\* \(ChatGPT\)/);
  assert.match(codexValue, /27%/);
});

test("poster reports named Codex Accounts in default-first alphabetical order", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const defaultHome = path.join(workspace.homeDir, ".codex-default");
  const alphaHome = path.join(workspace.homeDir, ".codex-alpha");
  const premiumHome = path.join(workspace.homeDir, ".codex-premium");
  fs.mkdirSync(defaultHome);
  fs.mkdirSync(alphaHome);
  fs.mkdirSync(premiumHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: {
        "codex-premium": premiumHome,
        "codex-alpha": alphaHome,
        "codex-default": defaultHome,
      },
      default_codex_account: "codex-default",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  const nowSeconds = Math.floor(Date.now() / 1000);
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(defaultHome)]: {
      rateLimits: { planType: "chatgpt", primary: { usedPercent: 12 }, secondary: { usedPercent: 34 } },
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          { status: "available", expiresAt: nowSeconds + 9 * 86400 },
          { status: "available", expiresAt: nowSeconds + 3 * 86400 + 1800 },
          { status: "available", expiresAt: nowSeconds - 3600 },
          { status: "redeemed", expiresAt: nowSeconds + 86400 },
        ],
      },
    },
    [codexHomeKey(alphaHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 56 }, secondary: { usedPercent: 78 } } },
    [codexHomeKey(premiumHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 21 }, secondary: { usedPercent: 43 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const payload = JSON.parse(post.body);
  assert.deepEqual(
    readState(workspace.stateDir).fixtures.codex.stdioInvocations.map(({ env }) => path.basename(env.CODEX_HOME)),
    [".codex-default", ".codex-alpha", ".codex-premium"],
  );
  assert.deepEqual(payload.embeds[0].fields.map(({ name }) => name), ["Claude Code", "Codex"]);
  const codexValue = payload.embeds[0].fields[1].value;
  assert.deepEqual(
    [...codexValue.matchAll(/\*\*(codex-[^*]+)\*\*/g)].map(([, label]) => label),
    ["codex-default", "codex-alpha", "codex-premium"],
  );
  assert.match(codexValue, /\*\*codex-default\*\* \(ChatGPT\)[\s\S]*Weekly:.*34%/);
  assert.match(codexValue, /\*\*codex-alpha\*\* \(ChatGPT\)[\s\S]*Weekly:.*78%/);
  assert.match(codexValue, /\*\*codex-premium\*\* \(ChatGPT\)[\s\S]*Weekly:.*43%/);
  assert.doesNotMatch(codexValue, /(?:5-Hour|7-Day):/);
  assert.match(codexValue, /\*\*codex-default\*\*[\s\S]*Full resets available: \*\*2\*\*  use within 3d 0h\n/);
});

test("poster terminates a Codex process when stdout setup fails", async () => {
  const workspace = createWorkspace();
  const probe = path.join(workspace.repoDir, "codex-fd-cleanup-probe.py");
  fs.writeFileSync(
    probe,
    `#!/usr/bin/env python3
import runpy
import sys
from pathlib import Path

poster = runpy.run_path("scripts/usage-stats-poster.py", run_name="poster_fd_cleanup_probe")

class BrokenStdout:
    def fileno(self):
        raise OSError("fixture stdout fd failure")

class FakeStdin:
    def close(self):
        pass

class FakeProcess:
    def __init__(self):
        self.pid = 4242
        self.stdin = FakeStdin()
        self.stdout = BrokenStdout()
        self.terminated = 0
        self.killed = 0

    def terminate(self):
        self.terminated += 1

    def kill(self):
        self.killed += 1

    def wait(self, timeout=None):
        return 0

process = FakeProcess()
poster["subprocess"].Popen = lambda *args, **kwargs: process
tree_kills = []
poster["proc"].kill_tree = tree_kills.append
poster["exe"].codex = lambda: {"command": "codex.exe", "args": [], "env": {}}
assert poster["read_codex_rate_limits"](Path("/fixture/codex")) is None
if sys.platform == "win32":
    assert tree_kills == [4242]
else:
    assert process.terminated == 1
    assert process.killed == 0
print("fd cleanup verified")
`,
  );
  fs.chmodSync(probe, 0o755);

  const result = await runScript(workspace, "codex-fd-cleanup-probe.py");

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /fd cleanup verified/);
});

test("poster deduplicates named aliases that share a Codex Home", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const sharedHome = path.join(workspace.homeDir, ".codex-shared");
  const otherHome = path.join(workspace.homeDir, ".codex-other");
  fs.mkdirSync(sharedHome);
  fs.mkdirSync(otherHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: {
        "codex-zulu": sharedHome,
        "codex-default": sharedHome,
        "codex-alpha": otherHome,
      },
      default_codex_account: "codex-default",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(sharedHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 11 } } },
    [codexHomeKey(otherHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 22 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const payload = JSON.parse(post.body);
  const codexValue = payload.embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.deepEqual(
    [...codexValue.matchAll(/\*\*(codex-[^*]+)\*\*/g)].map(([, label]) => label),
    ["codex-default", "codex-alpha"],
  );
  assert.equal(readState(workspace.stateDir).fixtures.codex.stdioInvocations.length, 2);
  assert.match(codexValue, /\*\*codex-default\*\*[\s\S]*11%/);
  assert.doesNotMatch(codexValue, /codex-zulu/);
});

test("poster falls back to raw Codex Homes in a legacy registry", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const sharedHome = path.join(workspace.homeDir, ".codex-legacy");
  const projectHome = path.join(workspace.homeDir, ".codex-project");
  fs.mkdirSync(sharedHome);
  fs.mkdirSync(projectHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_home: sharedHome,
      projects: { project: { codex_home: projectHome, type: "codex" } },
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(sharedHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 31 } } },
    [codexHomeKey(projectHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 42 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.deepEqual(
    [...codexValue.matchAll(/\*\*(Legacy Codex Home(?: \d+)?)\*\*/g)].map(([, label]) => label),
    ["Legacy Codex Home", "Legacy Codex Home 2"],
  );
  assert.match(codexValue, /\*\*Legacy Codex Home\*\*[\s\S]*31%/);
  assert.match(codexValue, /\*\*Legacy Codex Home 2\*\*[\s\S]*42%/);
});

test("poster reports a missing configured Codex Home as unavailable", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const availableHome = path.join(workspace.homeDir, ".codex-available");
  const missingHome = path.join(workspace.homeDir, ".codex-missing");
  fs.mkdirSync(availableHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { available: availableHome, missing: missingHome },
      default_codex_account: "missing",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(availableHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 19 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /\*\*missing\*\*[\s\S]*Codex Home unavailable/);
  assert.match(codexValue, /\*\*available\*\*[\s\S]*19%/);
  assert.equal(readState(workspace.stateDir).fixtures.codex.stdioInvocations.length, 1);
});

test("poster falls back to recent Codex session tokens after a live rate-limit failure", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const codexHome = path.join(workspace.homeDir, ".codex-fallback");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  const secretLikeText = "fixture-secret-must-not-appear";
  fs.writeFileSync(
    path.join(codexHome, "sessions", "rollout-fixture.jsonl"),
    [
      "{partial",
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date().toISOString(),
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 321, detail: secretLikeText },
            total_token_usage: { total_tokens: 654 },
          },
        },
      }),
      JSON.stringify({ payload: { type: "token_count", info: "corrupt" } }),
    ].join("\n") + "\n",
  );
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "codex-fallback": codexHome },
      default_codex_account: "codex-fallback",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: { mode: "error" },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /\*\*codex-fallback\*\* \(Codex\)/);
  assert.match(codexValue, /Live rate limits unavailable/);
  assert.match(codexValue, /Last turn: \*\*321\*\* tokens/);
  assert.match(codexValue, /Session total: \*\*654\*\* tokens/);
  assert.doesNotMatch(codexValue, new RegExp(secretLikeText));
});

test("poster preserves stale rate-limit fallback age and ignores a newer malformed record", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const codexHome = path.join(workspace.homeDir, ".codex-stale-rate-limits");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  const now = Date.now();
  const staleTimestamp = new Date(now - 12 * 60 * 1000).toISOString();
  const newerTimestamp = new Date(now - 60 * 1000).toISOString();
  fs.writeFileSync(
    path.join(codexHome, "sessions", "rollout-fixture.jsonl"),
    [
      JSON.stringify({
        type: "event_msg",
        timestamp: staleTimestamp,
        payload: {
          type: "token_count",
          rate_limits: { planType: "chatgpt", primary: { usedPercent: 28 } },
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: newerTimestamp,
        payload: { type: "token_count", rate_limits: { primary: {} } },
      }),
    ].join("\n") + "\n",
  );
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "codex-stale-rate-limits": codexHome },
      default_codex_account: "codex-stale-rate-limits",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: { mode: "error" },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /28%/);
  assert.match(codexValue, /\*1[01-3]m ago\*/);
});

test("poster preserves stale token-count fallback age markers", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const codexHome = path.join(workspace.homeDir, ".codex-stale-token-count");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  const staleTimestamp = new Date(Date.now() - 11 * 60 * 1000).toISOString();
  fs.writeFileSync(
    path.join(codexHome, "sessions", "rollout-fixture.jsonl"),
    `${JSON.stringify({
      type: "event_msg",
      timestamp: staleTimestamp,
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: 321 },
          total_token_usage: { total_tokens: 654 },
        },
      },
    })}\n`,
  );
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "codex-stale-token-count": codexHome },
      default_codex_account: "codex-stale-token-count",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: { mode: "error" },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /Last turn: \*\*321\*\* tokens/);
  assert.match(codexValue, /\*1[01-3]m ago\*/);
});

test("poster discovers only registry Codex Homes, not ROOT_CODEX_HOME", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const configuredHome = path.join(workspace.homeDir, ".codex-configured");
  const leakedHome = path.join(workspace.homeDir, ".codex-leaked");
  fs.mkdirSync(configuredHome);
  fs.mkdirSync(leakedHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { configured: configuredHome },
      default_codex_account: "configured",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(configuredHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 17 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: {
      CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath,
      ROOT_CODEX_HOME: leakedHome,
    },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const invocations = readState(workspace.stateDir).fixtures.codex.stdioInvocations;
  assert.deepEqual(invocations.map(({ env }) => path.basename(env.CODEX_HOME)), [".codex-configured"]);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.match(codexValue, /\*\*configured\*\*[\s\S]*17%/);
  assert.doesNotMatch(codexValue, /leaked/);
});

test("poster reports malformed named Codex registry fields instead of degrading silently", async () => {
  const api = await startPosterApi();
  const cases = [
    {
      registry: { codex_accounts: [], default_codex_account: null },
      error: /codex_accounts must be an object mapping aliases to paths/,
    },
    {
      registry: { codex_accounts: { configured: "/fixture/codex" }, default_codex_account: 42 },
      error: /default_codex_account must be a non-empty alias or null/,
    },
    {
      registry: { codex_accounts: { configured: "/fixture/codex" }, default_codex_account: "missing" },
      error: /default_codex_account refers to unknown alias 'missing'/,
    },
    {
      registry: {
        codex_accounts: { configured: "/fixture/codex" },
        default_codex_account: "configured",
        codex_home: "/fixture/raw",
      },
      error: /cannot set both default_codex_account and top-level codex_home at the same scope/,
    },
    {
      registry: {
        codex_accounts: { configured: "/fixture/codex" },
        projects: { project: { codex_account: "missing" } },
      },
      error: /project 'project' codex_account refers to unknown alias 'missing'/,
    },
    {
      registry: {
        codex_accounts: { configured: "/fixture/codex" },
        projects: { project: { codex_account: "configured", codex_home: "/fixture/raw" } },
      },
      error: /project 'project' cannot set both codex_account and codex_home at the same scope/,
    },
  ];

  for (const { registry, error } of cases) {
    const workspace = createWorkspace();
    seedPosterWorkspace(workspace, api.baseUrl);
    fs.writeFileSync(
      path.join(workspace.repoDir, "registry.json"),
      `${JSON.stringify({
        ...registry,
        projects: registry.projects ?? {},
      }, null, 2)}\n`,
    );

    const result = await runPoster(workspace);

    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, error);
    assert.equal(api.requests.filter((request) => request.method === "POST").length, 0);
  }
});

test("poster merges named accounts with project legacy homes and deduplicates shared paths", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const defaultHome = path.join(workspace.homeDir, ".codex-named-default");
  const namedOtherHome = path.join(workspace.homeDir, ".codex-named-other");
  const projectHome = path.join(workspace.homeDir, ".codex-project");
  fs.mkdirSync(defaultHome);
  fs.mkdirSync(namedOtherHome);
  fs.mkdirSync(projectHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: {
        "named-other": namedOtherHome,
        "named-default": defaultHome,
      },
      default_codex_account: "named-default",
      projects: {
        "project-raw": { codex_home: projectHome },
        "project-shared": { codex_home: namedOtherHome },
      },
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(defaultHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 11 } } },
    [codexHomeKey(namedOtherHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 22 } } },
    [codexHomeKey(projectHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 33 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.deepEqual(
    readState(workspace.stateDir).fixtures.codex.stdioInvocations.map(({ env }) => path.basename(env.CODEX_HOME)),
    [".codex-named-default", ".codex-named-other", ".codex-project"],
  );
  assert.match(codexValue, /\*\*named-default\*\*[\s\S]*11%/);
  assert.match(codexValue, /\*\*named-other\*\*[\s\S]*22%/);
  assert.match(codexValue, /\*\*Legacy Codex Home\*\*[\s\S]*33%/);
  assert.doesNotMatch(codexValue, /Legacy Codex Home 2/);
});

test("poster merges top-level legacy homes with named accounts when no top-level default is selected", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const alphaHome = path.join(workspace.homeDir, ".codex-named-alpha");
  const zuluHome = path.join(workspace.homeDir, ".codex-named-zulu");
  const topLegacyHome = path.join(workspace.homeDir, ".codex-top-legacy");
  const projectLegacyHome = path.join(workspace.homeDir, ".codex-project-legacy");
  for (const home of [alphaHome, zuluHome, topLegacyHome, projectLegacyHome]) fs.mkdirSync(home);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "named-zulu": zuluHome, "named-alpha": alphaHome },
      default_codex_account: null,
      codex_home: topLegacyHome,
      projects: { "project-legacy": { codex_home: projectLegacyHome } },
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(alphaHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 14 } } },
    [codexHomeKey(zuluHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 25 } } },
    [codexHomeKey(topLegacyHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 36 } } },
    [codexHomeKey(projectLegacyHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 47 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.deepEqual(
    readState(workspace.stateDir).fixtures.codex.stdioInvocations.map(({ env }) => path.basename(env.CODEX_HOME)),
    [".codex-named-alpha", ".codex-named-zulu", ".codex-top-legacy", ".codex-project-legacy"],
  );
  assert.match(codexValue, /\*\*named-alpha\*\*[\s\S]*14%/);
  assert.match(codexValue, /\*\*named-zulu\*\*[\s\S]*25%/);
  assert.match(codexValue, /\*\*Legacy Codex Home\*\*[\s\S]*36%/);
  assert.match(codexValue, /\*\*Legacy Codex Home 2\*\*[\s\S]*47%/);
});

test("poster labels a shared home with the alphabetically first alias without a default", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const uniqueHome = path.join(workspace.homeDir, ".codex-unique");
  const sharedHome = path.join(workspace.homeDir, ".codex-shared-no-default");
  fs.mkdirSync(uniqueHome);
  fs.mkdirSync(sharedHome);
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: {
        "codex-zulu": sharedHome,
        "codex-alpha": uniqueHome,
        "codex-beta": sharedHome,
      },
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(uniqueHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 13 } } },
    [codexHomeKey(sharedHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 24 } } },
  }, null, 2)}\n`);

  const result = await runPoster(workspace, {
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const codexValue = JSON.parse(post.body).embeds[0].fields.find(({ name }) => name === "Codex").value;
  assert.deepEqual(
    [...codexValue.matchAll(/\*\*(codex-[^*]+)\*\*/g)].map(([, label]) => label),
    ["codex-alpha", "codex-beta"],
  );
  assert.equal(readState(workspace.stateDir).fixtures.codex.stdioInvocations.length, 2);
  assert.doesNotMatch(codexValue, /codex-zulu/);
});

test("poster import, help, and config validation do not access runtime services", async () => {
  const workspace = createWorkspace();
  fs.writeFileSync(
    path.join(workspace.repoDir, ".usage-stats-poster.json"),
    `${JSON.stringify({ discord_channel_id: "fixture-channel" }, null, 2)}\n`,
  );
  const importProbe = path.join(workspace.repoDir, "import-poster.sh");
  fs.writeFileSync(
    importProbe,
    "#!/bin/sh\nexec python3 -c 'import runpy; runpy.run_path(\"scripts/usage-stats-poster.py\", run_name=\"poster_import_probe\"); print(\"imported\")'\n",
  );
  fs.chmodSync(importProbe, 0o755);

  const imported = await runScript(workspace, "import-poster.sh");
  const help = await runPoster(workspace, { args: ["--help"] });
  const validated = await runPoster(workspace, { args: ["--validate-config"] });

  assert.equal(imported.exitCode, 0, imported.stderr || imported.stdout);
  assert.match(imported.stdout, /imported/);
  assert.equal(help.exitCode, 0, help.stderr || help.stdout);
  assert.match(help.stdout, /--validate-config/);
  assert.equal(validated.exitCode, 0, validated.stderr || validated.stdout);
  assert.match(validated.stdout, /configuration is valid/i);
  const state = readState(workspace.stateDir);
  assert.deepEqual(state.fixtures.security.invocations, []);
  assert.deepEqual(state.fixtures.curl.requests, []);
  assert.deepEqual(state.fixtures.network.blocked, []);
});

test("poster accepts endpoint overrides from the test environment", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  const config = JSON.parse(fs.readFileSync(path.join(workspace.repoDir, ".usage-stats-poster.json"), "utf8"));
  delete config.anthropic_base_url;
  delete config.discord_base_url;
  fs.writeFileSync(path.join(workspace.repoDir, ".usage-stats-poster.json"), `${JSON.stringify(config)}\n`);

  const result = await runPoster(workspace, {
    env: {
      CCDM_ANTHROPIC_BASE_URL: api.baseUrl,
      CCDM_DISCORD_BASE_URL: api.baseUrl,
    },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.ok(api.requests.some((request) => request.method === "POST"));
});

test("poster includes hand-authored Claude API-account cost estimates", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const apiHome = path.join(workspace.homeDir, ".claude-api");
  fs.mkdirSync(path.join(apiHome, "projects", "fixture-project"), { recursive: true });
  const record = {
    timestamp: new Date().toISOString(),
    type: "assistant",
    message: {
      id: "fixture-message",
      model: "claude-haiku-4-5-20251001",
      usage: {
        input_tokens: 10,
        output_tokens: 44,
        cache_read_input_tokens: 16369,
        cache_creation_input_tokens: 20457,
      },
    },
  };
  fs.writeFileSync(
    path.join(apiHome, "projects", "fixture-project", "session.jsonl"),
    [
      JSON.stringify(record),
      JSON.stringify(record),
      "[]",
      JSON.stringify({ message: [] }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: "assistant", message: { usage: "corrupt" } }),
      "{broken",
    ].join("\n") + "\n",
  );
  seedPosterWorkspace(workspace, api.baseUrl, {
    claude_api_accounts: [{ path: "~/.claude-api", label: "Fixture API" }],
  });

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const claudeValue = JSON.parse(post.body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*Fixture API\*\* \(API key, local estimate\)/);
  assert.match(claudeValue, /Today: \*\*\$0\.0274\*\* · 1 request/);
  assert.match(claudeValue, /This month: \*\*\$0\.0274\*\* · 1 request/);
  assert.match(claudeValue, /Tokens: 10 in · 44 out/);
  assert.match(claudeValue, /Cache: 16\.4k read · 20\.5k write/);
});

function assertEmbedWithinDiscordLimits(embed) {
  assert.ok(embed.fields.length <= 25, `${embed.fields.length} fields`);
  for (const field of embed.fields) assert.ok(field.value.length <= 1024, `${field.name}: ${field.value.length}`);
  const total = embed.title.length + embed.footer.text.length
    + embed.fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  assert.ok(total <= 6000, `embed total ${total}`);
}

test("poster splits long Claude sections into extra fields at account boundaries", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const accounts = Array.from({ length: 40 }, (_, index) => ({
    path: `~/.missing-account-${index}`,
    label: `Configured Claude API account ${index} with a deliberately long label`,
  }));
  seedPosterWorkspace(workspace, api.baseUrl, { claude_api_accounts: accounts });

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const embed = JSON.parse(post.body).embeds[0];
  assertEmbedWithinDiscordLimits(embed);
  assert.ok(embed.fields.length > 1);
  assert.deepEqual(new Set(embed.fields.map(({ name }) => name)), new Set(["Claude Code", "Claude Code (cont.)"]));
  assert.equal(embed.fields[0].name, "Claude Code");
  assert.ok(embed.fields.every(({ inline }) => inline === true));
  const blocks = embed.fields.flatMap(({ value }) => value.split("\n\n"));
  assert.doesNotMatch(blocks.join("\n"), /truncated/);
  // The default home first, then every API account, each block whole and in order.
  assert.match(blocks[0], /^\*\*claude\*\* \(Pro\)/);
  assert.deepEqual(
    blocks.slice(1).map((block) => block.match(/^\*\*Configured Claude API account (\d+) /)?.[1]),
    accounts.map((_, index) => String(index)),
  );
  for (const block of blocks.slice(1)) assert.match(block, /^\*\*[^\n]+\*\* \(API key\)\n\*Unable to read local usage\*$/);
});

test("poster shows every block of three Fable accounts and three busy API accounts without truncation", async () => {
  const workspace = createWorkspace();
  const session = claudeFutureReset(2);
  const weekly = claudeFutureReset(110);
  const api = await startPosterApi({
    organization: { organization_type: "claude_max" },
    usage: {
      extra_usage: { is_enabled: true, used_credits: 0 },
      five_hour: claudeLegacyWindow(47.0, session),
      seven_day: claudeLegacyWindow(39.0, weekly),
      limits: [
        claudeLimit("session", 47, session),
        claudeLimit("weekly_all", 39, weekly),
        claudeLimit("weekly_scoped", 41, weekly, "Fable"),
      ],
    },
    resetGrants: {
      eligible: true,
      ineligible_reason: null,
      grants: [
        { id: "full-reset", resets_left: 1, ends_at: claudeFutureReset(24 * 24), paused: false, clears: ["five_hour", "seven_day", "seven_day_overage_included"] },
        { id: "launch-fable", resets_left: 3, ends_at: claudeFutureReset(24 * 113), paused: false, clears: ["five_hour", "seven_day_overage_included"] },
      ],
    },
  });
  for (const name of [".claude-af", ".claude-iv"]) {
    const dir = path.join(workspace.homeDir, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".claude.json"), `${JSON.stringify({ oauthAccount: { emailAddress: "fixture@example.test" } })}\n`);
  }
  const apiAccounts = [];
  for (const [index, name] of ["claude-t4d-api", "claude-iv-api", "claude-p-api"].entries()) {
    const home = path.join(workspace.homeDir, `.fixture-${name}`);
    fs.mkdirSync(path.join(home, "projects", "fixture-project"), { recursive: true });
    const records = ["claude-fable-5-2", "claude-opus-5-5", "claude-haiku-4-5-20251001"].flatMap((model, modelIndex) =>
      Array.from({ length: 3 + index + modelIndex }, (_, count) => JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "assistant",
        message: {
          id: `fixture-${name}-${model}-${count}`,
          model,
          usage: { input_tokens: 120, output_tokens: 3800, cache_read_input_tokens: 240000, cache_creation_input_tokens: 9100 },
        },
      })));
    fs.writeFileSync(path.join(home, "projects", "fixture-project", "session.jsonl"), `${records.join("\n")}\n`);
    apiAccounts.push({ path: `~/.fixture-${name}`, label: name });
  }
  seedPosterWorkspace(workspace, api.baseUrl, { claude_api_accounts: apiAccounts });
  const state = readState(workspace.stateDir);
  for (const name of [".claude-af", ".claude-iv"]) {
    state.fixtures.security.credentials[serviceFor(path.join(workspace.homeDir, name))] = {
      claudeAiOauth: { accessToken: "fixture-oauth-token" },
    };
  }
  writeState(state, workspace.stateDir);
  installNativeClaude(workspace, "2.1.293");

  const result = await runPoster(workspace);

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const embed = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0];
  assertEmbedWithinDiscordLimits(embed);
  const claudeFields = embed.fields.filter(({ name }) => name.startsWith("Claude Code"));
  assert.deepEqual(claudeFields.map(({ name }) => name), ["Claude Code", "Claude Code (cont.)"]);
  // The single-field form of this report would be over Discord's limit.
  assert.ok(claudeFields.reduce((sum, { value }) => sum + value.length + 2, -2) > 1024);
  const blocks = claudeFields.flatMap(({ value }) => value.split("\n\n"));
  assert.doesNotMatch(blocks.join("\n"), /truncated/);
  assert.deepEqual(blocks.map((block) => block.split("\n")[0].replace(/^\*\*([^*]+)\*\*.*$/, "$1")), [
    "claude", "claude-af", "claude-iv", "claude-t4d-api", "claude-iv-api", "claude-p-api",
  ]);
  for (const block of blocks.slice(0, 3)) {
    assert.deepEqual(block.split("\n").slice(1).map((line) => line.split(":")[0]), [
      "5-Hour", "7-Day (all)", "7-Day (Fable)", "Extra usage", "Resets",
    ]);
    // The reset grants' model is named from the account's one scoped weekly row.
    assert.match(block, /\nResets: \*\*1\*\* general \(use within 24d 0h\) · \*\*3\*\* Fable \(use within 113d 0h\)$/);
  }
  for (const block of blocks.slice(3)) {
    assert.match(block, /\(API key, local estimate\)\nToday: .*\nThis month: .*\nTokens: .*\nCache: .*\nModels: .*\n\*Only Claude Code usage recorded on this Mac\*$/);
  }
});

test("usage report fields pack whole blocks, truncate only an oversized block, and respect the embed budget", () => {
  const probe = probePoster([
    "import json",
    "def metric(text): return {'text': text}",
    "line = 'x' * 60",
    "huge = '**huge** (Pro)\\n' + '\\n'.join([line] * 30)",
    "small = ['**acct-%d** (Pro)\\n' % i + '\\n'.join([line] * 4) for i in range(3)]",
    "claude, codex = poster._usage_report_values([metric(small[0]), metric(huge), metric(small[1]), {'text': None}, metric(small[2])], [])",
    "many = [metric('**acct-%02d** (Pro)\\n' % i + '\\n'.join([line] * 12)) for i in range(20)]",
    "many_claude, many_codex = poster._usage_report_values(many, [metric('**codex** (ChatGPT)\\nWeekly: 1%')])",
    "embed = poster._usage_report_embed(many_claude, many_codex)",
    "print(json.dumps({'claude': claude, 'codex': codex, 'small': small, 'many_fields': len(many_claude), 'embed': embed,",
    "  'string': poster._usage_report_embed('one', 'two')['fields'], 'empty': poster._usage_report_values([], [])}))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  // The oversized block gets its own field, cut at a line boundary; its neighbours stay whole.
  assert.equal(result.claude.length, 3);
  assert.equal(result.claude[0], result.small[0]);
  assert.ok(result.claude[1].startsWith("**huge** (Pro)\n"));
  assert.ok(result.claude[1].length <= 1024);
  assert.match(result.claude[1], /\nx{60}\n\*truncated\*$/);
  assert.equal(result.claude[2], `${result.small[1]}\n\n${result.small[2]}`);
  assert.equal(result.codex, null);
  // 20 blocks of ~750 characters need 20 fields, more than the 6000-character embed allows.
  assert.equal(result.many_fields, 20);
  assertEmbedWithinDiscordLimits(result.embed);
  // Claude loses trailing fields; Codex keeps its field; the last kept Claude field says so.
  const names = result.embed.fields.map(({ name }) => name);
  assert.ok(names.length < 21);
  assert.equal(names[0], "Claude Code");
  assert.equal(names.at(-1), "Codex");
  assert.deepEqual(new Set(names.slice(1, -1)), new Set(["Claude Code (cont.)"]));
  assert.match(result.embed.fields.at(-2).value, /\n\*truncated\*$/);
  assert.equal(result.embed.fields.at(-1).value, "**codex** (ChatGPT)\nWeekly: 1%");
  assert.equal(result.embed.fields.slice(0, -2).filter(({ value }) => /truncated/.test(value)).length, 0);
  assert.deepEqual(result.string, [
    { name: "Claude Code", value: "one", inline: true },
    { name: "Codex", value: "two", inline: true },
  ]);
  assert.deepEqual(result.empty, [[""], null]);
});

test("poster reports missing config, Keychain, and endpoint failures without credentials", async () => {
  const malformedWorkspace = createWorkspace();
  fs.writeFileSync(path.join(malformedWorkspace.repoDir, ".usage-stats-poster.json"), "{broken\n");
  const malformed = await runPoster(malformedWorkspace, {
    args: ["--validate-config"],
  });
  assert.equal(malformed.exitCode, 1);
  assert.match(malformed.stderr, /unable to read valid JSON from \.usage-stats-poster\.json/);
  assert.doesNotMatch(`${malformed.stdout}\n${malformed.stderr}`, /fixture-(oauth|root)-token/);

  const missingAuthWorkspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(missingAuthWorkspace, api.baseUrl);
  const missingAuthState = readState(missingAuthWorkspace.stateDir);
  missingAuthState.fixtures.security.credentials = {};
  writeState(missingAuthState, missingAuthWorkspace.stateDir);
  const missingAuth = await runPoster(missingAuthWorkspace);
  assert.equal(missingAuth.exitCode, 0, missingAuth.stderr || missingAuth.stdout);
  const missingAuthPost = api.requests.find((request) => request.method === "POST");
  assert.ok(missingAuthPost);
  assert.match(JSON.parse(missingAuthPost.body).embeds[0].fields[0].value, /Could not get OAuth token/);
  assert.deepEqual(readState(missingAuthWorkspace.stateDir).fixtures.curl.requests, []);

  const unreachableWorkspace = createWorkspace();
  seedPosterWorkspace(unreachableWorkspace, "http://127.0.0.1:1");
  const unreachable = await runPoster(unreachableWorkspace);
  assert.equal(unreachable.exitCode, 1);
  assert.match(unreachable.stderr, /Discord post failed|endpoint/);
  assert.doesNotMatch(`${unreachable.stdout}\n${unreachable.stderr}`, /fixture-(oauth|root)-token/);
});

test("poster publishes a placeholder example and ignores local config", () => {
  const example = JSON.parse(fs.readFileSync(".usage-stats-poster.example.json", "utf8"));
  assert.equal(example.discord_channel_id, "REPLACE_WITH_DISCORD_CHANNEL_ID");
  assert.equal(example.claude_api_accounts[0].path, "REPLACE_WITH_CLAUDE_API_CONFIG_PATH");
  assert.match(fs.readFileSync(".gitignore", "utf8"), /^\.usage-stats-poster\.json$/m);
  assert.doesNotMatch(fs.readFileSync(".usage-stats-poster.example.json", "utf8"), /\b\d{17,20}\b/);
  assert.doesNotMatch(fs.readFileSync("scripts/usage-stats-poster.py", "utf8"), /^\s*(?:import|from)\s+(?:requests|httpx|aiohttp)\b/m);
});

test("scheduled poster posts the original text report once per 30-minute slot without image attachments", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "Library", "Application Support", "CCDM", "usage-stats", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const codexHome = path.join(workspace.homeDir, ".codex-scheduled");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      codex_accounts: { "codex-scheduled": codexHome },
      default_codex_account: "codex-scheduled",
      projects: {},
    }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: {
      rateLimits: { planType: "chatgpt", primary: { usedPercent: 42, windowDurationMins: 10080 } },
    },
  }, null, 2)}\n`);
  const run = (now) => runPoster(workspace, {
    args: ["--scheduled"],
    env: {
      CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath,
      CCDM_TEST_NOW: now,
      CCDM_USAGE_STATS_NOTIFY: "0",
    },
  });

  const posted = await run("2026-08-18T12:30:00Z");
  assert.equal(posted.exitCode, 0, posted.stderr || posted.stdout);
  assert.match(posted.stdout, /Posted usage report/);
  const reportPost = api.requests.find((request) => request.method === "POST");
  assert.ok(reportPost);
  // The scheduled workflow is text-only: a plain JSON embed, never multipart.
  assert.equal(reportPost.contentType, "application/json");
  assert.doesNotMatch(reportPost.body, /multipart\/form-data/);
  assert.doesNotMatch(reportPost.body, /filename="[^"]*\.png"/);
  assert.doesNotMatch(reportPost.body, /Content-Type: image\/png/);
  const dashboardPayload = JSON.parse(reportPost.body);
  assert.equal(dashboardPayload.embeds.length, 1);
  assert.equal(dashboardPayload.embeds[0].title, "Usage Report");
  assert.deepEqual(dashboardPayload.embeds[0].fields.map(({ name }) => name), ["Claude Code", "Codex"]);
  assert.match(dashboardPayload.embeds[0].fields[0].value, /\*\*claude\*\* \(Pro\)/);
  assert.match(dashboardPayload.embeds[0].fields[0].value, /5-Hour:/);
  assert.match(dashboardPayload.embeds[0].fields[0].value, /7-Day:/);
  assert.match(dashboardPayload.embeds[0].fields[1].value, /\*\*codex-scheduled\*\* \(ChatGPT\)/);
  assert.match(dashboardPayload.embeds[0].fields[1].value, /Weekly:.*42%/);
  assert.doesNotMatch(dashboardPayload.embeds[0].fields[1].value, /(?:5-Hour|7-Day):/);

  const duplicate = await run("2026-08-18T12:35:00Z");
  assert.equal(duplicate.exitCode, 0, duplicate.stderr || duplicate.stdout);
  assert.match(duplicate.stdout, /already posted/);
  assert.equal(api.requests.filter((request) => request.method === "POST").length, 1);
  const finalMinuteInSlot = await run("2026-08-18T12:59:59Z");
  assert.equal(finalMinuteInSlot.exitCode, 0, finalMinuteInSlot.stderr || finalMinuteInSlot.stdout);
  assert.match(finalMinuteInSlot.stdout, /already posted/);
  assert.equal(api.requests.filter((request) => request.method === "POST").length, 1);
  const nextSlot = await run("2026-08-18T13:00:00Z");
  assert.equal(nextSlot.exitCode, 0, nextSlot.stderr || nextSlot.stdout);
  assert.match(nextSlot.stdout, /Posted usage report .*2026-08-18T13:00:00Z/);
  assert.equal(api.requests.filter((request) => request.method === "POST").length, 2);

  const query = (sql) => {
    const result = spawnSync(PYTHON, ["-c", [
      "import sqlite3, sys",
      "connection = sqlite3.connect(sys.argv[1])",
      "for row in connection.execute(sys.argv[2]):",
      "    print('\\t'.join(str(value) for value in row))",
    ].join("\n"), historyPath, sql], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n").filter(Boolean);
  };
  assert.equal(query("select count(*) from snapshots")[0], "3");
  assert.equal(query("select count(*) from posts")[0], "2");
  const payload = query("select payload_json from snapshots order by slot_utc").join("\n");
  assert.doesNotMatch(payload, /fixture-(oauth|root)-token|projects|history\.sqlite3/);
  assertPrivate(historyPath);
  assertPrivate(path.dirname(historyPath));

  const oldSnapshot = spawnSync(PYTHON, ["-c", [
    "import json, sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "connection.execute(\"insert or replace into snapshots(slot_utc, generated_at, payload_json) values (?, ?, ?)\", ('2024-01-01T00:00:00Z', '2024-01-01T00:00:00Z', json.dumps({'generated_at': '2024-01-01T00:00:00Z', 'cards': []})) )",
    "connection.commit()",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(oldSnapshot.status, 0, oldSnapshot.stderr);

  const sourceLog = path.join(path.dirname(historyPath), "codex-sessions", "session.jsonl");
  fs.mkdirSync(path.dirname(sourceLog), { recursive: true });
  fs.writeFileSync(sourceLog, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\"}}\n");
  const sourceLogContents = fs.readFileSync(sourceLog, "utf8");
  fs.truncateSync(historyPath, 5 * 1024 * 1024 * 1024 + 1);
  const warning = await run("2026-08-18T13:10:00Z");
  assert.equal(warning.exitCode, 0, warning.stderr || warning.stdout);
  assert.match(warning.stderr, /exceeds 5 GiB/);
  assert.equal(query("select count(*) from snapshots")[0], "4");
  assert.equal(fs.readFileSync(sourceLog, "utf8"), sourceLogContents);
  const suppressed = await run("2026-08-18T13:15:00Z");
  assert.equal(suppressed.exitCode, 0, suppressed.stderr || suppressed.stdout);
  assert.doesNotMatch(suppressed.stderr, /exceeds 5 GiB/);
});

test("poster shows Codex credits left and records balances to report credits used", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "Library", "Application Support", "CCDM", "usage-stats", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const codexHome = path.join(workspace.homeDir, ".codex-credits");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({ codex_accounts: { "codex-credits": codexHome }, default_codex_account: "codex-credits", projects: {} }, null, 2)}\n`,
  );
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  const respond = (balance, accountId = "fixture-chatgpt-account-a") => fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: {
      accountId,
      rateLimits: {
        limitId: "codex",
        planType: "prolite",
        primary: { usedPercent: 100, windowDurationMins: 10080 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance },
        spendControlReached: false,
        rateLimitReachedType: "rate_limit_reached",
      },
    },
  })}\n`);
  const run = (now, args = ["--scheduled"]) => runPoster(workspace, {
    args,
    env: { CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath, CCDM_TEST_NOW: now, CCDM_USAGE_STATS_NOTIFY: "0" },
  });
  const lastCodexValue = () => {
    const posts = api.requests.filter((request) => request.method === "POST");
    const embed = JSON.parse(posts.at(-1).body).embeds[0];
    assertEmbedWithinDiscordLimits(embed);
    return embed.fields.find(({ name }) => name === "Codex").value;
  };

  // The first run has no history yet, so it shows only what is left.
  respond("61285.3747500000");
  const first = await run("2026-11-15T11:40:00Z");
  assert.equal(first.exitCode, 0, first.stderr || first.stdout);
  assert.match(lastCodexValue(), /\nCredits: \*\*61,285\*\* left · running on credits$/);

  // A top-up between runs is not counted as use.
  respond("62000");
  const topUp = await run("2026-11-15T18:00:00Z", ["--collect-only"]);
  assert.equal(topUp.exitCode, 0, topUp.stderr || topUp.stdout);

  respond("60760.0");
  const second = await run("2026-11-16T11:50:00Z");
  assert.equal(second.exitCode, 0, second.stderr || second.stdout);
  assert.match(lastCodexValue(), /\nCredits: \*\*60,760\*\* left · used 1,240 in 24h · running on credits$/);

  const query = (sql) => spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "for row in sqlite3.connect(sys.argv[1]).execute(sys.argv[2]):",
    "    print(row[0])",
  ].join("\n"), historyPath, sql], { encoding: "utf8" }).stdout.trim().split("\n");
  const payloads = query("select payload_json from snapshots order by slot_utc").map((row) => JSON.parse(row));
  assert.deepEqual(payloads.map(({ cards }) => cards.find(({ provider }) => provider === "codex").credits_balance), [61285.3748, 62000, 60760]);
  // Only a 16-hex salted hash of the account id is stored, never the id itself.
  const accountKeys = payloads.map(({ cards }) => cards.find(({ provider }) => provider === "codex").credits_account);
  assert.match(accountKeys[0], /^[0-9a-f]{16}$/);
  assert.deepEqual(accountKeys, [accountKeys[0], accountKeys[0], accountKeys[0]]);
  const stored = payloads.map((row) => JSON.stringify(row)).join("\n");
  assert.doesNotMatch(stored, /hasCredits|61285\.37475|rateLimitReachedType|fixture-chatgpt-account|accountId|fixture-(oauth|root)-token/);

  // The manual post reads history read-only: same figures, no new snapshot.
  const snapshotsBefore = query("select count(*) from snapshots")[0];
  const manual = await run("2026-11-16T11:55:00Z", []);
  assert.equal(manual.exitCode, 0, manual.stderr || manual.stdout);
  assert.match(lastCodexValue(), /\nCredits: \*\*60,760\*\* left · used 1,240 in 24h · running on credits$/);
  assert.equal(query("select count(*) from snapshots")[0], snapshotsBefore);

  // The home switches ChatGPT accounts under the same label: the old account's
  // balances are never diffed into the new one (no false "used 60,260").
  respond("500", "fixture-chatgpt-account-b");
  const switched = await run("2026-11-16T11:58:00Z", []);
  assert.equal(switched.exitCode, 0, switched.stderr || switched.stdout);
  assert.match(lastCodexValue(), /\nCredits: \*\*500\*\* left · running on credits$/);
  respond("60760.0");

  // A locked database never stops a manual post; used figures are just omitted.
  const locker = spawn(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1], isolation_level=None)",
    "connection.execute('BEGIN EXCLUSIVE')",
    "print('locked', flush=True)",
    "sys.stdin.read()",
  ].join("\n"), historyPath], { stdio: ["pipe", "pipe", "inherit"] });
  const lockerExit = new Promise((resolve) => locker.on("exit", resolve));
  registerTeardownCallback(async () => {
    if (locker.exitCode === null) locker.kill();
  });
  await new Promise((resolve, reject) => {
    locker.stdout.on("data", (chunk) => chunk.toString().includes("locked") && resolve());
    locker.on("exit", () => reject(new Error("history locker exited early")));
  });
  const locked = await run("2026-11-16T11:59:00Z", []);
  locker.stdin.end();
  await lockerExit;
  assert.equal(locked.exitCode, 0, locked.stderr || locked.stdout);
  assert.match(lastCodexValue(), /\nCredits: \*\*60,760\*\* left · running on credits$/);
  assert.equal(query("select count(*) from snapshots")[0], snapshotsBefore);

  // Unreadable history never stops a manual post; used figures are just omitted.
  fs.writeFileSync(historyPath, "not a sqlite database");
  const unreadable = await run("2026-11-16T12:00:00Z", []);
  assert.equal(unreadable.exitCode, 0, unreadable.stderr || unreadable.stdout);
  assert.match(lastCodexValue(), /\nCredits: \*\*60,760\*\* left · running on credits$/);
});

test("scheduled poster retries a failed or skipped slot on any later run in that slot", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({ failedPosts: 1 });
  const historyPath = path.join(workspace.homeDir, "Library", "Application Support", "CCDM", "usage-stats", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const run = (now) => runPoster(workspace, {
    args: ["--scheduled"],
    env: { CCDM_TEST_NOW: now, CCDM_USAGE_STATS_NOTIFY: "0" },
  });
  const posts = () => api.requests.filter((request) => request.method === "POST").length;

  const failed = await run("2026-08-18T12:08:00Z");
  assert.equal(failed.exitCode, 1, failed.stdout);
  assert.match(failed.stderr, /Discord post failed \(HTTP 503\)/);
  assert.equal(posts(), 1);

  const retried = await run("2026-08-18T12:18:00Z");
  assert.equal(retried.exitCode, 0, retried.stderr || retried.stdout);
  assert.match(retried.stdout, /Posted usage report .*2026-08-18T12:00:00Z/);
  assert.equal(posts(), 2);

  const duplicate = await run("2026-08-18T12:28:00Z");
  assert.equal(duplicate.exitCode, 0, duplicate.stderr || duplicate.stdout);
  assert.match(duplicate.stdout, /already posted/);
  assert.equal(posts(), 2);

  // A slot whose first run lands late (for example after sleep) still posts.
  const lateFirstRun = await run("2026-08-18T12:52:00Z");
  assert.equal(lateFirstRun.exitCode, 0, lateFirstRun.stderr || lateFirstRun.stdout);
  assert.match(lateFirstRun.stdout, /Posted usage report .*2026-08-18T12:30:00Z/);
  assert.equal(posts(), 3);
});

test("scheduled poster does not repost a slot whose Discord reply was lost", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({ droppedPosts: 1 });
  const historyPath = path.join(workspace.homeDir, "Library", "Application Support", "CCDM", "usage-stats", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const run = (now) => runPoster(workspace, {
    args: ["--scheduled"],
    env: { CCDM_TEST_NOW: now, CCDM_USAGE_STATS_NOTIFY: "0" },
  });
  const posts = () => api.requests.filter((request) => request.method === "POST").length;

  const lost = await run("2026-08-18T12:08:00Z");
  assert.equal(lost.exitCode, 1, lost.stdout);
  assert.match(lost.stderr, /reply was lost/);
  assert.equal(posts(), 1);

  const later = await run("2026-08-18T12:18:00Z");
  assert.equal(later.exitCode, 0, later.stderr || later.stdout);
  assert.match(later.stdout, /already posted/);
  assert.equal(posts(), 1);

  const ledger = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "print(sqlite3.connect(sys.argv[1]).execute('select message_id from posts').fetchone()[0])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(ledger.status, 0, ledger.stderr);
  assert.equal(ledger.stdout.trim(), "uncertain");
});

test("malformed current-slot snapshots are replaced by the next sanitized collection", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const run = () => runPoster(workspace, {
    args: ["--collect-only"],
    env: { CCDM_TEST_NOW: "2026-08-18T12:20:00Z", CCDM_USAGE_STATS_NOTIFY: "0" },
  });

  const first = await run();
  assert.equal(first.exitCode, 0, first.stderr || first.stdout);
  const corrupt = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "connection.execute(\"update snapshots set payload_json = '{broken-json'\")",
    "connection.commit()",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(corrupt.status, 0, corrupt.stderr);

  const repaired = await run();
  assert.equal(repaired.exitCode, 0, repaired.stderr || repaired.stdout);
  assert.match(repaired.stderr, /replacing malformed usage snapshot/);
  const payload = spawnSync(PYTHON, ["-c", [
    "import json, sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(json.loads(connection.execute('select payload_json from snapshots').fetchone()[0])['generated_at'])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(payload.status, 0, payload.stderr);
  assert.equal(payload.stdout.trim(), "2026-08-18T12:20:00Z");
});

test("poster never falls back to a project pool token when root credentials are missing", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  // A leftover pool-era registry: its bot token must never be used.
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    JSON.stringify({ pool: [{ id: "bot1", token: "fixture-project-token" }], projects: {} }),
  );
  fs.unlinkSync(path.join(workspace.homeDir, ".claude/channels/discord/.env"));
  const result = await runPoster(workspace);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /cannot read root Discord credentials/);
  assert.equal(api.requests.length, 0);
  assert.doesNotMatch(result.stderr, /fixture-project-token/);
});

test("poster can use a custom root state directory with a router-only registry", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.writeFileSync(path.join(workspace.repoDir, "registry.json"), JSON.stringify({ projects: {} }));
  const custom = path.join(workspace.homeDir, "custom root");
  fs.renameSync(path.join(workspace.homeDir, ".claude/channels/discord"), custom);
  const result = await runPoster(workspace, { env: { ROOT_DISCORD_STATE_DIR: custom } });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(api.requests.find(r => r.method === "POST").authorization, "Bot fixture-root-token");
});

// ---------------------------------------------------------------------------
// DeepSeek account balance integration (local fakes only).
// ---------------------------------------------------------------------------

const DEEPSEEK_FAKE_HELPER_SOURCE = [
  '"""Local-fake DeepSeek usage collector (used only when the real sibling module is absent)."""',
  "from datetime import timezone",
  "",
  "",
  "def collect_month_usage(homes, now):",
  '    period = now.astimezone(timezone.utc).strftime("%Y-%m")',
  "    return {",
  '        "status": "available",',
  '        "period": period,',
  '        "input_tokens": 900,',
  '        "cached_input_tokens": 100,',
  '        "output_tokens": 400,',
  '        "reasoning_output_tokens": 50,',
  '        "total_tokens": 1300,',
  '        "sessions": 1,',
  '        "partial": False,',
  "    }",
  "",
].join("\n");

function installDeepseekUsageHelper(workspace) {
  const helperPath = path.join(workspace.repoDir, "scripts", "deepseek-local-usage.py");
  // Only supply a temporary local fake when the sibling owner's module is not
  // present; never overwrite a real implementation.
  if (fs.existsSync(helperPath)) {
    return false;
  }
  fs.writeFileSync(helperPath, DEEPSEEK_FAKE_HELPER_SOURCE);
  return true;
}

const SEEDED_SESSION_STAMP = new Date(Date.now() - 1000).toISOString();

function seedDeepseekHome(workspace, alias, options = {}) {
  const home = path.join(workspace.homeDir, alias);
  fs.mkdirSync(home, { recursive: true });
  if (WIN) protectDir(home);
  if (options.marker !== undefined) {
    fs.writeFileSync(path.join(home, "ccdm-deepseek.json"), JSON.stringify(options.marker));
  }
  fs.writeFileSync(path.join(home, "config.toml"), 'model = "deepseek-flash"\n');
  if (options.key !== undefined) {
    fs.writeFileSync(path.join(home, "api-key"), `${options.key}\n`);
    fs.chmodSync(path.join(home, "api-key"), options.keyMode ?? 0o600);
  }
  if (options.session) {
    // Monthly totals count only the reporting month, so seed the current UTC
    // month unless the test pins its clock. One stamp per run keeps copied
    // rollouts identical.
    const stamp = options.stamp ?? SEEDED_SESSION_STAMP;
    const sessionDir = path.join(home, "sessions", stamp.slice(0, 4), stamp.slice(5, 7), stamp.slice(8, 10));
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, "rollout-fixture-1.jsonl"),
      `${[
        JSON.stringify({ type: "session_meta", payload: { id: "session-fixture-1", model_provider: "deepseek" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "deepseek-flash", turn_id: "turn-1" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: stamp,
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 900,
                cached_input_tokens: 100,
                output_tokens: 400,
                reasoning_output_tokens: 50,
                total_tokens: 1300,
              },
              last_token_usage: {
                input_tokens: 900,
                cached_input_tokens: 100,
                output_tokens: 400,
                reasoning_output_tokens: 50,
                total_tokens: 1300,
              },
            },
          },
        }),
      ].join("\n")}\n`,
    );
  }
  return home;
}

async function startDeepseekBalanceApi(handler = () => ({
  status: 200,
  body: JSON.stringify({
    is_available: true,
    balance_infos: [{
      currency: "USD",
      total_balance: "12.34",
      granted_balance: "0.00",
      topped_up_balance: "12.34",
    }],
  }),
})) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({
        authorization: request.headers.authorization,
        method: request.method,
        path: request.url,
      });
      const reply = handler(request) || {};
      response.statusCode = reply.status ?? 200;
      for (const [name, value] of Object.entries(reply.headers ?? {})) {
        response.setHeader(name, value);
      }
      if (reply.body !== undefined) {
        response.setHeader("content-type", reply.contentType ?? "application/json");
        response.end(reply.body);
      } else {
        response.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  registerTeardownCallback(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function probePoster(code, ...args) {
  return spawnSync(PYTHON, ["-c", [
    "import importlib.util, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    code,
  ].join("\n"), path.join("scripts", "usage-stats-poster.py"), ...args], { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" } });
}

function probePosterTimed(timeoutMs, code, ...args) {
  return spawnSync(PYTHON, ["-c", [
    "import importlib.util, sys",
    "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    code,
  ].join("\n"), path.join("scripts", "usage-stats-poster.py"), ...args], { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" }, timeout: timeoutMs });
}

test("poster reports a DeepSeek balance and local-session coverage without quota cards", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const balance = await startDeepseekBalanceApi();
  installDeepseekUsageHelper(workspace);
  const home = seedDeepseekHome(workspace, "deepseek-flash", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-fixture-deepseek-key",
    session: true,
  });
  const sentinel = path.join(workspace.tmpDir, "auth-command-was-run");
  fs.writeFileSync(
    path.join(home, "config.toml"),
    [
      'model = "deepseek-flash"',
      '[model_providers.deepseek.auth]',
      'command = "/bin/sh"',
      `args = ["-c", "touch ${sentinel}"]`,
      "",
    ].join("\n"),
  );
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, {
    deepseek_base_url: balance.baseUrl,
    history_db_path: historyPath,
  });
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({ projects: {}, codex_accounts: { "deepseek-flash": home } }, null, 2)}\n`,
  );

  const result = await runPoster(workspace);
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const post = api.requests.find((request) => request.method === "POST");
  assert.ok(post);
  const payload = JSON.parse(post.body);
  const othersField = payload.embeds[0].fields.find(({ name }) => name === "Others");
  assert.ok(othersField, "DeepSeek note should appear in the Others field");
  assert.equal(payload.embeds[0].fields.find(({ name }) => name === "Codex"), undefined);
  assert.match(othersField.value, /\*\*deepseek-flash\*\* \(API\)\nBalance: \*\*\$12\.34\*\*\nPaid: \$12\.34 · Granted: \$0\.00\n/);
  assert.match(othersField.value, /\*Balance: whole account · Usage: local Codex\*/);
  // No reference is configured here, so there is no percentage or inline bar.
  assert.doesNotMatch(othersField.value, /% left|\[[#.]+\]/);
  assert.doesNotMatch(othersField.value, /Coverage:/);
  // The fixture rollout carries the full live token split, so the local totals
  // are exact: one DeepSeek session with 1300 tokens this UTC month.
  assert.match(othersField.value, /This month: \*\*1\.3k tokens\*\* · 1 session/);
  assert.match(othersField.value, /Tokens: in 900 · out 400 · cached 100/);

  assert.equal(balance.requests.length, 1);
  assert.equal(balance.requests[0].method, "GET");
  assert.equal(balance.requests[0].path, "/user/balance");
  assert.equal(balance.requests[0].authorization, "Bearer sk-fixture-deepseek-key");
  assert.doesNotMatch(result.stdout, /sk-fixture-deepseek-key/);
  assert.doesNotMatch(result.stderr, /sk-fixture-deepseek-key/);
  assert.equal(readState(workspace.stateDir).fixtures.codex.stdioInvocations.length, 0);
  assert.equal(fs.existsSync(sentinel), false, "poster must never execute config.toml auth commands");

  const collected = await runPoster(workspace, { args: ["--collect-only"] });
  assert.equal(collected.exitCode, 0, collected.stderr || collected.stdout);
  const snapshot = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(connection.execute('select payload_json from snapshots').fetchone()[0])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(snapshot.status, 0, snapshot.stderr);
  if (WIN) {
    // Windows only collects, so its snapshot keeps the balance for the merged view.
    assert.match(snapshot.stdout, /"provider":"deepseek"/);
    assert.match(snapshot.stdout, /12\.34/);
  } else {
    assert.doesNotMatch(snapshot.stdout, /Balance|12\.34/);
    assert.doesNotMatch(snapshot.stdout, /deepseek-flash/);
  }
  assert.doesNotMatch(snapshot.stdout, /sk-fixture-deepseek-key/);
});

test("DeepSeek coverage reports unavailable without hiding the real balance", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const balance = await startDeepseekBalanceApi();
  const home = seedDeepseekHome(workspace, "deepseek-flash", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-fixture-deepseek-key",
    session: true,
  });
  // Simulate a host without the sibling local-usage collector: coverage must
  // degrade to unavailable instead of inventing local totals, while the real
  // account balance still posts.
  fs.rmSync(path.join(workspace.repoDir, "scripts", "deepseek-local-usage.py"), { force: true });
  seedPosterWorkspace(workspace, api.baseUrl, { deepseek_base_url: balance.baseUrl });
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({ projects: {}, codex_accounts: { "deepseek-flash": home } }, null, 2)}\n`,
  );

  const result = await runPoster(workspace);
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const payload = JSON.parse(api.requests.find((request) => request.method === "POST").body);
  const othersField = payload.embeds[0].fields.find(({ name }) => name === "Others");
  assert.ok(othersField);
  assert.match(othersField.value, /\*\*deepseek-flash\*\* \(API\)/);
  assert.match(othersField.value, /Balance: \*\*\$12\.34\*\*/);
  assert.match(othersField.value, /Paid: \$12\.34 · Granted: \$0\.00/);
  assert.match(
    othersField.value,
    /This month: \*unavailable \(Local DeepSeek usage collector unavailable\)\*/,
  );
  assert.match(othersField.value, /\*Balance: whole account · Usage: local Codex\*/);
  assert.doesNotMatch(othersField.value, /This month: \*\*/);
});

test("DeepSeek key grouping issues one balance request per distinct key", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const balance = await startDeepseekBalanceApi();
  installDeepseekUsageHelper(workspace);
  const sharedA = seedDeepseekHome(workspace, "deepseek-primary", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-shared-key-value",
    session: true,
  });
  const sharedB = seedDeepseekHome(workspace, "deepseek-mirror", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-shared-key-value",
    // The same rollout copied into the mirror home: it shares a session id and
    // event identity, so the shared-key group must count it once.
    session: true,
  });
  const other = seedDeepseekHome(workspace, "deepseek-other", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-distinct-key-value",
  });
  seedPosterWorkspace(workspace, api.baseUrl, { deepseek_base_url: balance.baseUrl });
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({
      projects: {},
      codex_accounts: {
        "deepseek-mirror": sharedB,
        "deepseek-other": other,
        "deepseek-primary": sharedA,
      },
    }, null, 2)}\n`,
  );

  const result = await runPoster(workspace);
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const authorizations = balance.requests.map((request) => request.authorization).sort();
  assert.deepEqual(authorizations, ["Bearer sk-distinct-key-value", "Bearer sk-shared-key-value"]);
  const payload = JSON.parse(api.requests.find((request) => request.method === "POST").body);
  const othersField = payload.embeds[0].fields.find(({ name }) => name === "Others");
  assert.match(othersField.value, /deepseek-mirror \+ deepseek-primary \(shared key\)/);
  assert.match(othersField.value, /\*\*deepseek-other\*\*/);
  assert.doesNotMatch(othersField.value, /sk-(?:shared|distinct)-key-value/);
  // The copied rollout is deduplicated, so the shared-key note reports the
  // exact single-copy total for this UTC month rather than double-counting it.
  assert.match(
    othersField.value,
    /\*\*deepseek-mirror \+ deepseek-primary \(shared key\)\*\* \(API\)\nBalance: \*\*\$12\.34\*\*\nPaid: \$12\.34 · Granted: \$0\.00\nThis month: \*\*1\.3k tokens\*\* · 1 session\nTokens: in 900 · out 400 · cached 100\n\*Balance: whole account · Usage: local Codex\*\n/,
  );
});

test("malformed or redirecting DeepSeek balance responses stay unavailable and unexposed", async () => {
  const cases = [
    { name: "malformed", handler: () => ({ status: 200, body: '{"is_available": true, "balance_infos": "nope"}' }) },
    { name: "float-amount", handler: () => ({ status: 200, body: JSON.stringify({ is_available: true, balance_infos: [{ currency: "USD", total_balance: 12.34 }] }) }) },
    {
      name: "duplicate-currency",
      handler: () => ({
        status: 200,
        body: JSON.stringify({
          is_available: true,
          balance_infos: [
            { currency: "USD", total_balance: "1.00" },
            { currency: "USD", total_balance: "2.00" },
          ],
        }),
      }),
    },
    { name: "unauthorized", handler: () => ({ status: 401, body: "sk-leaked-secret-body" }), expect: /HTTP 401/ },
    { name: "rate-limited", handler: () => ({ status: 429, body: "sk-leaked-secret-body" }), expect: /HTTP 429/ },
    { name: "server-error", handler: () => ({ status: 500, body: "sk-leaked-secret-body" }), expect: /HTTP 500/ },
    { name: "oversized", handler: () => ({ status: 200, body: `{"padding":"${"x".repeat(96 * 1024)}"}` }) },
    {
      name: "redirect",
      handler: () => ({
        status: 302,
        headers: { location: "/leaked-secret-body" },
        body: "sk-leaked-secret-body",
      }),
      // A redirect must never be followed to a different origin.
    },
  ];
  for (const testCase of cases) {
    const workspace = createWorkspace();
    const api = await startPosterApi();
    const balance = await startDeepseekBalanceApi(testCase.handler);
    installDeepseekUsageHelper(workspace);
    const home = seedDeepseekHome(workspace, "deepseek-flash", {
      marker: { version: 1, provider: "deepseek" },
      key: "sk-fixture-deepseek-key",
    });
    seedPosterWorkspace(workspace, api.baseUrl, { deepseek_base_url: balance.baseUrl });
    fs.writeFileSync(
      path.join(workspace.repoDir, "registry.json"),
      `${JSON.stringify({ projects: {}, codex_accounts: { "deepseek-flash": home } }, null, 2)}\n`,
    );

    const result = await runPoster(workspace);
    assert.equal(result.exitCode, 0, `${testCase.name}: ${result.stderr || result.stdout}`);
    const payload = api.requests.find((request) => request.method === "POST");
    const othersField = JSON.parse(payload.body).embeds[0].fields.find(({ name }) => name === "Others");
    assert.match(othersField.value, /Balance: \*unavailable/, testCase.name);
    assert.doesNotMatch(othersField.value, /leaked-secret/, testCase.name);
    assert.doesNotMatch(result.stdout + result.stderr, /leaked-secret/, testCase.name);
    assert.ok(!(result.stdout + result.stderr).includes(home), testCase.name);
    if (testCase.expect) {
      assert.match(othersField.value, testCase.expect, testCase.name);
    }
    assert.equal(balance.requests.filter((request) => request.path === "/leaked-secret-body").length, 0, testCase.name);
  }
});

test("DeepSeek home marker and private key are required and validated", () => {
  const keyPrivacyCases = WIN
    ? [
      // On Windows a key is private by its DACL: mode bits mean nothing there.
      "poster.subprocess.run(['icacls', str(loose / 'api-key'), '/grant', '*S-1-5-11:(R)'], check=True, capture_output=True)",
      "print('loose', poster.read_deepseek_key(loose) is None)",
      "shared = root / 'shared'",
      "shared.mkdir()",
      "(shared / 'ccdm-deepseek.json').write_text(json.dumps({'provider': 'deepseek', 'version': 1}))",
      "(shared / 'api-key').write_text('sk-valid-key-value\\n')",
      "print('unprotected_dir', poster.read_deepseek_key(shared) is None)",
    ]
    : [
      "os.chmod(loose / 'api-key', 0o644)",
      "print('loose', poster.read_deepseek_key(loose) is None)",
      "foreign = root / 'foreign'",
      "foreign.mkdir()",
      "(foreign / 'ccdm-deepseek.json').write_text(json.dumps({'provider': 'deepseek', 'version': 1}))",
      "(foreign / 'api-key').write_text('sk-valid-key-value\\n')",
      "os.chmod(foreign / 'api-key', 0o600)",
      "real_euid = os.geteuid()",
      "poster.os.geteuid = lambda: real_euid + 4242",
      "print('foreign_owner', poster.read_deepseek_key(foreign) is None)",
      "poster.os.geteuid = lambda: real_euid",
      "print('current_owner', poster.read_deepseek_key(foreign) == 'sk-valid-key-value')",
      "linked = root / 'linked'",
      "linked.mkdir()",
      "(linked / 'ccdm-deepseek.json').write_text(json.dumps({'provider': 'deepseek', 'version': 1}))",
      "(linked / 'real-key').write_text('sk-valid-key-value\\n')",
      "os.chmod(linked / 'real-key', 0o600)",
      "os.symlink(linked / 'real-key', linked / 'api-key')",
      "print('symlink', poster.read_deepseek_key(linked) is None)",
    ];
  const probe = probePoster([
    "import json, os, tempfile",
    "from pathlib import Path",
    "root = Path(tempfile.mkdtemp())",
    "exact = root / 'exact'",
    "exact.mkdir()",
    "poster.ensure_private_dir(exact)",
    "(exact / 'ccdm-deepseek.json').write_text(json.dumps({'provider': 'deepseek', 'version': 1}))",
    "(exact / 'api-key').write_text('sk-valid-key-value\\n')",
    "os.chmod(exact / 'api-key', 0o600)",
    "print('exact', poster.is_deepseek_home(exact), poster.read_deepseek_key(exact) == 'sk-valid-key-value')",
    "wrong = root / 'wrong'",
    "wrong.mkdir()",
    "poster.ensure_private_dir(wrong)",
    "(wrong / 'ccdm-deepseek.json').write_text(json.dumps({'provider': 'other', 'version': 1}))",
    "(wrong / 'api-key').write_text('sk-valid-key-value\\n')",
    "os.chmod(wrong / 'api-key', 0o600)",
    "print('wrong', poster.is_deepseek_home(wrong))",
    "loose = root / 'loose'",
    "loose.mkdir()",
    "poster.ensure_private_dir(loose)",
    "(loose / 'ccdm-deepseek.json').write_text(json.dumps({'provider': 'deepseek', 'version': 1}))",
    "(loose / 'api-key').write_text('sk-valid-key-value\\n')",
    ...keyPrivacyCases,
    "print('nokey', poster.read_deepseek_key(root / 'missing') is None)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^exact True True$/m);
  assert.match(probe.stdout, /^wrong False$/m);
  assert.match(probe.stdout, /^loose True$/m);
  if (WIN) {
    assert.match(probe.stdout, /^unprotected_dir True$/m);
  } else {
    assert.match(probe.stdout, /^foreign_owner True$/m);
    assert.match(probe.stdout, /^current_owner True$/m);
    assert.match(probe.stdout, /^symlink True$/m);
  }
  assert.match(probe.stdout, /^nokey True$/m);
});

test("DeepSeek credential reads never block on a FIFO", () => {
  const probe = probePosterTimed(20000, [
    "import json, os, tempfile, time",
    "from pathlib import Path",
    "root = Path(tempfile.mkdtemp())",
    "home = root / 'home'",
    "home.mkdir()",
    "(home / 'ccdm-deepseek.json').write_text(json.dumps({'version': 1, 'provider': 'deepseek'}))",
    "make_special = os.mkfifo if hasattr(os, 'mkfifo') else os.mkdir",
    "remove_special = os.unlink if hasattr(os, 'mkfifo') else os.rmdir",
    "make_special(home / 'api-key')",
    "start = time.monotonic()",
    "key = poster.read_deepseek_key(home)",
    "key_elapsed = time.monotonic() - start",
    "print('fifo_key', key is None, key_elapsed < 2.0)",
    "remove_special(home / 'api-key')",
    "os.unlink(home / 'ccdm-deepseek.json')",
    "make_special(home / 'ccdm-deepseek.json')",
    "start = time.monotonic()",
    "marker = poster.is_deepseek_home(home)",
    "marker_elapsed = time.monotonic() - start",
    "print('fifo_marker', marker is False, marker_elapsed < 2.0)",
    "remove_special(home / 'ccdm-deepseek.json')",
    "(home / 'ccdm-deepseek.json').write_text(json.dumps({'version': 1, 'provider': 'deepseek'}))",
    "print('marker_after', poster.is_deepseek_home(home))",
  ].join("\n"));
  assert.equal(probe.status, 0, `FIFO probe must exit cleanly: ${probe.stderr || probe.stdout}`);
  assert.match(probe.stdout, /^fifo_key True True$/m);
  assert.match(probe.stdout, /^fifo_marker True True$/m);
  assert.match(probe.stdout, /^marker_after True$/m);
});

test("DeepSeek balance override config accepts only literal loopback http origins", () => {
  const probe = probePoster([
    "base = {'discord_channel_id': 'fixture-channel'}",
    "print('default', poster.parse_config(dict(base))['deepseek_base_url'])",
    "print('loopback', poster.parse_config({**base, 'deepseek_base_url': 'http://127.0.0.1:4321'})['deepseek_base_url'])",
    "print('zero_port', poster.parse_config({**base, 'deepseek_base_url': 'http://127.0.0.1:0'})['deepseek_base_url'])",
    "print('ipv6', poster.parse_config({**base, 'deepseek_base_url': 'http://[::1]:4321'})['deepseek_base_url'])",
    "for value in ['https://api.deepseek.com', 'http://example.com:80', 'http://127.0.0.1:80/path', 'http://user:pass@127.0.0.1:80', 'http://[::1', 'http://127.0.0.1:65536']:",
    "    try:",
    "        poster.parse_config({**base, 'deepseek_base_url': value})",
    "    except poster.PosterError as error:",
    "        print('rejected', value, 'sk-' not in str(error))",
    "    except Exception as error:",
    "        print('TRACEBACK', value, type(error).__name__)",
    "    else:",
    "        print('ACCEPTED', value)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^default https:\/\/api\.deepseek\.com$/m);
  assert.match(probe.stdout, /^loopback http:\/\/127\.0\.0\.1:4321$/m);
  assert.match(probe.stdout, /^zero_port http:\/\/127\.0\.0\.1:0$/m);
  assert.match(probe.stdout, /^ipv6 http:\/\/\[::1\]:4321$/m);
  for (const value of ["https://api.deepseek.com", "http://example.com:80", "http://127.0.0.1:80/path", "http://user:pass@127.0.0.1:80", "http://[::1", "http://127.0.0.1:65536"]) {
    assert.match(probe.stdout, new RegExp(`^rejected ${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} True$`, "m"));
  }
  assert.doesNotMatch(probe.stdout, /ACCEPTED|TRACEBACK/);
});

test("DeepSeek metric stays a codex display-only note and never shadows ordinary Codex limits", () => {
  const probe = probePoster([
    "import json, os, tempfile",
    "from datetime import datetime, timezone",
    "from pathlib import Path",
    "root = Path(tempfile.mkdtemp())",
    "deepseek_home = root / 'deepseek'",
    "deepseek_home.mkdir()",
    "poster.ensure_private_dir(deepseek_home)",
    "(deepseek_home / 'ccdm-deepseek.json').write_text(json.dumps({'version': 1, 'provider': 'deepseek'}))",
    "(deepseek_home / 'api-key').write_text('sk-unit-test-key\\n')",
    "os.chmod(deepseek_home / 'api-key', 0o600)",
    "ordinary_home = root / 'ordinary'",
    "ordinary_home.mkdir()",
    "poster.read_codex_rate_limits = lambda home: {'planType': 'chatgpt', 'primary': {'usedPercent': 42, 'windowDurationMins': 10080}}",
    "poster._latest_codex_session_data = lambda home: None",
    "poster.fetch_deepseek_balance = lambda key, base_url, **kwargs: {'is_available': True, 'entries': [{'currency': 'USD', 'total': '3.50', 'granted': '0.00', 'topped_up': '3.50'}]}",
    "class FakeUsage:",
    "    @staticmethod",
    "    def collect_month_usage(homes, now):",
    "        return {'status': 'available', 'period': '2026-09', 'input_tokens': 10, 'cached_input_tokens': 0, 'output_tokens': 5, 'reasoning_output_tokens': 0, 'total_tokens': 15, 'sessions': 1, 'partial': False}",
    "registry = {'codex_accounts': {'deepseek-flash': str(deepseek_home), 'work': str(ordinary_home)}}",
    "metrics = poster.collect_codex_metrics(registry, {}, now=datetime(2026, 9, 22, tzinfo=timezone.utc), deepseek_usage=FakeUsage)",
    "deepseek = next(m for m in metrics if m['account'] == 'deepseek-flash')",
    "print('shape', deepseek['provider'], deepseek['limits'] == [], deepseek['source'])",
    "cards = poster._safe_history_cards(metrics)",
    "print('cards', [(c['account'], c['window'], c.get('used_percent')) for c in cards])",
    "print('deepseek_card', any(c['account'] == 'deepseek-flash' for c in cards))",
    "print('note_title', deepseek['dashboard_note']['title'])",
    "print('first_line', deepseek['dashboard_note']['lines'][0])",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^shape codex True deepseek$/m);
  assert.match(probe.stdout, WIN
    ? /^cards \[\('work', 'Weekly', 42\.0\), \('deepseek-flash', 'balance', None\)\]\r?$/m
    : /^cards \[\('work', 'Weekly', 42\.0\)\]$/m);
  assert.match(probe.stdout, WIN ? /^deepseek_card True\r?$/m : /^deepseek_card False$/m);
  assert.match(probe.stdout, /^note_title deepseek-flash · API$/m);
  assert.match(probe.stdout, /^first_line Balance: \*\*\$3\.50\*\*$/m);
});

test("DeepSeek balance transport failures degrade to a bounded unavailable reason", () => {
  const probe = probePoster([
    "from urllib.error import URLError",
    "class Boom:",
    "    def open(self, request, timeout=None):",
    "        raise URLError('fixture timeout')",
    "try:",
    "    poster.fetch_deepseek_balance('sk-unit-test-key', 'http://127.0.0.1:9', opener=Boom())",
    "except poster.PosterError as error:",
    "    print('timeout', 'unavailable' in str(error).lower() or 'failed' in str(error).lower())",
    "try:",
    "    poster.fetch_deepseek_balance('sk-unit-test-key', 'http://127.0.0.1:9', opener=Boom(), timeout=1)",
    "except poster.PosterError as error:",
    "    print('no_key', 'sk-unit-test-key' not in str(error))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^timeout True$/m);
  assert.match(probe.stdout, /^no_key True$/m);
});

test("DeepSeek multi-currency balances stay separate and never sum", () => {
  const probe = probePoster([
    "payload = {'is_available': False, 'balance_infos': [",
    "    {'currency': 'USD', 'total_balance': '12.34', 'granted_balance': '0.00', 'topped_up_balance': '12.34'},",
    "    {'currency': 'CNY', 'total_balance': '88.00', 'granted_balance': '8.00', 'topped_up_balance': '80.00'},",
    "]}",
    "balance = {'status': 'available', **poster.parse_deepseek_balance(payload)}",
    "note_lines, text_lines = poster._deepseek_display('deepseek-flash', balance, {'status': 'available', 'period': '2026-09', 'total_tokens': 0, 'sessions': 0, 'partial': False})",
    "print('line', note_lines[0])",
    "print('all', '|'.join(note_lines))",
    "print('text', text_lines[0])",
    "print('note_count', len(note_lines))",
    "_, ref_lines = poster._deepseek_display('deepseek-flash', balance, {'status': 'available', 'period': '2026-09', 'total_tokens': 0, 'sessions': 0, 'partial': False}, reference={'currency': 'CNY', 'amount': '100.00'})",
    "print('ref_line', ref_lines[0])",
    "exact = poster.parse_deepseek_balance({'is_available': True, 'balance_infos': [",
    "    {'currency': 'USD', 'total_balance': '0.10', 'granted_balance': '0.00', 'topped_up_balance': '0.10'}]})['entries'][0]",
    "print('exact', exact['total'], exact['topped_up'], exact['granted'])",
    "for bad in [",
    "    {'is_available': True, 'balance_infos': [{'currency': 'usd', 'total_balance': '1'}]},",
    "    {'is_available': True, 'balance_infos': [{'currency': 'EUR', 'total_balance': '1.00', 'granted_balance': '0.00', 'topped_up_balance': '1.00'}]},",
    "    {'is_available': True, 'balance_infos': [{'currency': 'USD', 'total_balance': '1e3'}]},",
    "    {'is_available': True, 'balance_infos': [{'currency': 'USD', 'total_balance': '-1'}]},",
    "    {'is_available': True, 'balance_infos': [{'currency': 'USD', 'total_balance': '1.00', 'granted_balance': '0.00'}]},",
    "    {'is_available': True, 'balance_infos': [{'currency': 'USD', 'total_balance': '1.00', 'granted_balance': 'nope', 'topped_up_balance': '1.00'}]},",
    "]:",
    "    try:",
    "        poster.parse_deepseek_balance(bad)",
    "    except poster.PosterError:",
    "        print('rejected', bad['balance_infos'][0]['currency'], bad['balance_infos'][0].get('total_balance'), bad['balance_infos'][0].get('granted_balance'))",
    "    else:",
    "        print('ACCEPTED', bad)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^line Balance: \*\*\$12\.34\*\* · \*\*¥88\.00\*\*$/m);
  assert.match(probe.stdout, /^text Balance: \*\*\$12\.34\*\* · \*\*¥88\.00\*\*$/m);
  assert.match(
    probe.stdout,
    /^all Balance: \*\*\$12\.34\*\* · \*\*¥88\.00\*\*\|USD: paid \$12\.34 · granted \$0\.00 · CNY: paid ¥80\.00 · granted ¥8\.00\|\*insufficient for API calls\*\|This month: \*\*0 tokens\*\* · 0 sessions\|\*Balance: whole account · Usage: local Codex\*$/m,
  );
  assert.doesNotMatch(probe.stdout, /100\.34/, "currencies must never be summed");
  assert.match(probe.stdout, /^note_count 5$/m);
  // A CNY reference meters only the CNY balance and still never sums currencies.
  assert.match(probe.stdout, /^ref_line Balance: `\[##\.{13}\]` \*\*12% used · 88% left\*\* · ¥88\.00 of ¥100\.00 ref$/m);
  assert.doesNotMatch(probe.stdout, /\[[#.]+\]` \*\*.*left\*\* · \$/);
  assert.match(probe.stdout, /^exact 0\.10 0\.10 0\.00$/m);
  assert.match(probe.stdout, /^rejected usd 1 None$/m);
  assert.match(probe.stdout, /^rejected EUR 1\.00 0\.00$/m);
  assert.match(probe.stdout, /^rejected USD 1e3 None$/m);
  assert.match(probe.stdout, /^rejected USD -1 None$/m);
  assert.match(probe.stdout, /^rejected USD 1\.00 0\.00$/m);
  assert.match(probe.stdout, /^rejected USD 1\.00 nope$/m);
  assert.doesNotMatch(probe.stdout, /ACCEPTED/);
});

test("DeepSeek balance requests are refused outside the official or loopback origins", () => {
  const probe = probePoster([
    "from urllib.error import URLError",
    "class Recorder:",
    "    def __init__(self):",
    "        self.urls = []",
    "    def open(self, request, timeout=None):",
    "        self.urls.append(request.full_url)",
    "        raise RuntimeError('refused origins must never be contacted')",
    "recorder = Recorder()",
    "for base in ['https://example.com', 'http://user:pass@127.0.0.1:9', 'https://api.deepseek.com.evil.test', 'http://127.0.0.1:9/path']:",
    "    try:",
    "        poster.fetch_deepseek_balance('sk-unit-test-key', base, opener=recorder)",
    "    except poster.PosterError as error:",
    "        print('refused', base, 'sk-unit-test-key' not in str(error))",
    "    else:",
    "        print('SENT', base)",
    "print('sent_count', len(recorder.urls))",
    "class Capture:",
    "    def open(self, request, timeout=None):",
    "        print('url', request.full_url)",
    "        raise URLError('fixture stop')",
    "try:",
    "    poster.fetch_deepseek_balance('sk-unit-test-key', 'https://api.deepseek.com', opener=Capture())",
    "except poster.PosterError as error:",
    "    print('official_error', 'sk-unit-test-key' not in str(error))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  for (const value of ["https://example.com", "http://user:pass@127.0.0.1:9", "https://api.deepseek.com.evil.test", "http://127.0.0.1:9/path"]) {
    assert.match(probe.stdout, new RegExp(`^refused ${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} True$`, "m"));
  }
  assert.match(probe.stdout, /^sent_count 0$/m);
  assert.match(probe.stdout, /^url https:\/\/api\.deepseek\.com\/user\/balance$/m);
  assert.match(probe.stdout, /^official_error True$/m);
  assert.doesNotMatch(probe.stdout, /SENT/);
});

test("legacy get_codex_stats reports real DeepSeek balance instead of a placeholder", () => {
  const probe = probePoster([
    "import json, os, tempfile",
    "from pathlib import Path",
    "root = Path(tempfile.mkdtemp())",
    "home = root / 'deepseek'",
    "home.mkdir()",
    "poster.ensure_private_dir(home)",
    "(home / 'ccdm-deepseek.json').write_text(json.dumps({'version': 1, 'provider': 'deepseek'}))",
    "(home / 'api-key').write_text('sk-unit-test-key\\n')",
    "os.chmod(home / 'api-key', 0o600)",
    "poster.load_deepseek_usage_module = lambda path=None: None",
    "poster.fetch_deepseek_balance = lambda key, base_url, **kwargs: {'is_available': True, 'entries': [{'currency': 'USD', 'total': '5.00', 'granted': '0.00', 'topped_up': '5.00'}]}",
    "registry = {'codex_accounts': {'deepseek-flash': str(home)}}",
    "text = poster.get_codex_stats(registry)",
    "print('placeholder', 'metrics path' in text)",
    "print('balance', 'Balance: **$5.00**\\nPaid: $5.00 · Granted: $0.00' in text)",
    "print('local_label', 'local Codex' in text or 'Local usage' in text)",
    "home_text = poster.get_codex_home_stats(home, 'deepseek-flash')",
    "print('home_placeholder', 'metrics path' in home_text)",
    "print('home_balance', 'Balance: **$5.00**' in home_text)",
    "print('no_accounts', poster.get_codex_stats({'codex_accounts': {}}) is None)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^placeholder False$/m);
  assert.match(probe.stdout, /^balance True$/m);
  assert.match(probe.stdout, /^local_label True$/m);
  assert.match(probe.stdout, /^home_placeholder False$/m);
  assert.match(probe.stdout, /^home_balance True$/m);
  assert.match(probe.stdout, /^no_accounts True$/m);
});

// ---------------------------------------------------------------------------
// DeepSeek text-only report: references, conflicts, and no image workflow.
// ---------------------------------------------------------------------------

test("DeepSeek balance references accept only USD/CNY positive decimals with no extra fields", () => {
  const probe = probePoster([
    "base = {'discord_channel_id': 'fixture-channel'}",
    "print('default', poster.parse_config(dict(base))['deepseek_balance_references'])",
    "print('usd', poster.parse_config({**base, 'deepseek_balance_references': {'deepseek-flash': {'currency': 'USD', 'amount': '50.00'}}})['deepseek_balance_references'])",
    "print('cny', poster.parse_config({**base, 'deepseek_balance_references': {'a': {'currency': 'CNY', 'amount': '88'}}})['deepseek_balance_references'])",
    "for bad in [",
    "    {'a': {'currency': 'usd', 'amount': '1'}},",
    "    {'a': {'currency': 'EUR', 'amount': '1'}},",
    "    {'a': {'currency': 'USD', 'amount': '0'}},",
    "    {'a': {'currency': 'USD', 'amount': '-1'}},",
    "    {'a': {'currency': 'USD', 'amount': '1e3'}},",
    "    {'a': {'currency': 'USD', 'amount': '1.5', 'url': 'http://example.com'}},",
    "    {'a': {'currency': 'USD', 'amount': 50}},",
    "    {'': {'currency': 'USD', 'amount': '1'}},",
    "    {'a': 'nope'},",
    "    [],",
    "]:",
    "    try:",
    "        poster.parse_config({**base, 'deepseek_balance_references': bad})",
    "    except poster.PosterError as error:",
    "        print('rejected', 'sk-' not in str(error), 'http' not in str(error))",
    "    except Exception as error:",
    "        print('TRACEBACK', type(error).__name__)",
    "    else:",
    "        print('ACCEPTED', bad)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^default \{\}$/m);
  assert.match(probe.stdout, /^usd \{'deepseek-flash': \{'currency': 'USD', 'amount': '50\.00'\}\}$/m);
  assert.match(probe.stdout, /^cny \{'a': \{'currency': 'CNY', 'amount': '88'\}\}$/m);
  assert.equal((probe.stdout.match(/^rejected True True$/gm) || []).length, 10);
  assert.doesNotMatch(probe.stdout, /ACCEPTED|TRACEBACK/);
});

test("scheduled poster posts a referenced DeepSeek block with the inline used-balance meter", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const balance = await startDeepseekBalanceApi();
  installDeepseekUsageHelper(workspace);
  const home = seedDeepseekHome(workspace, "deepseek-flash", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-fixture-deepseek-key",
    session: true,
    stamp: "2026-09-22T10:00:00Z",
  });
  const historyPath = path.join(workspace.homeDir, "Library", "Application Support", "CCDM", "usage-stats", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, {
    deepseek_base_url: balance.baseUrl,
    deepseek_balance_references: { "deepseek-flash": { currency: "USD", amount: "50.00" } },
    history_db_path: historyPath,
  });
  fs.writeFileSync(
    path.join(workspace.repoDir, "registry.json"),
    `${JSON.stringify({ projects: {}, codex_accounts: { "deepseek-flash": home } }, null, 2)}\n`,
  );

  const result = await runPoster(workspace, {
    args: ["--scheduled"],
    env: { CCDM_TEST_NOW: "2026-09-23T10:30:00Z", CCDM_USAGE_STATS_NOTIFY: "0" },
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Posted usage report/);

  const posts = api.requests.filter((request) => request.method === "POST");
  assert.equal(posts.length, 1, "the scheduled report is a single text post");
  assert.equal(posts[0].contentType, "application/json");
  assert.doesNotMatch(posts[0].body, /multipart\/form-data/);
  assert.doesNotMatch(posts[0].body, /filename="[^"]*\.png"/);
  const othersField = JSON.parse(posts[0].body).embeds[0].fields.find(({ name }) => name === "Others");
  assert.equal(
    othersField.value,
    [
      "**deepseek-flash** (API)",
      "Balance: `[###########....]` **75% used · 25% left** · $12.34 of $50.00 ref",
      "Paid: $12.34 · Granted: $0.00",
      "This month: **1.3k tokens** · 1 session",
      "Tokens: in 900 · out 400 · cached 100",
      "*Balance: whole account · Usage: local Codex*",
    ].join("\n"),
  );
  assert.equal(balance.requests.length, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /sk-fixture-deepseek-key/);
});

function seedOpenrouterHome(workspace, alias, options = {}) {
  const home = path.join(workspace.homeDir, alias);
  fs.mkdirSync(home, { recursive: true });
  protectDir(home);
  if (options.marker !== undefined) {
    fs.writeFileSync(path.join(home, "ccdm-openrouter.json"), `${JSON.stringify(options.marker)}\n`);
  }
  if (options.key !== undefined) {
    fs.writeFileSync(path.join(home, "api-key"), `${options.key}\n`);
    if (!WIN) fs.chmodSync(path.join(home, "api-key"), options.keyMode ?? 0o600);
  }
  return home;
}

test("poster places DeepSeek and OpenRouter in a separate Others section after Antigravity while keeping pure Codex in Codex", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const deepseekApi = await startDeepseekBalanceApi();
  const openrouterRequests = [];
  const openrouterServer = http.createServer((req, res) => {
    openrouterRequests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    if (req.url === "/api/v1/credits") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { total_credits: 20, total_usage: 2 } }));
      return;
    }
    if (req.url === "/api/v1/key") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { usage: 0.4, usage_daily: 0.09, usage_weekly: 0.4, usage_monthly: 0.36 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => openrouterServer.listen(0, "127.0.0.1", resolve));
  const openrouterBaseUrl = `http://127.0.0.1:${openrouterServer.address().port}`;
  try {
    installDeepseekUsageHelper(workspace);
    const codexHome = path.join(workspace.homeDir, ".codex-main");
    fs.mkdirSync(codexHome, { recursive: true });
    const deepseekHome = seedDeepseekHome(workspace, "deepseek", {
      marker: { version: 1, provider: "deepseek" },
      key: "sk-fixture-deepseek-key",
      session: true,
    });
    const openrouterHome = seedOpenrouterHome(workspace, ".codex-openrouter", {
      marker: { version: 1, provider: "openrouter", model: "~openai/gpt-luna-latest" },
      key: "sk-or-v1-fixture-openrouter-key",
    });

    seedPosterWorkspace(workspace, api.baseUrl, {
      deepseek_base_url: deepseekApi.baseUrl,
      openrouter_base_url: openrouterBaseUrl,
    });
    fs.writeFileSync(
      path.join(workspace.repoDir, "registry.json"),
      `${JSON.stringify({
        projects: {},
        default_codex_account: "codex-main",
        codex_accounts: {
          "codex-main": codexHome,
          deepseek: deepseekHome,
          openrouter: openrouterHome,
        },
      }, null, 2)}\n`,
    );
    const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
    fs.writeFileSync(responsesPath, `${JSON.stringify({
      [codexHomeKey(codexHome)]: {
        rateLimits: { planType: "chatgpt", primary: { usedPercent: 18, windowDurationMins: 10080 } },
      },
    }, null, 2)}\n`);

    const result = await runPoster(workspace, {
      env: {
        CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath,
      },
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    const payload = JSON.parse(api.requests.find((request) => request.method === "POST").body);
    assert.deepEqual(
      payload.embeds[0].fields.map(({ name }) => name),
      ["Claude Code", "Codex", "Others"],
    );
    const codexField = payload.embeds[0].fields.find(({ name }) => name === "Codex");
    const othersField = payload.embeds[0].fields.find(({ name }) => name === "Others");
    assert.match(codexField.value, /\*\*codex-main\*\*/);
    assert.match(codexField.value, /Weekly:.*18%/);
    assert.doesNotMatch(codexField.value, /deepseek|openrouter/i);
    assert.match(othersField.value, /\*\*deepseek\*\* \(API\)/);
    assert.match(
      othersField.value,
      /\*\*openrouter\*\* \(API\)\nBalance: `\[#\.\.\.\.\.\.\.\.\.\.\.\.\.\.\]` \*\*10% used · 90% left\*\* · \$18\.00 of \$20\.00\nKey spend: \$0\.09 today · \$0\.40 7d · \$0\.36 month\n\*Balance: whole account · Key spend: this API key\*/,
    );
    assert.equal(readState(workspace.stateDir).fixtures.codex.stdioInvocations.length, 1);
    assert.deepEqual(
      openrouterRequests.map(({ path: reqPath, authorization }) => [reqPath, authorization]),
      [
        ["/api/v1/credits", "Bearer sk-or-v1-fixture-openrouter-key"],
        ["/api/v1/key", "Bearer sk-or-v1-fixture-openrouter-key"],
      ],
    );
    assert.doesNotMatch(result.stdout + result.stderr + othersField.value, /sk-or-v1-fixture-openrouter-key/);

    const dryRun = await runScript(workspace, POSTER, {
      args: ["--dry-run"],
      env: {
        CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath,
      },
    });
    assert.equal(dryRun.exitCode, 0, dryRun.stderr || dryRun.stdout);
    assert.match(dryRun.stdout, /## Others\n\*\*deepseek\*\* \(API\)/);
    assert.match(dryRun.stdout, /\*\*openrouter\*\* \(API\)/);
    assert.doesNotMatch(dryRun.stdout + dryRun.stderr, /sk-or-v1-fixture-openrouter-key/);
  } finally {
    await new Promise((resolve) => openrouterServer.close(resolve));
  }
});

test("OpenRouter balance responses refuse redirects, malformed payloads, and non-loopback overrides without leaking keys", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  let mode = "redirect";
  const openrouterRequests = [];
  const openrouterServer = http.createServer((req, res) => {
    openrouterRequests.push(req.url);
    if (mode === "redirect") {
      res.writeHead(302, { Location: "/leaked-openrouter-redirect" });
      res.end("sk-or-v1-leaked-body");
      return;
    }
    if (mode === "malformed") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { total_credits: true, total_usage: "bad" } }));
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(`{"data":{"total_credits":10,"total_usage":1,"pad":"${"x".repeat(70000)}"}}`);
      return;
    }
    res.writeHead(500);
    res.end("sk-or-v1-leaked-error");
  });
  await new Promise((resolve) => openrouterServer.listen(0, "127.0.0.1", resolve));
  const openrouterBaseUrl = `http://127.0.0.1:${openrouterServer.address().port}`;
  try {
    const openrouterHome = seedOpenrouterHome(workspace, ".codex-openrouter", {
      marker: { version: 1, provider: "openrouter" },
      key: "sk-or-v1-secret-test-key",
    });
    seedPosterWorkspace(workspace, api.baseUrl, { openrouter_base_url: openrouterBaseUrl });
    fs.writeFileSync(
      path.join(workspace.repoDir, "registry.json"),
      `${JSON.stringify({ projects: {}, codex_accounts: { openrouter: openrouterHome } }, null, 2)}\n`,
    );

    // 1. Redirect is refused without following Location or leaking the response body/key.
    const redirectResult = await runPoster(workspace);
    assert.equal(redirectResult.exitCode, 0, redirectResult.stderr || redirectResult.stdout);
    const redirectPayload = JSON.parse(api.requests.filter((r) => r.method === "POST").at(-1).body);
    const redirectOthers = redirectPayload.embeds[0].fields.find(({ name }) => name === "Others");
    assert.ok(redirectOthers);
    assert.match(redirectOthers.value, /Balance: \*unavailable \(OpenRouter balance unavailable \(HTTP 302\)\)\*/);
    assert.doesNotMatch(redirectOthers.value + redirectResult.stdout + redirectResult.stderr, /sk-or-v1-secret-test-key|leaked-body/);
    assert.ok(openrouterRequests.includes("/api/v1/credits"), "expected OpenRouter credits request to reach the test server");
    assert.equal(openrouterRequests.includes("/leaked-openrouter-redirect"), false);

    // 2. Malformed payload and oversized payload degrade cleanly to unavailable.
    for (const nextMode of ["malformed", "oversized"]) {
      mode = nextMode;
      const beforeCount = openrouterRequests.length;
      const run = await runPoster(workspace);
      assert.equal(run.exitCode, 0, run.stderr || run.stdout);
      assert.ok(openrouterRequests.length > beforeCount, `expected request in ${nextMode} mode`);
      const payload = JSON.parse(api.requests.filter((r) => r.method === "POST").at(-1).body);
      const others = payload.embeds[0].fields.find(({ name }) => name === "Others");
      assert.match(others.value, /Balance: \*unavailable \(OpenRouter balance unavailable\)\*/);
      assert.doesNotMatch(others.value + run.stdout + run.stderr, /sk-or-v1-secret-test-key/);
    }

    // 3. Non-loopback openrouter_base_url override is refused by --validate-config.
    seedPosterWorkspace(workspace, api.baseUrl, { openrouter_base_url: "https://evil.example" });
    const badConfig = await runScript(workspace, POSTER, { args: ["--validate-config"] });
    assert.notEqual(badConfig.exitCode, 0);
    assert.match(badConfig.stderr + badConfig.stdout, /openrouter_base_url|loopback/i);
  } finally {
    await new Promise((resolve) => openrouterServer.close(resolve));
  }
});

test("OpenRouter handles credits-403 key-spend fallback, shared keys, edge numbers, dual markers, 4-section embed ordering, and Windows collect-only history cards", async () => {
  const workspace = createWorkspace();
  const homeA = seedOpenrouterHome(workspace, "or-a", {
    marker: { version: 1, provider: "openrouter" },
    key: "sk-or-v1-shared-key",
  });
  const homeB = seedOpenrouterHome(workspace, "or-b", {
    marker: { version: 1, provider: "openrouter" },
    key: "sk-or-v1-shared-key",
  });
  const dualHome = seedDeepseekHome(workspace, "dual", {
    marker: { version: 1, provider: "deepseek" },
    key: "sk-deepseek-dual-key",
  });
  fs.writeFileSync(
    path.join(dualHome, "ccdm-openrouter.json"),
    `${JSON.stringify({ version: 1, provider: "openrouter" })}\n`,
  );
  const boolVersionHome = seedOpenrouterHome(workspace, "bool-ver", {
    marker: { version: true, provider: "openrouter" },
    key: "sk-or-v1-bool-key",
  });

  const server = http.createServer((req, res) => {
    if (req.url === "/api/v1/credits") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "management key required" }));
      return;
    }
    if (req.url === "/api/v1/key") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { usage: 1.25, usage_daily: 0.12, usage_weekly: 0.55, usage_monthly: 1.25 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const probe = await new Promise((resolve, reject) => {
      const child = spawn(PYTHON, ["-c", [
        "import importlib.util, json, pathlib, sys",
        "spec = importlib.util.spec_from_file_location('poster', sys.argv[1])",
        "poster = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(poster)",
        "home_a, home_b, dual_home, bool_home, base_url = map(str, sys.argv[2:7])",
        "# Marker bool rejection and dual-marker dedupe",
        "assert poster.is_openrouter_home(pathlib.Path(bool_home)) is False",
        "groups = poster._openrouter_account_groups([",
        "  {'label': 'or-b', 'home': pathlib.Path(home_b)},",
        "  {'label': 'or-a', 'home': pathlib.Path(home_a)},",
        "  {'label': 'dual', 'home': pathlib.Path(dual_home)},",
        "])",
        "assert len(groups) == 1 and groups[0]['label'] == 'or-a + or-b (shared key)', groups",
        "# Credits 403 preserves /api/v1/key spend",
        "bal = poster._openrouter_balance_state('sk-or-v1-shared-key', base_url, poster.fetch_openrouter_balance)",
        "assert bal['status'] == 'unavailable' and 'HTTP 403' in bal['reason'], bal",
        "_, lines = poster._openrouter_display(bal)",
        "assert any('HTTP 403' in l for l in lines) and any('Key spend: $0.12 today · $0.55 7d · $1.25 month' in l for l in lines), lines",
        "assert lines[-1] == poster.OPENROUTER_FOOTER, lines",
        "# Rounding sums to 100%, -0.0 normalized, overdrawn shown, overflow rejected",
        "assert poster._openrouter_non_negative_number(10**400) is None",
        "assert poster._openrouter_non_negative_number(1e15) is None",
        "assert str(poster._openrouter_non_negative_number(-0.0)) == '0.0'",
        "parsed_round = poster.parse_openrouter_credits({'data': {'total_credits': 200, 'total_usage': 115}})",
        "_, rlines = poster._openrouter_display({'status': 'available', **parsed_round, 'key_info': None})",
        "assert '**57% used · 43% left**' in rlines[0] and rlines[-1] == poster.OPENROUTER_BALANCE_ONLY_FOOTER, rlines",
        "parsed_over = poster.parse_openrouter_credits({'data': {'total_credits': 10, 'total_usage': 12.5}})",
        "_, olines = poster._openrouter_display({'status': 'available', **parsed_over, 'key_info': {'usage': 3.5}})",
        "assert '(overdrawn $2.50)' in olines[0] and 'Key spend: $3.50 total' in olines[1], olines",
        "parsed_zero = poster.parse_openrouter_credits({'data': {'total_credits': 0, 'total_usage': 0}})",
        "_, zlines = poster._openrouter_display({'status': 'available', **parsed_zero, 'key_info': None})",
        "assert zlines[0] == 'Balance: **$0.00**', zlines",
        "# Non-loopback origin refused directly",
        "try:",
        "  poster.fetch_openrouter_balance('sk-or-v1-shared-key', 'https://evil.example')",
        "  raise AssertionError('expected PosterError')",
        "except poster.PosterError:",
        "  pass",
        "# 4-section ordering and Others (cont.) packing",
        "others_vals = poster._pack_field_values([f'**or-{i}** (API)\\n' + ('x' * 600) for i in range(3)])",
        "assert len(others_vals) == 3",
        "embed = poster._usage_report_embed(['c'], ['x'], ['a'], others_vals)",
        "assert [f['name'] for f in embed['fields']] == ['Claude Code', 'Codex', 'Antigravity', 'Others', 'Others (cont.)', 'Others (cont.)']",
        "# History cards: recorded on Windows collect-only, omitted on macOS",
        "metrics = poster.collect_openrouter_metrics({}, {'codex_accounts': {'or-a': home_a}}, balance_fetcher=lambda _k, _u: {'total_credits': 20, 'total_usage': 2, 'remaining': 18, 'overdrawn': 0.0, 'key_info': None})",
        "assert len(metrics) == 1",
        "poster.COLLECT_ONLY_PLATFORM = False",
        "assert poster._safe_history_cards(metrics) == []",
        "poster.COLLECT_ONLY_PLATFORM = True",
        "cards = poster._safe_history_cards(metrics)",
        "assert len(cards) == 1 and cards[0]['provider'] == 'openrouter' and cards[0]['remaining'] == 18.0, cards",
        "print('ALL_OK')",
      ].join("\n"), path.join(workspace.repoDir, POSTER), homeA, homeB, dualHome, boolVersionHome, baseUrl], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    assert.match(probe.stdout, /^ALL_OK$/m);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("scheduled poster never renders or attaches images even when the renderer is missing", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "Library", "Application Support", "CCDM", "usage-stats", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  // Simulate a host without Pillow and without the trend renderer at all.
  fs.rmSync(path.join(workspace.repoDir, "scripts", "usage-dashboard-renderer.py"), { force: true });

  const result = await runPoster(workspace, {
    args: ["--scheduled"],
    env: { CCDM_TEST_NOW: "2026-09-23T10:30:00Z", CCDM_USAGE_STATS_NOTIFY: "0" },
  });
  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Posted usage report/);
  const posts = api.requests.filter((request) => request.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].contentType, "application/json");
  assert.doesNotMatch(posts[0].body, /multipart\/form-data|image\/png|filename=/);
  // No trend or dashboard PNG is ever materialized in the history directory.
  const historyDir = path.dirname(historyPath);
  const pngs = fs.existsSync(historyDir)
    ? fs.readdirSync(historyDir).filter((name) => name.endsWith(".png"))
    : [];
  assert.deepEqual(pngs, []);
  // The poster module no longer references the retired DeepSeek renderer.
  assert.doesNotMatch(
    fs.readFileSync("scripts/usage-stats-poster.py", "utf8"),
    /deepseek-dashboard-renderer|DEEPSEEK_RENDERER/,
  );
});

test("DeepSeek reference budget is per-group and omitted on a shared-key conflict", () => {
  const probe = probePoster([
    "import json, os, tempfile",
    "from datetime import datetime, timezone",
    "from pathlib import Path",
    "root = Path(tempfile.mkdtemp())",
    "def mkhome(name, key):",
    "    home = root / name",
    "    home.mkdir()",
    "    poster.ensure_private_dir(home)",
    "    (home / 'ccdm-deepseek.json').write_text(json.dumps({'version': 1, 'provider': 'deepseek'}))",
    "    (home / 'api-key').write_text(key + '\\n')",
    "    os.chmod(home / 'api-key', 0o600)",
    "    return home",
    "shared_a = mkhome('deepseek-primary', 'sk-shared-key-value')",
    "shared_b = mkhome('deepseek-mirror', 'sk-shared-key-value')",
    "other = mkhome('deepseek-other', 'sk-distinct-key-value')",
    "class FakeUsage:",
    "    @staticmethod",
    "    def collect_month_usage(homes, now):",
    "        return {'status': 'available', 'period': '2026-09', 'input_tokens': 10, 'cached_input_tokens': 0, 'output_tokens': 5, 'reasoning_output_tokens': 0, 'total_tokens': 15, 'sessions': 1, 'partial': False}",
    "poster.fetch_deepseek_balance = lambda key, base_url, **kwargs: {'is_available': True, 'entries': [{'currency': 'USD', 'total': '34.13', 'granted': '0.00', 'topped_up': '34.13'}]}",
    "registry = {'codex_accounts': {'deepseek-primary': str(shared_a), 'deepseek-mirror': str(shared_b), 'deepseek-other': str(other)}}",
    "def run(references):",
    "    return poster.collect_codex_metrics(registry, {'deepseek_balance_references': references}, now=datetime(2026, 9, 22, 18, tzinfo=timezone.utc), deepseek_usage=FakeUsage)",
    "one = run({'deepseek-mirror': {'currency': 'USD', 'amount': '50.00'}, 'deepseek-other': {'currency': 'USD', 'amount': '20.00'}})",
    "shared = next(m for m in one if m['account'].startswith('deepseek-mirror'))",
    "other_metric = next(m for m in one if m['account'] == 'deepseek-other')",
    "print('shared_line', shared['text'].splitlines()[1])",
    "print('other_line', other_metric['text'].splitlines()[1])",
    "conflict = run({'deepseek-primary': {'currency': 'USD', 'amount': '50.00'}, 'deepseek-mirror': {'currency': 'USD', 'amount': '80.00'}})",
    "shared2 = next(m for m in conflict if m['account'].startswith('deepseek-mirror'))",
    "body = shared2['text']",
    "print('conflict_bar', '[#' in body or '[.' in body)",
    "print('conflict_balance', 'Balance: **$34.13**' in body)",
    "print('conflict_usage', 'This month: **15 tokens** · 1 session' in body)",
    "print('conflict_status', 'Balance reference: *omitted (conflicting configured references for shared key)*' in body)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  // The applying alias wins even though the shared-key label combines two homes.
  assert.match(probe.stdout, /^shared_line Balance: `\[#####\.{10}\]` \*\*32% used · 68% left\*\* · \$34\.13 of \$50\.00 ref$/m);
  // Balance above the reference shows zero usage and an honest remaining percentage.
  assert.match(probe.stdout, /^other_line Balance: `\[\.{15}\]` \*\*0% used · 171% left\*\* · \$34\.13 of \$20\.00 ref$/m);
  assert.match(probe.stdout, /^conflict_bar False$/m);
  assert.match(probe.stdout, /^conflict_balance True$/m);
  assert.match(probe.stdout, /^conflict_usage True$/m);
  assert.match(probe.stdout, /^conflict_status True$/m);
});

test("DeepSeek block keeps amount-only output when the balance or local usage is unavailable", () => {
  const probe = probePoster([
    "usage = {'status': 'available', 'period': '2026-09', 'input_tokens': 900, 'cached_input_tokens': 0, 'output_tokens': 400, 'reasoning_output_tokens': 0, 'total_tokens': 1300, 'sessions': 1, 'partial': True}",
    "balance = {'status': 'available', 'is_available': True, 'entries': [{'currency': 'USD', 'total': '34.13', 'granted': '0.00', 'topped_up': '34.13'}]}",
    "print('no_ref', poster._deepseek_display('deepseek-flash', balance, usage)[1][0])",
    "print('partial', [line for line in poster._deepseek_display('deepseek-flash', balance, usage)[1] if line.startswith('This month:')][0])",
    "missing_usage = {'status': 'unavailable', 'reason': 'Local DeepSeek usage collector unavailable'}",
    "print('no_usage', poster._deepseek_display('deepseek-flash', balance, missing_usage)[1][-2])",
    "missing_balance = {'status': 'unavailable', 'reason': 'DeepSeek balance unavailable (HTTP 401)'}",
    "missing_lines = poster._deepseek_display('deepseek-flash', missing_balance, usage)[1]",
    "print('no_balance', missing_lines[0])",
    "print('no_balance_usage', [line for line in missing_lines if line.startswith('This month:')][0])",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^no_ref Balance: \*\*\$34\.13\*\*$/m);
  assert.match(probe.stdout, /^partial This month: \*\*1\.3k tokens\*\* · 1 session · partial$/m);
  assert.match(probe.stdout, /^no_usage This month: \*unavailable \(Local DeepSeek usage collector unavailable\)\*$/m);
  assert.match(probe.stdout, /^no_balance Balance: \*unavailable \(DeepSeek balance unavailable \(HTTP 401\)\)\*$/m);
  assert.match(probe.stdout, /^no_balance_usage This month: \*\*1\.3k tokens\*\* · 1 session · partial$/m);
});

// Claude credentials from .credentials.json: fixture homes only. The store override
// lets these run on every OS; the Windows default is proven by the win32 cases.
const FILE_STORE = { CCDM_CLAUDE_CREDENTIALS_STORE: "file" };

function protectCredentialsDir(workspace, dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (!WIN) return;
  const sid = spawnSync(PYTHON, ["-c", "import sys; sys.path.insert(0, 'scripts'); from ccdmlib.platform.private_fs import current_user_sid; print(current_user_sid())"], { cwd: workspace.repoDir, encoding: "utf8" });
  assert.equal(sid.status, 0, sid.stderr);
  const icacls = spawnSync("icacls", [dir, "/inheritance:r", "/grant:r", `*${sid.stdout.trim()}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"], { encoding: "utf8" });
  assert.equal(icacls.status, 0, icacls.stdout);
}

function writeCredentialsFile(workspace, oauth, { name = ".claude", raw = null } = {}) {
  const dir = path.join(workspace.homeDir, name);
  protectCredentialsDir(workspace, dir);
  const file = path.join(dir, ".credentials.json");
  fs.writeFileSync(file, raw ?? JSON.stringify({ claudeAiOauth: oauth }));
  return file;
}

function readSnapshot(historyPath) {
  const probe = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(connection.execute('select payload_json from snapshots').fetchone()[0])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  return probe.stdout;
}

test("poster reads Claude limits from .credentials.json and leaves the file untouched", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  const file = writeCredentialsFile(workspace, { accessToken: "fixture-oauth-token", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000 });
  const before = fs.readFileSync(file);
  const mtimeBefore = fs.statSync(file).mtimeMs;

  const result = await runPoster(workspace, { env: FILE_STORE });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const claudeValue = JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value;
  assert.match(claudeValue, /\*\*claude\*\* \(Pro\)/);
  assert.match(claudeValue, /5-Hour:.*37%/);
  assert.deepEqual(readState(workspace.stateDir).fixtures.security.invocations, []);
  assert.deepEqual(fs.readFileSync(file), before, ".credentials.json must not change");
  assert.equal(fs.statSync(file).mtimeMs, mtimeBefore);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /fixture-(oauth-token|refresh)/);
});

test("poster has Claude Code refresh an expired .credentials.json once, then re-reads it", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  writeCredentialsFile(workspace, { accessToken: "fixture-stale", refreshToken: "fixture-refresh", expiresAt: Date.now() - 3_600_000 });
  const configDir = path.join(workspace.homeDir, ".claude");
  installNativeClaude(workspace, "2.1.293", {
    credentialsFile: { dir: configDir, oauth: { accessToken: "fixture-oauth-token", refreshToken: "fixture-rotated", expiresAt: Date.now() + 3_600_000 } },
  });

  const result = await runPoster(workspace, { env: FILE_STORE });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const runs = nativeClaudeRuns(workspace);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].args.slice(0, 2), ["-p", "/usage"]);
  assert.equal(runs[0].configDir, configDir);
  assert.match(JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0].fields[0].value, /5-Hour:.*37%/);
  assert.ok(api.requests.every((request) => request.authorization !== "Bearer fixture-stale"));
});

test("a stale .credentials.json is skipped with a reason and never refreshed directly", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  writeCredentialsFile(workspace, { accessToken: "fixture-stale", refreshToken: "fixture-refresh", expiresAt: Date.now() - 3_600_000 });

  const result = await runPoster(workspace, { args: ["--collect-only"], env: FILE_STORE });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /Claude limits skipped for claude: OAuth token expired/);
  const snapshot = readSnapshot(historyPath);
  assert.match(snapshot, /OAuth token expired/);
  assert.equal(api.requests.length, 0, "a stale token must not reach Anthropic");
});

test("an unparsable .credentials.json is retried and then skipped with a reason", async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  writeCredentialsFile(workspace, null, { raw: '{"claudeAiOauth": {"accessTo' });

  const result = await runPoster(workspace, { args: ["--collect-only"], env: FILE_STORE });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /Claude limits skipped for claude: Claude credentials file could not be read/);
  assert.match(readSnapshot(historyPath), /Claude credentials file could not be read/);
  assert.equal(api.requests.length, 0);
});

test("a read that catches a half-written credentials file succeeds on the retry, with the handle closed in between", () => {
  const workspace = createWorkspace();
  const home = path.join(workspace.homeDir, ".claude-retry");
  protectCredentialsDir(workspace, home);
  const file = path.join(home, ".credentials.json");
  fs.writeFileSync(file, '{"claudeAiOauth"');
  const probe = probePoster([
    "import json, os",
    "from pathlib import Path",
    "credentials = poster.claude_credentials",
    "path = sys.argv[2]",
    "sleeps = []",
    "def sleep(seconds):",
    "    sleeps.append(seconds)",
    "    os.replace(path + '.new', path)",  // a rename over the file, as Claude Code saves it
    "open(path + '.new', 'w').write(json.dumps({'claudeAiOauth': {'accessToken': 'fixture-token'}}))",
    "credentials.time.sleep = sleep",
    "result = credentials.read_credentials_file(Path(path).parent)",
    "print('token', result.oauth['accessToken'], result.reason)",
    "print('retries', len(sleeps))",
  ].join("\n"), file);
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^token fixture-token None$/m);
  assert.match(probe.stdout, /^retries 1$/m);
});

test("the credentials reader honours CLAUDE_SECURESTORAGE_CONFIG_DIR and treats a missing file as no login", () => {
  const workspace = createWorkspace();
  const secure = path.join(workspace.homeDir, "secure-store");
  protectCredentialsDir(workspace, secure);
  fs.writeFileSync(path.join(secure, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture-secure-token" } }));
  const probe = spawnSync(PYTHON, ["-c", [
    "import importlib.util, sys",
    "from pathlib import Path",
    "sys.path.insert(0, 'scripts')",
    "from ccdmlib.platform import credentials",
    "print('found', credentials.read_credentials_file(Path(sys.argv[1])).oauth['accessToken'])",
    "import os",
    "del os.environ['CLAUDE_SECURESTORAGE_CONFIG_DIR']",
    "missing = credentials.read_credentials_file(Path(sys.argv[1]))",
    "print('missing', missing.oauth, missing.reason)",
  ].join("\n"), path.join(workspace.homeDir, ".claude-no-file")], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_SECURESTORAGE_CONFIG_DIR: secure, CCDM_CLAUDE_CREDENTIALS_STORE: "file" },
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /^found fixture-secure-token$/m);
  assert.match(probe.stdout, /^missing None None$/m);
});

test("a config without discord_channel_id is refused where the poster posts", () => {
  const probe = probePoster([
    "poster.COLLECT_ONLY_PLATFORM = False",
    "try:",
    "    poster.parse_config({})",
    "except poster.PosterError as error:",
    "    print(error)",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), "poster config requires discord_channel_id");
});

test("Windows refuses every posting invocation before reading the bot token", WINDOWS_ONLY, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  fs.rmSync(path.join(workspace.homeDir, ".claude", "channels", "discord", ".env"));

  for (const options of [
    { args: [] },
    { args: ["--scheduled"] },
    { args: ["--post-now"] },
    { args: [], env: { CCDM_USAGE_STATS_AUTOMATED: "1" } },
  ]) {
    const result = await runScript(workspace, POSTER, options);
    assert.equal(result.exitCode, 2, JSON.stringify(options));
    assert.match(result.stderr, /Windows collects usage only; run with --collect-only/);
  }
  assert.deepEqual(api.requests, []);
});

function icaclsGrant(target, entry) {
  const result = spawnSync("icacls", [target, "/grant", entry], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout);
}

test("the credential gate accepts the expected entries, refuses other writers and warns about other readers", WINDOWS_ONLY, async () => {
  const oauth = { accessToken: "fixture-oauth-token", expiresAt: Date.now() + 3_600_000 };

  const clean = createWorkspace();
  const cleanApi = await startPosterApi();
  seedPosterWorkspace(clean, cleanApi.baseUrl, { history_db_path: path.join(clean.homeDir, "history", "h.sqlite3") });
  writeCredentialsFile(clean, oauth);
  const accepted = await runScript(clean, POSTER, { args: ["--collect-only"], env: { CCDM_CODEX_PATH: path.join(clean.fixtureDir, "codex.exe") } });
  assert.equal(accepted.exitCode, 0, accepted.stderr || accepted.stdout);
  assert.doesNotMatch(accepted.stderr, /Warning/);
  assert.ok(cleanApi.requests.some((request) => request.authorization === "Bearer fixture-oauth-token"));

  const writable = createWorkspace();
  const writableApi = await startPosterApi();
  seedPosterWorkspace(writable, writableApi.baseUrl, { history_db_path: path.join(writable.homeDir, "history", "h.sqlite3") });
  const writableFile = writeCredentialsFile(writable, oauth);
  icaclsGrant(writableFile, "*S-1-5-11:(M)");
  const refused = await runScript(writable, POSTER, { args: ["--collect-only"], env: { CCDM_CODEX_PATH: path.join(writable.fixtureDir, "codex.exe") } });
  assert.equal(refused.exitCode, 0, refused.stderr || refused.stdout);
  assert.match(refused.stderr, /can be changed by S-1-5-11/);
  assert.match(refused.stderr, /icacls ".*\.credentials\.json" \/remove:g \*S-1-5-11/);
  assert.equal(writableApi.requests.length, 0, "a refused credentials file must not be used");
  assert.match(readSnapshot(path.join(writable.homeDir, "history", "h.sqlite3")), /can be changed by another account/);

  const readable = createWorkspace();
  const readableApi = await startPosterApi();
  seedPosterWorkspace(readable, readableApi.baseUrl, { history_db_path: path.join(readable.homeDir, "history", "h.sqlite3") });
  const readableFile = writeCredentialsFile(readable, oauth);
  icaclsGrant(readableFile, "*S-1-5-11:(R)");
  const warned = await runScript(readable, POSTER, { args: ["--collect-only"], env: { CCDM_CODEX_PATH: path.join(readable.fixtureDir, "codex.exe") } });
  assert.equal(warned.exitCode, 0, warned.stderr || warned.stdout);
  assert.match(warned.stderr, /Warning: .*can be read by S-1-5-11/);
  assert.ok(readableApi.requests.some((request) => request.authorization === "Bearer fixture-oauth-token"));
});

test("the credential gate tells an inherited entry to be removed at the folder", WINDOWS_ONLY, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: path.join(workspace.homeDir, "history", "h.sqlite3") });
  const claudeDir = path.join(workspace.homeDir, ".claude");
  protectCredentialsDir(workspace, claudeDir);
  icaclsGrant(claudeDir, "*S-1-5-11:(OI)(R)");
  fs.writeFileSync(path.join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture-oauth-token", expiresAt: Date.now() + 3_600_000 } }));

  const result = await runScript(workspace, POSTER, { args: ["--collect-only"], env: { CCDM_CODEX_PATH: path.join(workspace.fixtureDir, "codex.exe") } });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /can be read by S-1-5-11; to stop that, run icacls ".*\.claude" \/inheritance:d && icacls ".*\.claude" \/remove:g \*S-1-5-11/);
  assert.ok(api.requests.some((request) => request.authorization === "Bearer fixture-oauth-token"));
});

test("the credentials reader opens with share-delete and holds no handle afterwards", WINDOWS_ONLY, () => {
  const workspace = createWorkspace();
  const file = path.join(workspace.homeDir, "held.json");
  const replacement = `${file}.new`;
  fs.writeFileSync(file, "old");
  fs.writeFileSync(replacement, "new");
  const probe = spawnSync(PYTHON, ["-c", [
    "import os, sys",
    "sys.path.insert(0, 'scripts')",
    "from ccdmlib.platform import credentials",
    "descriptor = credentials._open_shared(sys.argv[1])",
    "os.unlink(sys.argv[1])",  // only a share-delete handle allows this while open
    "os.close(descriptor)",
    "os.replace(sys.argv[2], sys.argv[1])",
    "data = credentials._read_bytes(sys.argv[1])",
    "os.replace(sys.argv[1], sys.argv[2])",  // no handle is left open by the read
    "print('replaced', data.decode())",
  ].join("\n"), file, replacement], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /^replaced new$/m);
});

test("Windows --collect-only records Claude, Codex and DeepSeek under the state root and sends nothing to Discord", WINDOWS_ONLY, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const balance = await startDeepseekBalanceApi();
  const stateRoot = path.join(workspace.homeDir, "state-root");
  const codexHome = path.join(workspace.homeDir, ".codex-collect");
  fs.mkdirSync(codexHome);
  const deepseekHome = path.join(workspace.homeDir, ".codex-deepseek");
  const catalog = path.join(workspace.tmpDir, "catalog.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: [{
    slug: "deepseek-flash", use_responses_lite: false, supports_reasoning_summaries: true,
    tool_mode: null, shell_type: "shell_command", apply_patch_tool_type: "freeform",
    input_modalities: ["text", "image"], supported_reasoning_levels: [{ effort: "high" }],
  }] }));
  const setup = await runScript(workspace, "scripts/setup-codex-deepseek.py", {
    args: ["--home", deepseekHome, "--catalog-file", catalog],
    env: { DEEPSEEK_API_KEY: "sk-fixture-deepseek-key" },
  });
  assert.equal(setup.exitCode, 0, setup.stderr || setup.stdout);
  writeCredentialsFile(workspace, { accessToken: "fixture-oauth-token", expiresAt: Date.now() + 3_600_000 });
  fs.writeFileSync(path.join(workspace.repoDir, ".usage-stats-poster.json"), `${JSON.stringify({
    anthropic_base_url: api.baseUrl,
    discord_base_url: api.baseUrl,
    deepseek_base_url: balance.baseUrl,
  })}\n`);
  fs.writeFileSync(path.join(workspace.repoDir, "registry.json"), `${JSON.stringify({
    projects: {},
    codex_accounts: { "codex-collect": codexHome, "deepseek-flash": deepseekHome },
    default_codex_account: "codex-collect",
  })}\n`);
  const responsesPath = path.join(workspace.tmpDir, "codex-stdio-responses.json");
  fs.writeFileSync(responsesPath, `${JSON.stringify({
    [codexHomeKey(codexHome)]: { rateLimits: { planType: "chatgpt", primary: { usedPercent: 12 }, secondary: { usedPercent: 34 } } },
  })}\n`);

  const result = await runScript(workspace, POSTER, {
    args: ["--collect-only"],
    env: {
      CCDM_CODEX_PATH: path.join(workspace.fixtureDir, "codex.exe"),
      CCDM_STATE_ROOT: stateRoot,
      CCDM_TEST_CODEX_STDIO_RESPONSES: responsesPath,
    },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Collected usage snapshot/);
  const historyPath = path.join(stateRoot, "usage-stats", "history.sqlite3");
  assert.equal(fs.existsSync(historyPath), true);
  assertPrivate(path.dirname(historyPath));
  const cards = JSON.parse(readSnapshot(historyPath)).cards;
  assert.ok(cards.some((card) => card.provider === "claude" && card.window === "5-hour" && card.used_percent === 37));
  assert.ok(cards.some((card) => card.provider === "codex" && card.account === "codex-collect" && card.used_percent === 34));
  const deepseek = cards.find((card) => card.provider === "deepseek");
  assert.equal(deepseek?.account, "deepseek-flash");
  assert.equal(deepseek?.available, true, JSON.stringify(deepseek));
  assert.equal(deepseek.balances[0].total, "12.34");
  assert.equal(balance.requests[0].authorization, "Bearer sk-fixture-deepseek-key");
  assert.ok(!api.requests.some((request) => request.method === "POST" || request.path.includes("/channels/")));
  assert.doesNotMatch(readSnapshot(historyPath), /sk-fixture-deepseek-key|fixture-oauth-token/);
});

test("the Claude client version comes from claude --version on Windows", WINDOWS_ONLY, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi({ resetGrants: { eligible: true, grants: [{ id: "launch", resets_left: 1, paused: false }] } });
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: path.join(workspace.homeDir, "history", "h.sqlite3") });
  writeCredentialsFile(workspace, { accessToken: "fixture-oauth-token", expiresAt: Date.now() + 3_600_000 });
  installNativeClaude(workspace, "2.1.293");

  const result = await runScript(workspace, POSTER, { args: ["--collect-only"], env: { CCDM_CODEX_PATH: path.join(workspace.fixtureDir, "codex.exe") } });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const usage = api.requests.find((request) => request.path === "/api/oauth/usage?cedar_ember=1");
  assert.equal(usage?.userAgent, "claude-cli/2.1.293 (external, cli)");
});

test("a hung Codex app-server is stopped at the deadline with its whole tree", WINDOWS_ONLY, async () => {
  const workspace = createWorkspace();
  const pidFile = path.join(workspace.tmpDir, "hung-pids.json");
  const hung = path.join(workspace.tmpDir, "hung-codex.cjs");
  fs.writeFileSync(hung, `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));
setInterval(() => {}, 1000);
`);
  const launcher = path.join(workspace.tmpDir, "hung-codex.exe");
  fs.copyFileSync(fixtureLauncher(), launcher);
  fs.writeFileSync(path.join(workspace.tmpDir, "hung-codex.shim"), `${process.execPath}\n${hung}\n`);
  const codexHome = path.join(workspace.homeDir, ".codex-hung");
  fs.mkdirSync(codexHome);
  const probeFile = "hung-codex-probe.py";
  fs.writeFileSync(path.join(workspace.repoDir, probeFile), [
    "import importlib.util, sys, time",
    "from pathlib import Path",
    "spec = importlib.util.spec_from_file_location('poster', Path(__file__).parent / 'scripts' / 'usage-stats-poster.py')",
    "poster = importlib.util.module_from_spec(spec); spec.loader.exec_module(poster)",
    "poster.CODEX_REQUEST_TIMEOUT_SECONDS = 2",
    "started = time.monotonic()",
    "result = poster.read_codex_rate_limits(Path(sys.argv[1]))",
    "print('result', result, round(time.monotonic() - started) <= 12)",
  ].join("\n"));

  const result = await runScript(workspace, probeFile, { args: [codexHome], env: { CCDM_CODEX_PATH: launcher } });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^result None True$/m);
  const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  assert.equal(pids.length, 2);
  const stillRunning = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deadline = Date.now() + 5000;
  while (pids.some(stillRunning) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(pids.filter(stillRunning), [], "the hung app-server and its child must be gone");
});

test("osascript is never called on Windows", WINDOWS_ONLY, () => {
  const probe = probePoster([
    "from datetime import datetime, timezone",
    "import sqlite3, tempfile",
    "from pathlib import Path",
    "root = Path(tempfile.mkdtemp())",
    "poster.ensure_private_dir(root)",
    "store = poster.HistoryStore(root / 'history.sqlite3')",
    "poster.HISTORY_WARNING_BYTES = 0",
    "calls = []",
    "poster.subprocess.run = lambda *args, **kwargs: calls.append(args)",
    "with store.locked() as connection:",
    "    store.maybe_warn_size(connection, datetime.now(timezone.utc))",
    "print('calls', len(calls))",
  ].join("\n"));
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.match(probe.stdout, /^calls 0$/m);
});

// Antigravity CLI (agy) quota: `agy -p /usage --output-format json` answered by a fake agy.
const AGY_POSIX = platformGate("posix", "the Antigravity quota tests drive a POSIX shell fake agy and its process group; a Windows fake agy is not written yet");
const AGY_NOW = "2026-11-21T07:52:00Z";
const AGY_FIXTURE = path.join("tests", "fixtures", "agy-usage.json");
const AGY_EXPECTED_VALUE = [
  "**Gemini Models**",
  "5-Hour: `[############...]` **82%**  resets in 4h 40m",
  "Weekly: `[######.........]` **38%**  resets in 6d 23h",
  "",
  "**Claude and GPT models**",
  "5-Hour: `[...............]` **0%**",
  "Weekly: `[##.............]` **10%**  resets in 6d 23h",
  "",
  "**Gemini 4 Argon**",
  "Weekly: `[####...........]` **25%**  resets in 6d 23h",
].join("\n");

function writeFakeAgy(dir, body) {
  const file = path.join(dir, "agy");
  fs.writeFileSync(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > "${path.join(dir, "agy-invocation.txt")}"\n${body}\n`,
    { mode: 0o755 },
  );
  return file;
}

function tempAgyDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdm-agy-"));
  registerTeardownCallback(async () => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function postedEmbed(api) {
  return JSON.parse(api.requests.find((request) => request.method === "POST").body).embeds[0];
}

test("scheduled poster renders an Antigravity field beside Claude and records agy quota in history", AGY_POSIX, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  const agy = writeFakeAgy(workspace.homeDir, `exec /bin/cat "${path.join(workspace.repoDir, AGY_FIXTURE)}"`);

  const result = await runScript(workspace, "scripts/usage-stats-poster.py", {
    args: ["--scheduled"],
    cwd: workspace.tmpDir,
    env: { CCDM_USAGE_STATS_NOTIFY: "0", CCDM_AGY_BIN: agy, CCDM_USAGE_STATS_NOW: AGY_NOW },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  const embed = postedEmbed(api);
  assert.deepEqual(embed.fields.map(({ name }) => name), ["Claude Code", "Antigravity"]);
  assert.match(embed.fields[0].value, /^\*\*claude\*\* \(Pro\)\n5-Hour: /);
  assert.equal(embed.fields[1].value, AGY_EXPECTED_VALUE);
  assert.equal(embed.fields[1].inline, true);
  assertEmbedWithinDiscordLimits(embed);

  // agy runs once, read-only, from the poster's repository (never home or the caller's cwd).
  const [cwd, ...args] = fs.readFileSync(path.join(workspace.homeDir, "agy-invocation.txt"), "utf8").trimEnd().split("\n");
  assert.equal(fs.realpathSync(cwd), fs.realpathSync(workspace.repoDir));
  assert.deepEqual(args, ["-p", "/usage", "--output-format", "json", "--print-timeout", "25s", "--log-file", "/dev/null"]);

  const probe = spawnSync(PYTHON, ["-c", [
    "import sqlite3, sys",
    "connection = sqlite3.connect(sys.argv[1])",
    "print(connection.execute('select payload_json from snapshots').fetchone()[0])",
  ].join("\n"), historyPath], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  assert.doesNotMatch(probe.stdout, /Models within this group|remaining_fraction|description/);
  const cards = JSON.parse(probe.stdout).cards.filter((card) => card.provider === "antigravity");
  assert.deepEqual(cards.map(({ account, window, scope, used_percent: used, resets_at: reset }) => ({ account, window, scope, used, reset })), [
    { account: "agy", window: "5-hour (Gemini Models)", scope: "Gemini Models", used: 81.96, reset: "2026-11-21T12:32:37Z" },
    { account: "agy", window: "weekly (Gemini Models)", scope: "Gemini Models", used: 37.87, reset: "2026-11-28T07:32:37Z" },
    { account: "agy", window: "5-hour (Claude and GPT models)", scope: "Claude and GPT models", used: 0, reset: "2026-11-21T12:50:53Z" },
    { account: "agy", window: "weekly (Claude and GPT models)", scope: "Claude and GPT models", used: 10, reset: "2026-11-28T07:50:53Z" },
    { account: "agy", window: "weekly (Gemini 4 Argon)", scope: "Gemini 4 Argon", used: 25, reset: "2026-11-28T07:50:53Z" },
  ]);
});

test("dry run prints the report, including Antigravity, without a token, a post, or history", AGY_POSIX, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  const historyPath = path.join(workspace.homeDir, "history", "history.sqlite3");
  seedPosterWorkspace(workspace, api.baseUrl, { history_db_path: historyPath });
  fs.rmSync(path.join(workspace.homeDir, ".claude", "channels", "discord", ".env"));
  const agy = writeFakeAgy(workspace.homeDir, `exec /bin/cat "${path.join(workspace.repoDir, AGY_FIXTURE)}"`);

  const result = await runScript(workspace, "scripts/usage-stats-poster.py", {
    args: ["--dry-run"],
    env: { CCDM_AGY_BIN: agy, CCDM_USAGE_STATS_NOW: AGY_NOW, CCDM_USAGE_STATS_AUTOMATED: "1" },
  });

  assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^## Claude Code\n\*\*claude\*\* \(Pro\)\n/);
  assert.ok(result.stdout.includes(`\n\n## Antigravity\n${AGY_EXPECTED_VALUE}\n`), result.stdout);
  assert.match(result.stdout, /\(dry run: nothing was posted or recorded\)\n$/);
  assert.equal(api.requests.filter((request) => request.method === "POST").length, 0);
  assert.equal(fs.existsSync(path.dirname(historyPath)), false);
});

test("a missing agy degrades to one unavailable line, and a machine without agy has no Antigravity field", AGY_POSIX, async () => {
  const workspace = createWorkspace();
  const api = await startPosterApi();
  seedPosterWorkspace(workspace, api.baseUrl);
  const run = (env) => runScript(workspace, "scripts/usage-stats-poster.py", { env });

  // No binary anywhere and no agy data directory: the report is unchanged.
  const absent = await run({});
  assert.equal(absent.exitCode, 0, absent.stderr || absent.stdout);
  // A configured binary that is missing, or agy's data directory without a binary.
  const configured = await run({ CCDM_AGY_BIN: path.join(workspace.homeDir, "missing", "agy") });
  assert.equal(configured.exitCode, 0, configured.stderr || configured.stdout);
  fs.mkdirSync(path.join(workspace.homeDir, ".gemini", "antigravity-cli"), { recursive: true });
  const dataOnly = await run({});
  assert.equal(dataOnly.exitCode, 0, dataOnly.stderr || dataOnly.stdout);

  const posts = api.requests.filter((request) => request.method === "POST").map((request) => JSON.parse(request.body).embeds[0]);
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[0].fields.map(({ name }) => name), ["Claude Code"]);
  for (const embed of posts.slice(1)) {
    assert.deepEqual(embed.fields.map(({ name }) => name), ["Claude Code", "Antigravity"]);
    assert.match(embed.fields[0].value, /^\*\*claude\*\* \(Pro\)\n5-Hour: /);
    assert.equal(embed.fields[1].value, "**agy**\n*Usage unavailable: agy not found*");
  }
});

test("agy sign-in, timeout, crash, and unreadable output each become one short unavailable block", AGY_POSIX, () => {
  const dir = tempAgyDir();
  const pidFile = path.join(dir, "grandchild.pid");
  const agy = writeFakeAgy(dir, [
    "case \"$AGY_FAKE_MODE\" in",
    "  signin) echo 'Error: You are not logged into Antigravity. Run agy to sign in.' >&2; exit 1 ;;",
    "  signin_json) echo '{\"conversation_id\":\"\",\"status\":\"ERROR\",\"error\":\"authentication required: please log in\"}'; exit 1 ;;",
    "  garbage) echo 'definitely not json'; exit 0 ;;",
    "  print_timeout) exit 3 ;;",
    "  crash) echo 'panic: boom' >&2; exit 7 ;;",
    "  empty) echo '{\"status\":\"SUCCESS\",\"command\":{\"name\":\"usage\",\"data\":{\"groups\":[]}}}' ;;",
    "  other_command) echo '{\"status\":\"SUCCESS\",\"command\":{\"name\":\"credits\",\"data\":{\"remaining_credits\":0}}}' ;;",
    "  bad_fraction) echo '{\"status\":\"SUCCESS\",\"command\":{\"name\":\"usage\",\"data\":{\"groups\":[{\"name\":\"**Gem`ini** <Models>\",\"buckets\":[{\"window\":\"5h\",\"remaining_fraction\":\"lots\",\"reset_time\":\"2026-11-21T12:32:37Z\"},{\"window\":\"weekly\",\"remaining_fraction\":true},{\"window\":\"weekly\",\"remaining_fraction\":1.7,\"reset_time\":\"2026-11-28T07:32:37Z\"}]}]}}}' ;;",
    `  hang) /bin/sleep 30 & echo $! > "${pidFile}"; /bin/sleep 30 ;;`,
    "esac",
  ].join("\n"));
  const probe = probePosterTimed(60000, [
    "import json, os, time",
    "from datetime import datetime, timezone",
    "from pathlib import Path",
    "now = datetime(2026, 11, 21, 7, 52, tzinfo=timezone.utc)",
    "out = {}",
    "for mode in ['signin', 'signin_json', 'garbage', 'print_timeout', 'crash', 'empty', 'other_command', 'bad_fraction', 'hang']:",
    "    os.environ['AGY_FAKE_MODE'] = mode",
    "    os.environ['CCDM_AGY_TIMEOUT_SECONDS'] = '1' if mode == 'hang' else '20'",
    "    started = time.monotonic()",
    "    metrics = poster.collect_agy_metrics(now=now, binary=Path(sys.argv[2]))",
    "    out[mode] = {'texts': [m['text'] for m in metrics], 'seconds': time.monotonic() - started,",
    "                 'cards': poster._safe_history_cards(metrics)}",
    "pid = int(Path(sys.argv[3]).read_text())",
    "try:",
    "    os.kill(pid, 0)",
    "    out['grandchild_alive'] = True",
    "except ProcessLookupError:",
    "    out['grandchild_alive'] = False",
    "print(json.dumps(out))",
  ].join("\n"), agy, pidFile);
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  const out = JSON.parse(probe.stdout);
  const unavailable = (reason) => [`**agy**\n*Usage unavailable: ${reason}*`];
  assert.deepEqual(out.signin.texts, unavailable("sign-in required (run agy to sign in)"));
  assert.deepEqual(out.signin_json.texts, unavailable("sign-in required (run agy to sign in)"));
  assert.deepEqual(out.garbage.texts, unavailable("unreadable agy output"));
  assert.deepEqual(out.print_timeout.texts, unavailable("timed out"));
  assert.deepEqual(out.crash.texts, unavailable("agy exited with code 7"));
  assert.deepEqual(out.empty.texts, unavailable("no quota data in agy output"));
  assert.deepEqual(out.other_command.texts, unavailable("no quota data in agy output"));
  assert.deepEqual(out.hang.texts, unavailable("timed out"));
  assert.ok(out.hang.seconds < 10, `hang took ${out.hang.seconds}s`);
  // The timeout kills agy's whole process group, including background children.
  assert.equal(out.grandchild_alive, false);
  // A bad fraction is unavailable, never 0%; an over-range one is clamped; markup is stripped.
  assert.deepEqual(out.bad_fraction.texts, [[
    "**Gemini Models**",
    "5-Hour: *unavailable*",
    "Weekly: *unavailable*",
    "Weekly: `[...............]` **0%**",
  ].join("\n")]);
  assert.deepEqual(out.bad_fraction.cards.map(({ available, used_percent: used }) => ({ available, used })), [
    { available: false, used: undefined },
    { available: false, used: undefined },
    { available: true, used: 0 },
  ]);
  // Failures are recorded as one unavailable history card with the short reason.
  assert.deepEqual(out.signin.cards, [{
    provider: "antigravity", account: "agy", window: "rate limits", available: false,
    status: "unavailable", reason: "sign-in required (run agy to sign in)",
  }]);
});

test("a long Antigravity section continues in extra fields and keeps the embed within Discord limits", AGY_POSIX, () => {
  const dir = tempAgyDir();
  const name = "Very Long Model Family Name ".repeat(5);
  const groups = Array.from({ length: 10 }, (_, group) => ({
    name: `${group} ${name}`,
    buckets: Array.from({ length: 10 }, (_, bucket) => ({
      window: `custom-${bucket}`,
      name: `Bucket ${bucket} ${"x".repeat(40)}`,
      remaining_fraction: 0.5,
      reset_time: "2026-11-21T12:32:37Z",
    })),
  }));
  const fixture = path.join(dir, "agy-long.json");
  fs.writeFileSync(fixture, JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }));
  const agy = writeFakeAgy(dir, `exec /bin/cat "${fixture}"`);
  const probe = probePosterTimed(60000, [
    "import json",
    "from datetime import datetime, timezone",
    "from pathlib import Path",
    "now = datetime(2026, 11, 21, 7, 52, tzinfo=timezone.utc)",
    "metrics = poster.collect_agy_metrics(now=now, binary=Path(sys.argv[2]))",
    "values = poster._agy_report_values(metrics)",
    "line = 'x' * 60",
    "many = [{'text': '**acct-%02d** (Pro)\\n' % i + '\\n'.join([line] * 12)} for i in range(20)]",
    "claude, codex = poster._usage_report_values(many, [{'text': '**codex** (ChatGPT)\\nWeekly: 1%'}])",
    "print(json.dumps({'groups': len(metrics), 'rows': [len(m['limits']) for m in metrics], 'values': values,",
    "  'alone': poster._usage_report_embed('claude', None, values), 'crowded': poster._usage_report_embed(claude, codex, values),",
    "  'none': poster._agy_report_values([])}))",
  ].join("\n"), agy);
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  const result = JSON.parse(probe.stdout);
  // At most 8 groups of 8 buckets are read; names are capped.
  assert.equal(result.groups, 8);
  assert.deepEqual(result.rows, Array(8).fill(8));
  assert.ok(result.values.length > 1);
  for (const value of result.values) assert.ok(value.length <= 1024, `${value.length}`);
  for (const value of result.values) assert.doesNotMatch(value, /truncated/);
  assert.equal(result.none, null);
  const names = result.alone.fields.map(({ name: fieldName }) => fieldName);
  assert.deepEqual(names, ["Claude Code", "Antigravity", ...Array(result.values.length - 1).fill("Antigravity (cont.)")]);
  assertEmbedWithinDiscordLimits(result.alone);
  // Crowded with Claude and Codex, every provider keeps at least its first field.
  assertEmbedWithinDiscordLimits(result.crowded);
  const crowdedNames = result.crowded.fields.map(({ name: fieldName }) => fieldName);
  for (const provider of ["Claude Code", "Codex", "Antigravity"]) assert.ok(crowdedNames.includes(provider), provider);
});

test("each Gemini account gets its own Antigravity blocks, asked with its home as HOME", AGY_POSIX, () => {
  const dir = tempAgyDir();
  const home = path.join(dir, "home");
  const workHome = path.join(dir, "agy-work");
  fs.mkdirSync(home);
  fs.mkdirSync(workHome);
  const fixture = path.resolve(AGY_FIXTURE);
  // The user's own agy answers with the fixture; the work account is signed out.
  const agy = writeFakeAgy(dir, [
    `echo "$HOME" >> "${path.join(dir, "homes.txt")}"`,
    `if [ "$HOME" = "${workHome}" ]; then echo 'Error: not signed in' >&2; exit 1; fi`,
    `exec /bin/cat "${fixture}"`,
  ].join("\n"));
  const probe = probePosterTimed(60000, [
    "import json, os",
    "from datetime import datetime, timezone",
    "from pathlib import Path",
    "os.environ['HOME'] = sys.argv[3]",
    "now = datetime(2026, 11, 21, 7, 52, tzinfo=timezone.utc)",
    "def texts(registry):",
    "    return [m['text'] for m in poster.collect_agy_metrics(now=now, binary=Path(sys.argv[2]), registry=registry)]",
    "print(json.dumps({",
    "    'two': texts({'gemini_accounts': {'agy-main': '~', 'agy-work': sys.argv[4], 'agy-gone': sys.argv[4] + '-gone',",
    "                                      'agy-same': sys.argv[4] + '/'}}),",
    "    'unnamed_main': [t.split('\\n')[0] for t in texts({'gemini_accounts': {'agy-work': sys.argv[4]}})],",
    "    'none': [t.split('\\n')[0] for t in texts({})],",
    "    'collide': [n for n, _ in poster.discover_agy_accounts({'gemini_accounts': {'agy_work': sys.argv[4], 'agywork': sys.argv[4] + '-b', 'agy': sys.argv[4] + '-c'}})],",
    "}))",
  ].join("\n"), agy, home, workHome);
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  const out = JSON.parse(probe.stdout);
  assert.deepEqual(out.two, [
    "**agy-main · Gemini Models**\n5-Hour: `[############...]` **82%**  resets in 4h 40m\nWeekly: `[######.........]` **38%**  resets in 6d 23h",
    "**agy-main · Claude and GPT models**\n5-Hour: `[...............]` **0%**\nWeekly: `[##.............]` **10%**  resets in 6d 23h",
    "**agy-main · Gemini 4 Argon**\nWeekly: `[####...........]` **25%**  resets in 6d 23h",
    "**agy-work**\n*Usage unavailable: sign-in required (run agy to sign in)*",
    "**agy-gone**\n*Usage unavailable: account home missing*",
  ]);
  // Without an alias for the user's own home it stays `agy`; with one account the groups are not prefixed.
  assert.deepEqual(out.unnamed_main, ["**agy · Gemini Models**", "**agy · Claude and GPT models**", "**agy · Gemini 4 Argon**", "**agy-work**"]);
  assert.deepEqual(out.none, ["**Gemini Models**", "**Claude and GPT models**", "**Gemini 4 Argon**"]);
  // Aliases that clean to one name stay apart.
  assert.deepEqual(out.collide, ["agy", "agywork", "agywork 2", "agy 2"]);
  // The same home under two aliases is asked once.
  assert.deepEqual(fs.readFileSync(path.join(dir, "homes.txt"), "utf8").trim().split("\n"), [home, workHome, home, workHome, home]);
});
