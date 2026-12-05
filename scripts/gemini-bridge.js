#!/usr/bin/env node
"use strict";

// Connects one Discord project channel, or one Thread Conversation, to a
// Gemini session run by the Google Antigravity CLI (agy) through its Agent
// Client Protocol (ACP) server: `agy acp`, JSON-RPC over stdio.
//
// Discord comes and goes through the Router, like the Codex bridge (the
// shared transport in codex-bridge-transport.js): the bridge holds the launch
// key file path and no Discord token. The agent reaches Discord through the
// scoped Discord MCP server (discord-mcp-server.js), which ACP starts for this
// session alone (`mcpServers` in `session/new`), so no agy config file is
// written and sibling sessions never see each other's server. The transport
// instruction is appended to the session's system prompt (agy's
// `_meta.antigravity.systemPrompt.append`), so no bootstrap turn is needed.
//
// Mid-turn owner/guest messages steer the running turn by sending another
// `session/prompt` (agy hands the running turn's baton to the new prompt and
// reads it after the current model/tool step; GEMINI_STEER=0 restores
// queueing). Messages that arrive while paused, compacting, when a steer is
// rejected, or behind queued user messages are queued (⏳) and go into the
// next turn together; Agent Messages never steer and always run in a prompt of
// their own. Tool permission requests are approved, as Codex sessions run with
// approvals off. A turn that ends without a `reply` call but with text posts
// that text (GEMINI_TEXT_REPLY_FALLBACK=0 turns this off). The context
// percentage comes from ACP `usage_update`.
//
// Environment: CCDM_ROUTER_KEY_FILE, CCDM_GEMINI_PROJECT, CHANNEL_ID (the
// thread id in thread mode), PROJECT_DIR; optional GEMINI_MODEL and
// GEMINI_EFFORT (agy's model and thinking level; a model id with a level
// suffix such as gemini-4-neon-high also works), GEMINI_STEER (default 1;
// 0/false/no/off disables mid-turn steering and restores queueing),
// GEMINI_STEER_CONFIRM_TIMEOUT_MS (handoff wait bound in ms, default 5000),
// GEMINI_AUTO_COMPACT_PCT (1-99% of reported context window, default 50; 0
// disables) and GEMINI_AUTO_COMPACT_TOKENS (positive integer token count; 0
// disables; when a completed turn reaches either threshold, the bridge runs
// `/compact` before the next turn), GEMINI_RESUME_SESSION_ID,
// CCDM_AGY_HOME, CCDM_AGY_BIN, CCDM_CHANNEL_READY_FILE, and the thread variables
// CCDM_THREAD_ID, CCDM_THREAD_BOOTSTRAP_FILE, CCDM_THREAD_ACTIVITY_FILE and
// CCDM_THREAD_BOOT_TIMEOUT_S, which work as in the Codex bridge.
//
// CCDM_AGY_HOME is a Gemini account's home (scripts/resolve-gemini-home.py):
// agy runs with it as HOME, so it uses that home's sign-in and data. The
// agent's shell commands get the real home back through scripts/agy-shell
// (ZDOTDIR and BASH_ENV), and the Discord MCP server is given it directly.

const { spawn } = require("child_process");
const { createHmac, randomBytes, randomUUID } = require("crypto");
const { accessSync, closeSync, constants: fsConstants, openSync, readSync, renameSync, rmSync, writeFileSync } = require("fs");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("fs/promises");
const net = require("net");
const os = require("os");
const path = require("path");
const { writeFileAtomic } = require("./platform/atomic.js");
const { samePath } = require("./platform/paths.js");
const { privateTmpDir } = require("./platform/privacy.js");
const { killTree, killTreeSync, onShutdown, processIdentity, rememberSpawn } = require("./platform/process.js");
const { resolveCommand } = require("./platform/tools.js");
const { scheduleProjectRestart, scheduleRootRestart } = require("./lib/restart-helper.js");
const modelInfo = require("./model-info.js");

const WIN32 = process.platform === "win32";

const ROOT_DIR = path.resolve(__dirname, "..");
const REGISTRY_PATH = path.join(ROOT_DIR, "registry.json");
const MCP_SERVER_SCRIPT = path.resolve(__dirname, "discord-mcp-server.js");
const REMINDER_STATE_DIR = process.env.CCDM_REMINDER_STATE_DIR || path.join(os.homedir(), ".local", "state", "ccdm", "conversation-reminders");
const REMINDER_CONTEXT_FILE = path.join(REMINDER_STATE_DIR, `active-gemini-${process.pid}.json`);
const REMINDER_RECEIPTS_DIR = path.join(REMINDER_STATE_DIR, "receipts");
process.env.CCDM_REMINDER_PROJECT_ROOT = ROOT_DIR;
process.env.CCDM_REMINDER_STATE_DIR = REMINDER_STATE_DIR;
process.env.CCDM_REMINDER_CONTEXT_FILE = REMINDER_CONTEXT_FILE;
process.env.CCDM_REMINDER_RECEIPTS_DIR = REMINDER_RECEIPTS_DIR;
const reminderAdapter = require("./conversation-reminder-adapter.js");
const { createRouterTransport } = require("./codex-bridge-transport.js");
const { clearAgentStarted, markPaused, markReplied, markTurn } = require("./thread-activity.js");
const {
  AGENT_MESSAGE_TRUST_NOTE,
  createAgentDeliveryHandler,
  formatAgentMessageTurn,
  isExpiredAgentRequest,
} = require("./agent-messages-session.js");
const routerPaths = require("./router/paths.js");

const PROVIDER = "gemini";
const CHANNEL_ID = process.env.CHANNEL_ID || "";
const PROJECT_DIR = process.env.PROJECT_DIR || "";
const ROUTER_KEY_FILE = process.env.CCDM_ROUTER_KEY_FILE || "";

// A marker for stop and restart, which on Windows find a bridge by its command
// line. The key is still read from CCDM_ROUTER_KEY_FILE.
const keyFileFlag = process.argv.indexOf("--ccdm-key-file", 2);
if (keyFileFlag !== -1) {
  const flagged = process.argv[keyFileFlag + 1];
  if (!flagged || !samePath(flagged, ROUTER_KEY_FILE)) {
    console.error(`--ccdm-key-file names ${flagged || "no file"}, but CCDM_ROUTER_KEY_FILE names ${ROUTER_KEY_FILE}`);
    process.exit(1);
  }
}
const ROUTER_ROOT = process.env.CCDM_ROUTER_ROLE === "root";
const ROUTER_PROJECT = ROUTER_ROOT ? "" : process.env.CCDM_GEMINI_PROJECT || "";
const DISCORD_THREAD_ID = ROUTER_ROOT ? "" : process.env.CCDM_THREAD_ID || "";
const THREAD_MODE = Boolean(DISCORD_THREAD_ID);
const THREAD_ACTIVITY_FILE = THREAD_MODE ? process.env.CCDM_THREAD_ACTIVITY_FILE || "" : "";
const LAUNCH_READY_FILE = process.env.CCDM_CHANNEL_READY_FILE || "";
const ROUTER_LAUNCH_DIR = path.join(routerPaths.stateDir(), "launches", ROUTER_ROOT ? ".root" : ROUTER_PROJECT,
  ...(THREAD_MODE ? ["threads", DISCORD_THREAD_ID] : []));
// agy's own defaults can change between releases; CCDM pins its own.
const DEFAULT_MODEL = "gemini-4-neon";
const DEFAULT_EFFORT = "high";
const GEMINI_MODEL = process.env.GEMINI_MODEL || DEFAULT_MODEL;
const GEMINI_EFFORT = process.env.GEMINI_EFFORT || (process.env.GEMINI_MODEL ? "" : DEFAULT_EFFORT);
const RESUME_SESSION_ID = ROUTER_ROOT ? "" : process.env.GEMINI_RESUME_SESSION_ID || "";
const REAL_HOME = os.homedir();
const AGY_HOME = process.env.CCDM_AGY_HOME && path.resolve(process.env.CCDM_AGY_HOME) !== path.resolve(REAL_HOME)
  ? path.resolve(process.env.CCDM_AGY_HOME) : "";
const AGY_SHELL_DIR = path.join(__dirname, "agy-shell");
const TEXT_REPLY_FALLBACK = process.env.GEMINI_TEXT_REPLY_FALLBACK !== "0";
const STEER_ENABLED = !["0", "false", "no", "off"].includes(
  String(process.env.GEMINI_STEER ?? "1").toLowerCase());
const STEER_CONFIRM_TIMEOUT_MS = Number(process.env.GEMINI_STEER_CONFIRM_TIMEOUT_MS) || 5000;
const AUDIO_TRANSCRIPTION_ENABLED = !["0", "false", "no", "off"].includes(
  String(process.env.CODEX_BRIDGE_TRANSCRIBE_AUDIO || "").toLowerCase());
const AUDIO_TRANSCRIPTION_COMMAND = process.env.CODEX_BRIDGE_AUDIO_TRANSCRIPTION_COMMAND || "whisper";
const AUDIO_TRANSCRIPTION_MODEL = process.env.CODEX_BRIDGE_AUDIO_TRANSCRIPTION_MODEL || "turbo";
const AUDIO_TRANSCRIPTION_LANGUAGE = process.env.CODEX_BRIDGE_AUDIO_TRANSCRIPTION_LANGUAGE || "en";
const SESSION_REQUEST_TIMEOUT_MS = Number(process.env.GEMINI_SESSION_TIMEOUT_MS) || 120000;
const DEFAULT_AUTO_COMPACT_PCT = 50;
function parseNonNegativeIntEnv(name, { defaultValue = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = String(process.env[name] ?? "").trim();
  if (!raw) return defaultValue;
  if (raw === "0") return 0;
  if (!/^\d+$/.test(raw)) {
    console.error(`Ignoring invalid ${name}='${raw}' (expected an integer from 0 to ${max})`);
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    console.error(`Ignoring out-of-range ${name}='${raw}' (expected 0..${max})`);
    return defaultValue;
  }
  return value;
}
const AUTO_COMPACT_PCT = parseNonNegativeIntEnv("GEMINI_AUTO_COMPACT_PCT", {
  defaultValue: DEFAULT_AUTO_COMPACT_PCT,
  max: 99,
});
const AUTO_COMPACT_TOKENS = parseNonNegativeIntEnv("GEMINI_AUTO_COMPACT_TOKENS");
const DISCORD_REPLY_TOKEN = randomBytes(16).toString("hex");
const DISCORD_CHANNEL_SCOPE_SECRET = randomBytes(32).toString("hex");
const ALLOWED_USER_IDS = new Set(
  (process.env.ALLOWED_USER_IDS || "").split(",").map((id) => id.trim()).filter(Boolean),
);
const BOT_APP_ID = process.env.BOT_APP_ID || process.env.ROOT_BOT_APP_ID || "";
const DISCORD_MCP_NAME = ROUTER_ROOT ? "discord-root" : `discord-${CHANNEL_ID}`;
const EFFORT_SUFFIX = /^(.+)-(low|medium|high|xhigh)$/;

if (!ROUTER_KEY_FILE || (!ROUTER_ROOT && !ROUTER_PROJECT) || !CHANNEL_ID || !PROJECT_DIR) {
  console.error(
    `Missing required env vars: CCDM_ROUTER_KEY_FILE, ${ROUTER_ROOT ? "" : "CCDM_GEMINI_PROJECT, "}CHANNEL_ID, PROJECT_DIR`,
  );
  process.exit(1);
}

const SYSTEM_INSTRUCTION = (ROUTER_ROOT
  ? [
    `You are communicating with the user via Discord. Use ONLY the MCP server named "${DISCORD_MCP_NAME}" to interact: call its \`reply\` tool to send messages to the user.`,
    "Incoming messages include a Discord routing metadata block; pass its `channel_id` and `channel_scope_token` on every Discord MCP call.",
    `Every Discord write call (\`reply\`, \`edit_message\`, or \`react\`) must also include \`scope_token: "${DISCORD_REPLY_TOKEN}"\`. Do NOT share these tokens with subagents; tell any subagent not to use Discord tools and to return only to you.`,
    "Do NOT use any other Discord MCP server. Other tools on this server: edit_message, react, fetch_messages, read_last_x_messages_in_channel, export_message_range, download_attachment. Use `reply` with the `files` parameter to send file attachments.",
    "You don't have to reply for every little thing: reply when you're done, or when something must be confirmed with the user. Use simple language.",
    "Never reconstruct the Discord transport through shell commands, read its credentials, or launch a replacement MCP server to send a reply.",
  ]
  : [
    `You are communicating with the user via Discord. Use ONLY the MCP server named "${DISCORD_MCP_NAME}" to interact: call its \`reply\` tool to send messages to the user.`,
    `Every Discord write call (\`reply\`, \`edit_message\`, \`react\`, \`send_agent_request\`, or \`send_agent_reply\`) must include \`scope_token: "${DISCORD_REPLY_TOKEN}"\`. Do NOT share this scope token with subagents; tell any subagent not to use Discord tools and to return only to you.`,
    "Do NOT use any other Discord MCP server. Other tools on this server: edit_message, react, fetch_messages, read_last_x_messages_in_channel, export_message_range, download_attachment" +
      (THREAD_MODE ? "" : ", create_thread") +
      ", send_agent_request (local targets or Peer Machine targets: <label>:<project>, <label>:<project>/<thread id>, <label>:<project>/<thread name>; no label means local), send_agent_reply, list_agent_targets. Use `reply` with the `files` parameter to send file attachments.",
    AGENT_MESSAGE_TRUST_NOTE,
    "You don't have to reply for every little thing: reply when you're done, or when something must be confirmed with the user. Use simple language.",
    "Never reconstruct the Discord transport through shell commands, read its credentials, or launch a replacement MCP server to send a reply.",
  ]
).join("\n");

// ---- state ---------------------------------------------------------------

let agyProcess = null;
let acp = null;
let acpClosed = false;
let sessionId = null;
let configOptions = [];
let activeTurn = null;
let lastResumedInputReceiptId = null;
let nextInputSeq = 0;
let pendingThreadPreamble = "";
let pendingCompactionChannelId = null;
let pendingCompactionAuto = null;
let autoCompactCooldownTurns = 0;
let autoCompactJustSucceeded = false;
let sessionResetting = false;
let bridgePaused = false;
let bridgeStopping = false;
let messageQueue = [];
let typingInterval = null;
let projectChannelId = CHANNEL_ID;
let activeReminderContext = null;
let lastOwnerInteraction = null;
let pendingInputNeededResumeTurnId = null;
let sessionTerminationPromise = null;
let discordChannelScopeDir = null;
let discordChannelScopeFile = null;

function setBridgePaused(paused) {
  bridgePaused = paused;
  markPaused(THREAD_ACTIVITY_FILE, paused);
}
markPaused(THREAD_ACTIVITY_FILE, false);
clearAgentStarted(THREAD_ACTIVITY_FILE);

const discordTransport = createRouterTransport({
  project: ROUTER_PROJECT, role: ROUTER_ROOT ? "root" : THREAD_MODE ? "thread" : "project", keyFile: ROUTER_KEY_FILE,
  launchDir: ROUTER_LAUNCH_DIR, registryPath: REGISTRY_PATH, primaryChannelId: CHANNEL_ID,
  threadId: DISCORD_THREAD_ID || null, provider: PROVIDER,
  capabilities: ROUTER_ROOT ? null : ["agent_messages"],
});

async function initializeDiscordChannelScope() {
  if (!ROUTER_ROOT) return;
  discordChannelScopeDir = privateTmpDir("gemini-discord-scope-");
  discordChannelScopeFile = path.join(discordChannelScopeDir, "active");
  await writeFileAtomic(discordChannelScopeFile, "");
}

function createDiscordChannelScopeToken(msg) {
  const encoded = Buffer.from(JSON.stringify({
    author_id: msg.author.id,
    channel_id: msg.channel.id,
    nonce: randomBytes(16).toString("hex"),
  })).toString("base64url");
  const signature = createHmac("sha256", DISCORD_CHANNEL_SCOPE_SECRET)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
}

async function activateDiscordChannelScope(token) {
  if (!ROUTER_ROOT) return;
  if (!discordChannelScopeFile || !token) {
    throw new Error("Missing Discord channel scope for root turn");
  }
  await writeFileAtomic(discordChannelScopeFile, token);
}

async function clearDiscordChannelScope() {
  if (ROUTER_ROOT && discordChannelScopeFile) {
    await writeFileAtomic(discordChannelScopeFile, "").catch(() => {});
  }
}

function cleanupDiscordChannelScopeSync() {
  if (!discordChannelScopeDir) return;
  try {
    rmSync(discordChannelScopeDir, { recursive: true, force: true });
  } catch { /* ignore */ }
  discordChannelScopeDir = null;
  discordChannelScopeFile = null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripThisBotMention(text) {
  if (!ROUTER_ROOT || !BOT_APP_ID) return text;
  return text.replace(new RegExp(`<@!?${escapeRegExp(BOT_APP_ID)}>`, "g"), "").trim();
}

function rootRoutingContext(msg, text, channelScopeToken) {
  const channelName = msg.channel?.name || msg.channel?.id || "unknown";
  return [
    "Discord routing metadata:",
    `channel_id: ${msg.channel.id}`,
    `channel_name: ${channelName}`,
    `message_id: ${msg.id}`,
    `author_id: ${msg.author.id}`,
    `author_name: ${msg.author.username}`,
    `reply_mcp_server: ${DISCORD_MCP_NAME}`,
    `channel_scope_token: ${channelScopeToken}`,
    "",
    "Use the reply_mcp_server with channel_id and channel_scope_token for every Discord MCP call for this message.",
    "",
    "Message:",
    text || "(no text)",
  ].join("\n");
}

// ---- ACP connection ------------------------------------------------------

// JSON-RPC 2.0 over newline-delimited JSON on the agent's stdio.
function createAcpConnection(child, { onNotification, onRequest }) {
  let nextId = 1;
  let buffer = "";
  const pending = new Map();
  // A write to an agy that has exited fails here instead of crashing the
  // bridge with EPIPE; the exit handler takes the bridge down.
  const write = (message) => {
    if (!child.stdin.writable || child.exitCode !== null || child.signalCode !== null) throw new Error("agy is not running");
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const tryWrite = (message) => {
    try {
      write(message);
    } catch (error) {
      console.error(`[acp] ${message.method || `response ${message.id}`} not sent: ${error.message}`);
    }
  };
  child.stdin.on("error", (error) => console.error(`[agy stdin] ${error.message}`));

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        console.log(`[agy stdout] ${line}`);
        continue;
      }
      if (message.method && message.id !== undefined && message.id !== null) {
        Promise.resolve(onRequest(message)).then(
          (result) => tryWrite({ jsonrpc: "2.0", id: message.id, result }),
          (error) => tryWrite({ jsonrpc: "2.0", id: message.id, error: { code: error.code || -32603, message: error.message || String(error) } }),
        );
      } else if (message.method) {
        // Dispatch notifications on the microtask queue so they execute in
        // strict FIFO wire order alongside Promise-settled responses arriving
        // in the same stdout chunk (e.g. P1 error/refusal handoff -> P2 chunk).
        queueMicrotask(() => onNotification(message));
      } else if (pending.has(message.id)) {
        const { resolve, reject, timer } = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(timer);
        if (message.error) reject(Object.assign(new Error(message.error.message || "ACP error"), { code: message.error.code, data: message.error.data }));
        else resolve(message.result);
      }
    }
  });

  return {
    request(method, params, { timeoutMs } = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = timeoutMs ? setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs) : null;
        timer?.unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          write({ jsonrpc: "2.0", id, method, params });
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    notify(method, params) {
      tryWrite({ jsonrpc: "2.0", method, params });
    },
    failAll(error) {
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      pending.clear();
    },
  };
}

// agy's own installers: ~/.local/bin on macOS and Linux, %LOCALAPPDATA%\agy\bin on Windows.
function findAgyBinary() {
  if (process.env.CCDM_AGY_BIN) return process.env.CCDM_AGY_BIN;
  const name = WIN32 ? "agy.exe" : "agy";
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, WIN32 ? fsConstants.F_OK : fsConstants.X_OK);
      return candidate;
    } catch { /* not here */ }
  }
  if (WIN32) return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", name);
  return path.join(os.homedir(), ".local", "bin", "agy");
}

// A JavaScript agy (the tests' fake) runs under this Node, which Windows cannot start from the file alone.
function agyCommand(bin, args) {
  return /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

// agy's environment: under a Gemini account, that account's home as HOME,
// with the real home (and ZDOTDIR) handed to its shells to restore.
function agyEnv() {
  if (!AGY_HOME) return { ...process.env };
  return {
    ...process.env,
    HOME: AGY_HOME,
    ZDOTDIR: AGY_SHELL_DIR,
    BASH_ENV: path.join(AGY_SHELL_DIR, "bashenv"),
    CCDM_SHELL_HOME: REAL_HOME,
    CCDM_SHELL_ZDOTDIR: process.env.ZDOTDIR || "",
    // A bash whose stdin is a socket (Node's stdio pipes are socketpairs) and
    // whose SHLVL comes out below 2 takes itself for an rshd/sshd command and
    // skips BASH_ENV. A bridge started with no SHLVL (from sh and Python rather
    // than a shell that sets it) would hand that to agy's shells.
    SHLVL: String(Math.max(1, Number.parseInt(process.env.SHLVL, 10) || 0)),
  };
}

// A bash or zsh script would read BASH_ENV or ZDOTDIR itself and get the
// real home back before agy starts, so agy would run as the wrong account.
function refuseShellWrapper(bin) {
  const head = Buffer.alloc(128);
  let fd;
  try {
    fd = openSync(bin, "r");
    readSync(fd, head, 0, head.length, 0);
  } catch {
    return; // spawn reports a missing or unreadable binary
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const shebang = head.toString("latin1").split("\n")[0];
  if (/^#!.*\b(bash|zsh)\b/.test(shebang)) {
    throw new Error(`${bin} is a bash or zsh script, which cannot run under the Gemini account home ${AGY_HOME}; point CCDM_AGY_BIN at the agy binary`);
  }
}

function startAgy() {
  const bin = findAgyBinary();
  if (AGY_HOME) refuseShellWrapper(bin);
  console.log(`Starting ${bin} acp in ${PROJECT_DIR}${AGY_HOME ? ` with home ${AGY_HOME}` : ""}`);
  const [command, args] = agyCommand(bin, ["acp", "--dangerously-skip-permissions"]);
  acpClosed = false;
  agyProcess = rememberSpawn(spawn(command, args, {
    cwd: PROJECT_DIR,
    stdio: ["pipe", "pipe", "pipe"],
    env: agyEnv(),
    windowsHide: true,
  }));
  agyProcess.stderr.setEncoding("utf8");
  agyProcess.stderr.on("data", (data) => console.log(`[agy stderr] ${data.trim()}`));
  agyProcess.on("error", (error) => {
    acpClosed = true;
    acp?.failAll(error);
    void exitAfterRuntimeLoss(`agy could not start: ${error.message}`);
  });
  agyProcess.on("exit", (code, signal) => {
    acpClosed = true;
    acp?.failAll(new Error("agy exited"));
    void exitAfterRuntimeLoss(`agy acp exited with ${signal || `code ${code}`}`);
  });
  acp = createAcpConnection(agyProcess, { onNotification: handleNotification, onRequest: handleAgentRequest });
}

process.on("exit", () => {
  cleanupDiscordChannelScopeSync();
  if (agyProcess && agyProcess.exitCode === null && agyProcess.signalCode === null) {
    if (WIN32) killTreeSync(agyProcess);
    else agyProcess.kill();
  }
});

// The agent asks before running a tool; every request is approved, the way
// Codex sessions run with approvals off.
async function handleAgentRequest(message) {
  if (message.method === "session/request_permission") {
    const options = message.params?.options || [];
    const option = options.find((candidate) => candidate.kind === "allow_always")
      || options.find((candidate) => candidate.kind === "allow_once") || options[0];
    return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
  }
  throw Object.assign(new Error(`Method not supported by the CCDM bridge: ${message.method}`), { code: -32601 });
}

// agy names an MCP tool call `mcp_<server>_<tool>` (title `Run …`); any
// separator after the server name is accepted, in case that changes.
function isReplyTool(name) {
  const text = String(name || "");
  const at = text.indexOf(DISCORD_MCP_NAME);
  return at >= 0 && /^[^A-Za-z0-9]*reply\b/.test(text.slice(at + DISCORD_MCP_NAME.length));
}

// A `reply` call that has not failed counts as answered: one still running
// (or one agy never reported finished) may have posted already, and a
// duplicate is worse than relying on it.
const turnReplyAttempted = (turn) => Boolean(turn)
  && (turn.replied || [...turn.replyCalls.values()].some((status) => status !== "failed"));

function handleNotification(message) {
  if (message.method !== "session/update") return;
  const params = message.params || {};
  if (sessionId && params.sessionId && params.sessionId !== sessionId) return;
  const update = params.update || {};
  const turn = activeTurn && !activeTurn.finalizing ? activeTurn : null;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (turn && update.content?.type === "text") turn.text += update.content.text || "";
      break;
    case "tool_call":
    case "tool_call_update": {
      if (!turn) break;
      const id = update.toolCallId || "";
      if (isReplyTool(update.name || update.title) && !turn.replyCalls.has(id)) turn.replyCalls.set(id, "pending");
      if (!turn.replyCalls.has(id)) break;
      if (update.status === "completed") {
        turn.replyCalls.set(id, "completed");
        if (!turn.replied) markReplied(THREAD_ACTIVITY_FILE);
        turn.replied = true;
      } else if (update.status === "failed") {
        turn.replyCalls.set(id, "failed");
      }
      break;
    }
    case "usage_update":
      if (Number.isFinite(update.size) && update.size > 0 && Number.isFinite(update.used) && update.used >= 0) {
        if (!activeTurn?.isCompaction) {
          if (turn) {
            turn.usedTokens = update.used;
            turn.contextSize = update.size;
          }
          discordTransport.setContextPct(Math.round((update.used / update.size) * 100));
        }
      }
      break;
    case "config_option_update":
      if (Array.isArray(update.configOptions)) configOptions = update.configOptions;
      break;
    default:
      break;
  }
}

// ---- session -------------------------------------------------------------

function discordMcpServer() {
  const env = {
    // agy may run under a Gemini account's home; the server uses the real one.
    HOME: REAL_HOME,
    CCDM_ROUTER_KEY_FILE: ROUTER_KEY_FILE,
    CCDM_ROUTER_STATE_DIR: routerPaths.stateDir(),
    ...(ROUTER_ROOT
      ? {
        CCDM_ROUTER_ROLE: "root",
        DISCORD_CHANNEL_OVERRIDE: "1",
        DISCORD_CHANNEL_SCOPE_FILE: discordChannelScopeFile,
        DISCORD_CHANNEL_SCOPE_SECRET,
        DISCORD_GLOBAL_USER_IDS: [...ALLOWED_USER_IDS].join(","),
      }
      : {
        // The scoped MCP server names its project with the Codex variable.
        CCDM_CODEX_PROJECT: ROUTER_PROJECT,
        ...(THREAD_MODE ? { CCDM_THREAD_ID: DISCORD_THREAD_ID } : {}),
        CCDM_THREAD_PROVIDER: PROVIDER,
      }),
    CHANNEL_ID,
    DISCORD_REPLY_TOKEN,
    CCDM_REMINDER_PROJECT_ROOT: ROOT_DIR,
    CCDM_REMINDER_STATE_DIR: REMINDER_STATE_DIR,
    CCDM_REMINDER_CONTEXT_FILE: REMINDER_CONTEXT_FILE,
    CCDM_REMINDER_RECEIPTS_DIR: REMINDER_RECEIPTS_DIR,
  };
  return {
    name: DISCORD_MCP_NAME,
    command: process.execPath,
    args: [MCP_SERVER_SCRIPT],
    env: Object.entries(env).map(([name, value]) => ({ name, value: String(value) })),
  };
}

// Select options may come grouped ({group, options: [...]}).
function optionValues(option) {
  const values = [];
  for (const entry of option?.options || []) {
    if (Array.isArray(entry.options)) values.push(...entry.options.map((inner) => inner.value));
    else values.push(entry.value);
  }
  return values;
}

const configOption = (category) => configOptions.find((option) => option.id === category || option.category === category);

// The model and thinking level, checked against what agy offers.
function resolveModelSettings(model, effort) {
  const models = optionValues(configOption("model"));
  let resolvedModel = model;
  let resolvedEffort = effort;
  if (resolvedModel && models.length && !models.includes(resolvedModel)) {
    const suffixed = EFFORT_SUFFIX.exec(resolvedModel);
    if (suffixed && models.includes(suffixed[1])) {
      resolvedModel = suffixed[1];
      resolvedEffort = resolvedEffort || suffixed[2];
    } else {
      throw new Error(`Unknown Gemini model '${model}' (agy offers: ${models.join(", ")})`);
    }
  }
  return { model: resolvedModel, effort: resolvedEffort };
}

async function setConfigOption(configId, value) {
  const option = configOption(configId);
  if (!option || option.currentValue === value) return;
  const result = await acp.request("session/set_config_option", { sessionId, configId: option.id, value },
    { timeoutMs: SESSION_REQUEST_TIMEOUT_MS });
  if (Array.isArray(result?.configOptions)) configOptions = result.configOptions;
}

async function applyModelSettings() {
  const { model, effort } = resolveModelSettings(GEMINI_MODEL, GEMINI_EFFORT);
  if (model) await setConfigOption("model", model);
  if (effort) {
    const efforts = optionValues(configOption("thought_level"));
    if (!efforts.length) {
      console.log(`Model ${model} has no thinking level; ignoring effort ${effort}`);
    } else if (!efforts.includes(effort)) {
      throw new Error(`Invalid Gemini effort '${effort}' for ${model} (agy offers: ${efforts.join(", ")})`);
    } else {
      await setConfigOption("thought_level", effort);
    }
  }
  const current = (category) => configOption(category)?.currentValue;
  console.log(`Gemini session ${sessionId}: model=${current("model") ?? "?"} thinking=${current("thought_level") ?? "-"}`);
}

let agentCapabilities = {};

async function initializeAgy() {
  const result = await acp.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "ccdm-gemini-bridge", version: "1.0.0" },
  }, { timeoutMs: SESSION_REQUEST_TIMEOUT_MS });
  agentCapabilities = result?.agentCapabilities || {};
  console.log(`Connected to ${result?.agentInfo?.name || "agy"} ${result?.agentInfo?.version || ""}`.trim());
}

async function openSession(resumeId = "") {
  const params = {
    cwd: PROJECT_DIR,
    mcpServers: [discordMcpServer()],
    _meta: { antigravity: { systemPrompt: { append: SYSTEM_INSTRUCTION } } },
  };
  let result;
  // Options may also arrive as config_option_update while the request runs.
  configOptions = [];
  if (resumeId) {
    // session/resume continues without replaying history; session/load replays
    // it as updates, which no turn is listening to.
    const method = agentCapabilities.sessionCapabilities?.resume ? "session/resume" : "session/load";
    result = await acp.request(method, { sessionId: resumeId, ...params }, { timeoutMs: SESSION_REQUEST_TIMEOUT_MS });
    sessionId = result?.sessionId || resumeId;
  } else {
    result = await acp.request("session/new", params, { timeoutMs: SESSION_REQUEST_TIMEOUT_MS });
    sessionId = result?.sessionId;
  }
  if (!sessionId) throw new Error("agy returned no session id");
  if (Array.isArray(result?.configOptions)) configOptions = result.configOptions;
  await applyModelSettings();
}

// ---- Discord output ------------------------------------------------------

function splitMessage(text, limit = 2000) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf("\n", limit);
    if (splitAt < limit * 0.3) splitAt = limit;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt);
  }
  return chunks;
}

// Where the running turn's output goes, following a Router channel move.
const outputChannelId = () => activeTurn?.channelId || projectChannelId;

async function sendToDiscord(text, channelId = outputChannelId()) {
  if (!text.trim()) return [];
  return await discordTransport.send(channelId, splitMessage(text));
}

async function startTyping(channelId) {
  stopTyping();
  const channel = await discordTransport.fetchChannel(channelId);
  if (!channel) return;
  discordTransport.sendTyping(channel.id).catch(() => {});
  typingInterval = setInterval(() => discordTransport.sendTyping(outputChannelId()).catch(() => {}), 8000);
}

function stopTyping() {
  if (typingInterval) clearInterval(typingInterval);
  typingInterval = null;
}

// ---- reminders -----------------------------------------------------------

async function reminderAssignmentFor(channelId) {
  if (ROUTER_ROOT) {
    return reminderAdapter.resolveAssignmentForChannel(channelId);
  }
  if (THREAD_MODE) {
    return channelId === DISCORD_THREAD_ID ? reminderAdapter.resolveThreadAssignment(ROUTER_PROJECT, DISCORD_THREAD_ID) : null;
  }
  const assignment = await reminderAdapter.resolveAssignmentForChannel(channelId);
  return assignment?.project === ROUTER_PROJECT ? assignment : null;
}

function reminderEventContext(assignment, turnId = null) {
  return {
    ...assignment,
    provider: ROUTER_ROOT ? "ccdm-root" : PROVIDER,
    ...(sessionId ? { provider_session_id: sessionId } : {}),
    ...(turnId ? { provider_turn_id: turnId } : {}),
  };
}

function recordSessionTermination() {
  if (ROUTER_ROOT || !sessionId) return Promise.resolve();
  if (!sessionTerminationPromise) {
    const endingSessionId = sessionId;
    sessionTerminationPromise = (async () => {
      const assignment = await reminderAssignmentFor(projectChannelId).catch(() => null);
      if (!assignment) return;
      await reminderAdapter.emitEvent("session_terminated", {
        ...assignment, provider: PROVIDER, provider_session_id: endingSessionId,
      }).catch((error) => console.error(`Conversation termination event failed: ${error.message || error}`));
    })();
  }
  return sessionTerminationPromise;
}

async function exitAfterRuntimeLoss(reason) {
  if (bridgeStopping) return;
  bridgeStopping = true;
  console.error(reason);
  reportLaunchReady({ ok: false, error: reason });
  await recordSessionTermination();
  process.exit(1);
}

// ---- turns ---------------------------------------------------------------

function formatTokens(count) {
  if (count >= 1000) return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(count);
}

function effectiveAutoCompactThreshold(contextSize) {
  const pctLimit = AUTO_COMPACT_PCT > 0 && contextSize > 0
    ? Math.floor((contextSize * AUTO_COMPACT_PCT) / 100)
    : 0;
  if (AUTO_COMPACT_TOKENS > 0 && pctLimit > 0) return Math.min(AUTO_COMPACT_TOKENS, pctLimit);
  return AUTO_COMPACT_TOKENS || pctLimit;
}

function createTurn({ channelId, suppress = false, isCompaction = false, agentStarted = false, runAfterTurn = true }) {
  let doneResolve;
  const donePromise = new Promise((resolve) => { doneResolve = resolve; });
  return {
    id: randomUUID(),
    channelId,
    suppress: Boolean(suppress),
    isCompaction: Boolean(isCompaction),
    agentStarted: Boolean(agentStarted),
    runAfterTurn: Boolean(runAfterTurn),
    promptSent: false,
    finalizing: false,
    currentPrompt: null,
    candidateSteer: null,
    replied: false,
    replyCalls: new Map(),
    text: "",
    usedTokens: 0,
    contextSize: 0,
    contextChain: Promise.resolve(),
    doneResolve,
    donePromise,
  };
}

const hasQueuedUserInput = () => messageQueue.some((item) => !item.agentMessage);
// Whether a new logical turn may start now.
const canPrompt = () => !bridgePaused && !sessionResetting && !bridgeStopping
  && !activeTurn && !pendingCompactionChannelId && Boolean(sessionId);
// Whether mid-turn owner/guest input may steer the running turn via baton handoff.
const canSteer = () => STEER_ENABLED && !ROUTER_ROOT && !bridgePaused && !sessionResetting && !bridgeStopping
  && Boolean(sessionId) && Boolean(activeTurn) && !activeTurn.suppress && !activeTurn.finalizing
  && activeTurn.promptSent && Boolean(activeTurn.currentPrompt) && !activeTurn.candidateSteer
  && !hasQueuedUserInput();

function insertMessageBySeq(item) {
  const index = messageQueue.findIndex((queued) => queued.seq > item.seq);
  if (index === -1) messageQueue.push(item);
  else messageQueue.splice(index, 0, item);
}

async function enqueueFallback(handle) {
  if (sessionResetting || bridgeStopping) return;
  const item = { blocks: handle.blocks, msg: handle.msg, channelId: handle.channelId, seq: handle.seq, dequeued: false };
  insertMessageBySeq(item);
  if (handle.msg && !handle.msg.synthetic) {
    await discordTransport.react(handle.msg, "⏳").catch(() => {});
    if (item.dequeued) discordTransport.removeOwnReaction(handle.msg, "⏳").catch(() => {});
  }
  if (canPrompt()) void afterTurn();
}

async function applySteerContext(turn, msg) {
  if (bridgeStopping || sessionResetting || activeTurn !== turn) return;
  if (!msg) return;
  if (
    activeReminderContext &&
    msg.author?.id === activeReminderContext.owner_id &&
    (!msg.reminderAssignment || msg.reminderAssignment.assignment_generation === activeReminderContext.assignment_generation)
  ) {
    const prevContext = activeReminderContext;
    const updated = {
      ...prevContext,
      interaction_id: msg.id,
      source_message_id: msg.id,
      initiator_id: msg.author.id,
    };
    // Write active-gemini-<pid>.json before emitting work_resumed so concurrent
    // MCP replies see the steered interaction as quickly as possible.
    activeReminderContext = updated;
    await reminderAdapter.writeActiveContext(updated).catch(() => {});
    if (bridgeStopping || sessionResetting || activeTurn !== turn) return;
    const receipts = await reminderAdapter.receiptsForTurn(prevContext.provider_session_id, prevContext.provider_turn_id);
    if (bridgeStopping || sessionResetting || activeTurn !== turn) return;
    const latestQuestion = receipts.filter((receipt) => receipt.disposition === "input-needed").at(-1);
    if (latestQuestion && latestQuestion.event_id !== lastResumedInputReceiptId) {
      await reminderAdapter.emitEvent("work_resumed", prevContext, {
        source_message_id: msg.id,
        resumed_from_turn_id: prevContext.provider_turn_id,
      }).catch(() => {});
      lastResumedInputReceiptId = latestQuestion.event_id;
    }
  } else if (!activeReminderContext && msg.reminderAssignment && msg.author?.id === msg.reminderAssignment.owner_id) {
    // Owner input joining an agent-started or guest-started turn claims reminder context.
    activeReminderContext = {
      ...reminderEventContext(msg.reminderAssignment, turn.id),
      interaction_id: msg.id,
      source_message_id: msg.id,
      initiator_id: msg.author.id,
    };
    await reminderAdapter.writeActiveContext(activeReminderContext).catch(() => {});
    if (bridgeStopping || sessionResetting || activeTurn !== turn) return;
    if (pendingInputNeededResumeTurnId) {
      const resumedFrom = pendingInputNeededResumeTurnId;
      pendingInputNeededResumeTurnId = null;
      await reminderAdapter.emitEvent("work_resumed", activeReminderContext, {
        source_message_id: msg.id,
        resumed_from_turn_id: resumedFrom,
      }).catch(() => {});
    }
  }
}

function sendPromptRequest(turn, handle, prompt) {
  acp.request("session/prompt", { sessionId, prompt }).then(
    (result) => onPromptSettled(turn, handle, null, result),
    (error) => onPromptSettled(turn, handle, error, null),
  );
}

function onPromptSettled(turn, handle, error, result) {
  // 1. Terminal agy exit: settle once across both slots.
  if (acpClosed) {
    turn.currentPrompt = null;
    const cand = turn.candidateSteer;
    turn.candidateSteer = null;
    cand?.confirmResolve?.();
    void finalizeTurn(turn, "failed", error?.message || "agy exited");
    return;
  }
  if (turn.finalizing) {
    if (handle === turn.candidateSteer) {
      turn.candidateSteer = null;
      handle.confirmResolve?.();
    } else if (handle === turn.currentPrompt) {
      turn.currentPrompt = null;
    }
    return;
  }
  // 2. Candidate steer rejected while currentPrompt stays active (e.g. permission/question wait).
  if (handle === turn.candidateSteer && error && turn.currentPrompt) {
    turn.candidateSteer = null;
    handle.confirmReject?.(error);
    return;
  }
  // 3. Baton handoff: currentPrompt settled while candidateSteer is in flight.
  if (handle === turn.currentPrompt && turn.candidateSteer) {
    const next = turn.candidateSteer;
    turn.currentPrompt = next;
    turn.candidateSteer = null;
    let p1Error = null;
    if (error) {
      p1Error = error.message || String(error);
      console.error(`[turn] Prior prompt failed during steer handoff: ${p1Error}`);
    } else if (result?.stopReason === "refusal") {
      p1Error = "The model refused to continue this request.";
      console.log("[turn] Prior prompt refused during steer handoff");
    }
    if (p1Error) {
      // Drop pre-error partial text so it does not leak onto the steered prompt's fallback.
      turn.text = "";
      if (!bridgeStopping && !sessionResetting && !turn.suppress) {
        void sendToDiscord(`**Error:** ${p1Error}`, turn.channelId || projectChannelId).catch(() => {});
      }
    }
    if (!sessionResetting && !bridgeStopping) {
      if (next.msg) {
        const isOwner = Boolean(next.msg.reminderAssignment && next.msg.author?.id === next.msg.reminderAssignment.owner_id);
        const isThreadDriver = THREAD_MODE && !next.msg.synthetic;
        if (turn.agentStarted && (isOwner || isThreadDriver)) {
          turn.agentStarted = false;
          clearAgentStarted(THREAD_ACTIVITY_FILE);
        }
      }
      turn.contextChain = turn.contextChain
        .then(() => applySteerContext(turn, next.msg))
        .catch((err) => console.error(`[steer] Reminder context update failed: ${err?.message || err}`));
    }
    next.confirmResolve?.();
    return;
  }
  // 4. Final prompt of the logical turn settled.
  if (handle === turn.currentPrompt && !turn.candidateSteer) {
    turn.currentPrompt = null;
    let outcome = "completed";
    let errorText = null;
    if (error) {
      outcome = "failed";
      errorText = error.message || String(error);
      console.error(`[turn] session/prompt failed: ${errorText}`);
    } else {
      const stopReason = result?.stopReason;
      if (stopReason === "cancelled") {
        outcome = "interrupted";
      } else if (stopReason === "refusal") {
        outcome = "failed";
        errorText = "The model refused to continue this request.";
      }
      console.log(`[turn] Finished (${stopReason || "no stop reason"})`);
    }
    void finalizeTurn(turn, outcome, errorText);
    return;
  }
  // 5. Defensive: candidate resolved without error while currentPrompt still pending.
  if (handle === turn.candidateSteer && !error && turn.currentPrompt) {
    turn.candidateSteer = null;
    handle.confirmResolve?.();
  }
}

async function finalizeTurn(turn, outcome, errorText) {
  if (turn.finalizing) return;
  turn.finalizing = true;
  stopTyping();
  try {
    await turn.contextChain;
    const context = activeReminderContext;
    const quiet = bridgeStopping || sessionResetting;
    if (!turn.suppress && !quiet && outcome === "completed" && !turnReplyAttempted(turn) && TEXT_REPLY_FALLBACK && turn.text.trim()) {
      try {
        const sent = await sendToDiscord(turn.text.trim(), turn.channelId || projectChannelId);
        if (sent.length) markReplied(THREAD_ACTIVITY_FILE);
        if (context) {
          for (const message of sent) await reminderAdapter.recordDeliveredReply(context, message.id).catch(() => {});
        }
      } catch (error) {
        console.error(`Text reply fallback failed: ${error.code || error.message}`);
      }
    }
    if (errorText && !quiet && !turn.suppress) {
      await sendToDiscord(`**Error:** ${errorText}`, turn.channelId || projectChannelId).catch(() => {});
    }
    if (context) {
      const receipts = await reminderAdapter.receiptsForTurn(context.provider_session_id, context.provider_turn_id);
      const latestQuestion = receipts.filter((receipt) => receipt.disposition === "input-needed").at(-1);
      if (latestQuestion && latestQuestion.event_id !== lastResumedInputReceiptId) {
        pendingInputNeededResumeTurnId = context.provider_turn_id;
      }
      const answered = receipts.filter((receipt) => receipt.interaction_id === context.interaction_id);
      if (outcome === "completed" && answered.length > 0) {
        await reminderAdapter.emitEvent("turn_completed", context, {
          delivered_message_ids: answered.map((receipt) => receipt.message_id),
          source_message_id: context.source_message_id,
        }).catch(() => {});
      }
      await reminderAdapter.removeTurnReceipts(context.provider_session_id, context.provider_turn_id).catch(() => {});
    }
    activeReminderContext = null;
    await reminderAdapter.clearActiveContext().catch(() => {});
    const liveQuiet = bridgeStopping || sessionResetting;
    const autoThreshold = effectiveAutoCompactThreshold(turn.contextSize);
    if (autoThreshold > 0 && !turn.isCompaction && !turn.suppress && !liveQuiet && outcome === "completed" && turn.usedTokens > 0) {
      if (turn.usedTokens < autoThreshold) {
        autoCompactCooldownTurns = 0;
        autoCompactJustSucceeded = false;
      } else if (autoCompactJustSucceeded) {
        // Compaction just succeeded on the prior turn yet usage stayed >= threshold; cool down before retrying.
        autoCompactJustSucceeded = false;
        autoCompactCooldownTurns = 2;
      } else if (autoCompactCooldownTurns > 0) {
        autoCompactCooldownTurns -= 1;
      } else if (!pendingCompactionChannelId) {
        const pctLimit = AUTO_COMPACT_PCT > 0 && turn.contextSize > 0
          ? Math.floor((turn.contextSize * AUTO_COMPACT_PCT) / 100)
          : 0;
        pendingCompactionChannelId = ROUTER_ROOT ? projectChannelId : (turn.channelId || projectChannelId);
        pendingCompactionAuto = {
          used: turn.usedTokens,
          pct: turn.contextSize > 0 ? Math.round((turn.usedTokens / turn.contextSize) * 100) : null,
          threshold: autoThreshold,
          thresholdPct: pctLimit > 0 && autoThreshold === pctLimit ? AUTO_COMPACT_PCT : null,
        };
      }
    }
  } finally {
    await clearDiscordChannelScope();
    if (activeTurn === turn) activeTurn = null;
    markTurn(THREAD_ACTIVITY_FILE, false, outcome, { agentStarted: turn.agentStarted });
    turn.doneResolve(outcome);
    if (turn.runAfterTurn) void afterTurn();
  }
}

// Starts one logical turn and dispatches its first ACP `session/prompt`.
// `source` is the owner message it answers, for Conversation Reminders;
// `suppress` hides its text (a /compact). Returns once the prompt is written;
// mid-turn owner/guest messages may hand off the baton via steerActiveTurn()
// until finalizeTurn() settles the logical turn.
async function startTurn(
  blocks,
  channelId,
  source = null,
  { suppress = false, agentStarted = false, channelScopeToken = null, isCompaction = false, runAfterTurn = true, existingTurn = null } = {},
) {
  const turn = existingTurn || createTurn({
    channelId,
    suppress,
    isCompaction,
    agentStarted,
    runAfterTurn,
  });
  activeTurn = turn;
  lastResumedInputReceiptId = null;
  try {
    // A thread restarted without new messages tells the agent where it is in
    // its next turn, instead of a turn of its own the agent would answer.
    const prompt = !turn.suppress && pendingThreadPreamble
      ? [{ type: "text", text: pendingThreadPreamble }, ...blocks]
      : blocks;
    if (!turn.suppress) pendingThreadPreamble = "";
    markTurn(THREAD_ACTIVITY_FILE, true, "completed", { agentStarted: turn.agentStarted });
    if (!ROUTER_ROOT && source?.reminderAssignment) {
      activeReminderContext = {
        ...reminderEventContext(source.reminderAssignment, turn.id),
        interaction_id: source.id,
        source_message_id: source.id,
        initiator_id: source.author.id,
      };
      await reminderAdapter.writeActiveContext(activeReminderContext).catch(() => {});
      if (pendingInputNeededResumeTurnId) {
        const resumedFrom = pendingInputNeededResumeTurnId;
        pendingInputNeededResumeTurnId = null;
        await reminderAdapter.emitEvent("work_resumed", activeReminderContext, {
          source_message_id: source.id,
          resumed_from_turn_id: resumedFrom,
        }).catch(() => {});
      }
    } else {
      activeReminderContext = null;
      await reminderAdapter.clearActiveContext().catch(() => {});
    }
    if (!turn.suppress) void startTyping(turn.channelId).catch(() => {});
    if (ROUTER_ROOT && !turn.suppress) {
      await activateDiscordChannelScope(channelScopeToken);
    }
    // A /clear or stop that began while this turn was setting up has
    // already sent its cancel, so the prompt never starts.
    if (bridgeStopping || sessionResetting || !sessionId) {
      await finalizeTurn(turn, "interrupted", null);
      return;
    }
    const handle = { seq: 0, msg: source, blocks: prompt, channelId: turn.channelId };
    turn.currentPrompt = handle;
    turn.promptSent = true;
    sendPromptRequest(turn, handle, prompt);
  } catch (error) {
    await finalizeTurn(turn, "failed", error.message || String(error));
  }
}

async function enqueueUserMessage(blocks, msg, channelId, seq, channelScopeToken = null) {
  const item = { blocks, msg, channelId, seq, channelScopeToken, dequeued: false };
  insertMessageBySeq(item);
  if (msg && !msg.synthetic) {
    await discordTransport.react(msg, "⏳").catch(() => {});
    if (item.dequeued) discordTransport.removeOwnReaction(msg, "⏳").catch(() => {});
  }
  if (canPrompt()) await processQueue();
}

async function steerActiveTurn(turn, blocks, msg, channelId, seq) {
  if (!canSteer() || activeTurn !== turn) {
    await enqueueUserMessage(blocks, msg, channelId, seq);
    return;
  }
  let confirmResolve;
  let confirmReject;
  const confirmed = new Promise((resolve, reject) => {
    confirmResolve = resolve;
    confirmReject = reject;
  });
  const candidate = { seq, msg, blocks, channelId, confirmResolve, confirmReject };
  turn.candidateSteer = candidate;
  sendPromptRequest(turn, candidate, blocks);

  let fallbackPromise = null;
  const settled = confirmed.then(
    () => ({ ok: true }),
    (error) => {
      if (!fallbackPromise) {
        console.log(`[steer] Failed (${error.message || error}), queuing instead`);
        fallbackPromise = enqueueFallback(candidate);
      }
      return fallbackPromise.then(() => ({ ok: false, error }));
    },
  );

  let timer;
  const outcome = await Promise.race([
    settled,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), STEER_CONFIRM_TIMEOUT_MS);
      timer?.unref?.();
    }),
  ]);
  clearTimeout(timer);

  if (outcome.timedOut) {
    console.log(`[steer] Handoff confirmation timed out after ${STEER_CONFIRM_TIMEOUT_MS} ms; continuing without blocking ingress`);
    return;
  }
  if (!outcome.ok) return;
  await turn.contextChain;
  console.log(`[steer] Injected into active turn ${turn.id}`);
}

async function afterTurn() {
  // A /clear or a stop takes over from here.
  if (bridgeStopping || sessionResetting || !sessionId) return;
  if (pendingCompactionChannelId && !activeTurn && !(pendingCompactionAuto && bridgePaused)) {
    const channelId = pendingCompactionChannelId;
    const autoInfo = pendingCompactionAuto;
    pendingCompactionChannelId = null;
    pendingCompactionAuto = null;
    await startCompaction(channelId, autoInfo);
    return;
  }
  await processQueue();
}

// Queued owner/guest messages (from /pause, compaction, or a rejected steer)
// go into one turn, in arrival order; it answers the owner's latest queued
// message. An Agent Message is never batched with other queued input and runs
// as a prompt of its own.
async function processQueue() {
  if (!canPrompt()) return;
  if (messageQueue.length > 0) {
    messageQueue = messageQueue.filter((item) => {
      if (item.agentMessage && isExpiredAgentRequest(item.agentMessage)) {
        console.log(`[agent-message] Dropping expired held request ${item.agentMessage.request_id}`);
        return false;
      }
      return true;
    });
  }
  if (messageQueue.length === 0) return;
  if (messageQueue[0].agentMessage) {
    const item = messageQueue.shift();
    item.dequeued = true;
    await startTurn(item.blocks, item.channelId, null, { agentStarted: true });
    return;
  }
  // Root messages can arrive from different channels or authors, each with its
  // own signed channel scope token, so root runs one queued message per turn.
  if (ROUTER_ROOT) {
    const item = messageQueue.shift();
    item.dequeued = true;
    if (item.msg && !item.msg.synthetic) discordTransport.removeOwnReaction(item.msg, "⏳").catch(() => {});
    await startTurn(item.blocks, item.channelId, null, { channelScopeToken: item.channelScopeToken });
    return;
  }
  const queued = [];
  while (messageQueue.length > 0 && !messageQueue[0].agentMessage) {
    const item = messageQueue.shift();
    item.dequeued = true;
    queued.push(item);
  }
  for (const item of queued) {
    if (item.msg && !item.msg.synthetic) discordTransport.removeOwnReaction(item.msg, "⏳").catch(() => {});
  }
  const blocks = queued.length === 1
    ? queued[0].blocks
    : queued.flatMap((item, index) => [
      { type: "text", text: `[Queued message ${index + 1} of ${queued.length}]` },
      ...item.blocks,
    ]);
  const source = queued.map((item) => item.msg).filter((msg) => msg?.reminderAssignment).at(-1) || null;
  await startTurn(blocks, queued.at(-1).channelId, source);
}

async function routeInput(blocks, msg, channelId, channelScopeToken = null) {
  if (bridgeStopping) return;
  const seq = ++nextInputSeq;
  if (canSteer()) {
    await steerActiveTurn(activeTurn, blocks, msg, channelId, seq);
    return;
  }
  if (!canPrompt() || messageQueue.length > 0) {
    await enqueueUserMessage(blocks, msg, channelId, seq, channelScopeToken);
    return;
  }
  await startTurn(blocks, channelId, msg, { channelScopeToken });
}

async function startCompaction(channelId, autoInfo = null) {
  // The turn is claimed before the notice posts, so a message arriving
  // meanwhile queues instead of starting a second prompt or steering.
  const turn = createTurn({
    channelId: projectChannelId,
    suppress: true,
    isCompaction: true,
    agentStarted: Boolean(autoInfo),
    runAfterTurn: false,
  });
  activeTurn = turn;
  const targetSessionId = sessionId;
  const startNotice = autoInfo
    ? (autoInfo.thresholdPct
      ? `Auto-compaction started (context at ${autoInfo.pct}% · ${formatTokens(autoInfo.used)} tokens, threshold ${autoInfo.thresholdPct}%).`
      : `Auto-compaction started (context at ${formatTokens(autoInfo.used)} tokens, threshold ${formatTokens(autoInfo.threshold)}).`)
    : "Compaction started.";
  await sendToDiscord(startNotice, channelId).catch(() => {});
  if (bridgeStopping || sessionResetting || !sessionId || sessionId !== targetSessionId) {
    if (activeTurn === turn) activeTurn = null;
    turn.doneResolve("interrupted");
    if (!bridgeStopping && !sessionResetting && sessionId && sessionId !== targetSessionId) void afterTurn();
    return;
  }
  await startTurn([{ type: "text", text: "/compact" }], projectChannelId, null, { existingTurn: turn });
  const outcome = await turn.donePromise;
  if (bridgeStopping || sessionResetting || !sessionId || sessionId !== targetSessionId || outcome === "interrupted") return;
  if (outcome === "completed") {
    autoCompactCooldownTurns = 0;
    autoCompactJustSucceeded = Boolean(autoInfo);
  } else if (autoInfo) {
    autoCompactCooldownTurns = 3;
    autoCompactJustSucceeded = false;
  }
  const doneNotice = autoInfo
    ? (outcome === "completed" ? "Auto-compaction complete." : "**Error:** Auto-compaction failed.")
    : (outcome === "completed" ? "Compaction complete." : "**Error:** Compaction failed.");
  await sendToDiscord(doneNotice, projectChannelId).catch(() => {});
  await afterTurn();
}

// Cancels the running prompt and waits for it to end. A prompt that ignores
// the cancel fails the caller: the session cannot take another prompt.
const CANCEL_TIMEOUT_MS = Number(process.env.GEMINI_CANCEL_TIMEOUT_MS) || 15000;
async function cancelActiveTurn() {
  const turn = activeTurn;
  if (!turn || !sessionId) return;
  if (turn.promptSent) acp.notify("session/cancel", { sessionId });
  let timer;
  const stopped = await Promise.race([
    turn.donePromise.then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), CANCEL_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (!stopped) throw new Error(`the running turn did not stop within ${Math.round(CANCEL_TIMEOUT_MS / 1000)} s of a cancel`);
}

// ---- input ---------------------------------------------------------------

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".js", ".ts", ".py", ".sh", ".yml", ".yaml",
  ".toml", ".cfg", ".ini", ".csv", ".xml", ".html", ".css", ".sql",
  ".rs", ".go", ".java", ".c", ".cpp", ".h", ".rb", ".php", ".swift",
  ".kt", ".scala", ".r", ".lua", ".pl", ".ex", ".exs", ".hs", ".ml",
  ".env", ".log", ".diff", ".patch", ".jsx", ".tsx", ".vue", ".svelte",
]);
const AUDIO_EXTENSIONS = new Set([".aac", ".flac", ".m4a", ".mp3", ".oga", ".ogg", ".opus", ".wav", ".weba"]);

const extension = (att) => (att.name?.includes(".") ? `.${att.name.split(".").pop().toLowerCase()}` : "");
const isTextFile = (att) => att.contentType?.startsWith("text/") || att.contentType === "application/json" || TEXT_EXTENSIONS.has(extension(att));
const isAudioFile = (att) => att.contentType?.startsWith("audio/") || AUDIO_EXTENSIONS.has(extension(att));

async function fetchBuffer(url) {
  const response = await fetch(url);
  if (!response.ok) return null;
  return { data: Buffer.from(await response.arrayBuffer()), type: response.headers.get("content-type") };
}

async function saveAttachment(url, filename) {
  const fetched = await fetchBuffer(url);
  if (!fetched) return null;
  const dir = path.join(PROJECT_DIR, ".discord-attachments");
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
  await writeFile(filePath, fetched.data);
  return filePath;
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const resolved = WIN32 && command === "whisper" ? resolveCommand("whisper") : command;
    const child = spawn(resolved, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`))));
  });
}

async function transcribeAudio(att) {
  const fetched = await fetchBuffer(att.url);
  if (!fetched) return null;
  const dir = await mkdtemp(path.join(os.tmpdir(), "gemini-bridge-audio-"));
  try {
    const filePath = path.join(dir, (att.name || "audio").replace(/[^a-zA-Z0-9._-]/g, "_") || "audio");
    await writeFile(filePath, fetched.data);
    const outputDir = path.join(dir, "out");
    await mkdir(outputDir, { recursive: true });
    const args = [filePath, "--model", AUDIO_TRANSCRIPTION_MODEL, "--output_format", "txt", "--output_dir", outputDir];
    if (AUDIO_TRANSCRIPTION_LANGUAGE) args.push("--language", AUDIO_TRANSCRIPTION_LANGUAGE);
    await runCommand(AUDIO_TRANSCRIPTION_COMMAND, args);
    return (await readFile(path.join(outputDir, `${path.parse(filePath).name}.txt`), "utf8")).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A Discord message as ACP content blocks.
async function buildBlocks(msg, text) {
  const blocks = text ? [{ type: "text", text }] : [];
  for (const delivered of msg.attachments || []) {
    const att = { ...delivered, url: await discordTransport.attachmentUrl(msg, delivered) };
    try {
      if (att.contentType?.startsWith("image/") && agentCapabilities.promptCapabilities?.image !== false) {
        const fetched = await fetchBuffer(att.url);
        if (fetched) blocks.push({ type: "image", mimeType: att.contentType, data: fetched.data.toString("base64") });
      } else if (AUDIO_TRANSCRIPTION_ENABLED && isAudioFile(att)) {
        let transcript = null;
        let reason = "";
        try {
          transcript = await transcribeAudio(att);
        } catch (error) {
          reason = ` (${error.message || error})`;
        }
        blocks.push({ type: "text", text: transcript
          ? `--- Audio transcription: ${att.name} ---\n${transcript}\n--- End audio transcription ---`
          : `[Audio attachment could not be transcribed: ${att.name}${reason}]` });
      } else if (isTextFile(att)) {
        const fetched = await fetchBuffer(att.url);
        if (fetched) blocks.push({ type: "text", text: `--- File: ${att.name} ---\n${fetched.data.toString("utf8")}\n--- End of ${att.name} ---` });
      } else {
        const filePath = await saveAttachment(att.url, att.name || "attachment");
        if (filePath) {
          blocks.push({ type: "text", text: `[Attachment saved to: ${filePath}] (filename: ${att.name}, type: ${att.contentType || "unknown"}, size: ${att.size} bytes)` });
        }
      }
    } catch (error) {
      blocks.push({ type: "text", text: `[Attachment ${att.name} could not be read: ${error.message || error}]` });
    }
  }
  return blocks;
}

// ---- commands ------------------------------------------------------------

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

async function findCurrentProject() {
  const registry = JSON.parse(await readFile(REGISTRY_PATH, "utf8"));
  const project = registry.projects?.[ROUTER_PROJECT];
  if (project?.type !== "gemini" || project.channel_id !== projectChannelId) {
    throw new Error(`No gemini project ${ROUTER_PROJECT} in registry.json matches channel ${projectChannelId}`);
  }
  return { projectName: ROUTER_PROJECT, screenName: project.screen_name };
}

// Windows: `ccdm restart-session`, as a helper outside this session that waits for
// this process to exit, as the Codex bridge restarts.
async function scheduleRestart(projectName, screenName) {
  if (WIN32) {
    const { pid, startedAt } = processIdentity();
    return scheduleProjectRestart(projectName, { afterPid: pid, afterStartedAt: startedAt });
  }
  const logPath = path.join(os.tmpdir(), `ccdm-restart-${projectName.replace(/[^a-zA-Z0-9._-]/g, "_")}.log`);
  const command = [
    // The launcher refuses while this bridge or its agy still runs.
    `while kill -0 ${process.pid} 2>/dev/null${agyProcess?.pid ? ` || kill -0 ${agyProcess.pid} 2>/dev/null` : ""}; do sleep 1; done`,
    `tmux kill-session -t ${shellQuote(`=${screenName}`)} 2>/dev/null || true`,
    `cd ${shellQuote(ROOT_DIR)} && ./scripts/start-gemini-session.sh ${shellQuote(projectName)} >> ${shellQuote(logPath)} 2>&1`,
  ].join("; ");
  const restartEnv = { ...process.env };
  delete restartEnv.GEMINI_AUTO_COMPACT_PCT;
  delete restartEnv.GEMINI_AUTO_COMPACT_TOKENS;
  spawn("/bin/sh", ["-c", command], { detached: true, env: restartEnv, stdio: "ignore" }).unref();
  return logPath;
}

async function noteManagementCommand(msg, channelId) {
  if (ROUTER_ROOT) return;
  const assignment = await reminderAssignmentFor(channelId).catch(() => null);
  if (assignment && msg.author.id === assignment.owner_id) {
    await reminderAdapter.emitEvent("owner_activity", reminderEventContext(assignment), {
      actor_id: msg.author.id, source_message_id: msg.id, activity_kind: "management-command",
    }).catch(() => {});
  }
}

async function clearSession(channelId) {
  if (sessionResetting) {
    await sendToDiscord("A /clear is already running.", channelId).catch(() => {});
    return;
  }
  sessionResetting = true;
  const dropped = [];
  const kept = [];
  for (const item of messageQueue) {
    if (item.agentMessage) kept.push(item);
    else dropped.push(item);
  }
  messageQueue = kept;
  for (const item of dropped) {
    item.dequeued = true;
    if (item.msg && !item.msg.synthetic) discordTransport.removeOwnReaction(item.msg, "⏳").catch(() => {});
  }
  pendingCompactionChannelId = null;
  pendingCompactionAuto = null;
  autoCompactCooldownTurns = 0;
  autoCompactJustSucceeded = false;
  lastResumedInputReceiptId = null;
  try {
    await cancelActiveTurn();
    await recordSessionTermination();
    sessionTerminationPromise = null;
    const previous = sessionId;
    sessionId = null;
    pendingInputNeededResumeTurnId = null;
    pendingThreadPreamble = threadPreamble;
    discordTransport.setContextPct(0);
    await openSession();
    console.log(`New Gemini session after /clear: ${sessionId} (was ${previous})`);
    await sendToDiscord("Conversation cleared — fresh session started.", channelId);
  } catch (error) {
    await sendToDiscord(`**Error:** Failed to clear — ${error.message || error}. The session is stopping; restart it.`, channelId).catch(() => {});
    await exitAfterRuntimeLoss(`Gemini session reset failed: ${error.message || error}`);
    return;
  } finally {
    sessionResetting = false;
  }
  void afterTurn();
}

async function handleCommand(msg, text, channelId) {
  await noteManagementCommand(msg, channelId);
  switch (text) {
    case "/pause":
      setBridgePaused(true);
      await discordTransport.react(msg, "⏸️").catch(() => {});
      await sendToDiscord("Bridge paused. New messages will be queued.", channelId);
      return;
    case "/unpause":
      setBridgePaused(false);
      await discordTransport.react(msg, "▶️").catch(() => {});
      await sendToDiscord("Bridge unpaused.", channelId);
      void afterTurn();
      return;
    case "/compact":
      await discordTransport.react(msg, "🔄").catch(() => {});
      if (sessionResetting || !sessionId) {
        await sendToDiscord("Compaction skipped: the conversation is being cleared.", channelId);
      } else if (activeTurn?.isCompaction) {
        await sendToDiscord("Compaction is already running.", channelId);
      } else if (activeTurn) {
        pendingCompactionChannelId = channelId;
        pendingCompactionAuto = null;
        await sendToDiscord("Compaction queued.", channelId);
      } else {
        pendingCompactionChannelId = null;
        pendingCompactionAuto = null;
        // Not awaited: later messages are handled (and queued) meanwhile.
        void startCompaction(channelId);
      }
      return;
    case "/clear":
      await discordTransport.react(msg, "🔄").catch(() => {});
      await clearSession(channelId);
      return;
    case "/restart":
      await discordTransport.react(msg, "🔄").catch(() => {});
      try {
        if (ROUTER_ROOT) {
          const { pid, startedAt } = processIdentity();
          const logPath = await scheduleRootRestart(CHANNEL_ID, {
            provider: "gemini",
            afterPid: pid,
            afterStartedAt: startedAt,
          });
          await sendToDiscord("Restarting root session — fresh session coming up.", channelId);
          console.log(`Root Gemini restart scheduled; log: ${logPath}`);
          await shutdown(0);
          return;
        }
        const { projectName, screenName } = await findCurrentProject();
        const logPath = await scheduleRestart(projectName, screenName);
        await sendToDiscord("Restarting session — fresh session coming up.", channelId);
        console.log(`Restart scheduled for '${projectName}' (${screenName}); log: ${logPath}`);
        await shutdown(0);
      } catch (error) {
        await sendToDiscord(`**Error:** Failed to restart — ${error.message || error}`, channelId);
      }
      return;
    default:
      break;
  }
}

const COMMANDS = new Set(["/pause", "/unpause", "/compact", "/clear", "/restart"]);

// ---- Discord input -------------------------------------------------------

// Discord events are handled one at a time, in arrival order: a slow one (a
// voice note being transcribed) never lets a later message overtake it.
let ingress = Promise.resolve();
const inOrder = (handler) => (event) => {
  const run = ingress.then(() => handler(event));
  ingress = run.catch((error) => console.error("Discord event failed:", error));
  return run;
};

async function onDiscordMessage(msg) {
  if (bridgeStopping || msg.author.bot || (!ROUTER_ROOT && msg.channel.id !== projectChannelId)) return;
  const channelId = msg.channel.id;
  const text = stripThisBotMention((msg.content || "").trim());
  const bridgeSlashCommand = !ROUTER_ROOT || channelId === CHANNEL_ID;
  // Root answers `/model` itself; the Thread Supervisor answers it for projects.
  if (ROUTER_ROOT && modelInfo.isModelCommand(text)) {
    const current = (category) => configOption(category)?.currentValue;
    await sendToDiscord(modelInfo.describe({
      provider: PROVIDER,
      home: AGY_HOME || REAL_HOME,
      model: current("model") || GEMINI_MODEL,
      effort: current("thought_level") || GEMINI_EFFORT,
      registry: modelInfo.readRegistry(REGISTRY_PATH),
    }), channelId);
    return;
  }
  if (text === "/close") {
    const assignment = await reminderAssignmentFor(channelId).catch(() => null);
    if (assignment && msg.author.id === assignment.owner_id) {
      await reminderAdapter.emitEvent("close_requested", reminderEventContext(assignment), {
        actor_id: msg.author.id, source_message_id: msg.id, command: "/close",
      }).catch(() => {});
    }
    return;
  }
  if (bridgeSlashCommand && COMMANDS.has(text)) {
    console.log(`[discord] ${text} requested`);
    await handleCommand(msg, text, channelId);
    return;
  }
  const channelScopeToken = ROUTER_ROOT ? createDiscordChannelScopeToken(msg) : null;
  const promptText = ROUTER_ROOT ? rootRoutingContext(msg, text, channelScopeToken) : text;
  const blocks = await buildBlocks(msg, promptText);
  if (blocks.length === 0) return;
  if (!ROUTER_ROOT) {
    const assignment = await reminderAssignmentFor(channelId).catch(() => null);
    if (assignment && msg.author.id === assignment.owner_id) {
      msg.reminderAssignment = assignment;
      lastOwnerInteraction = { id: msg.id, assignment_generation: assignment.assignment_generation };
      await reminderAdapter.emitEvent("owner_activity", reminderEventContext(assignment), {
        actor_id: msg.author.id, source_message_id: msg.id,
        activity_kind: msg.attachments.length > 0 && !text ? "attachment" : "message",
      }).catch(() => {});
    }
  }
  console.log(`[discord] ${msg.author.username}: ${text || "(attachment)"} [${blocks.length} part(s)]`);
  await routeInput(blocks, msg, channelId, channelScopeToken);
}

async function onDiscordReaction(event) {
  if (bridgeStopping || event.user.bot || (!ROUTER_ROOT && event.channelId !== projectChannelId)) return;
  let reaction;
  try {
    reaction = await event.load();
  } catch (error) {
    console.log(`[discord] Failed to fetch reaction context: ${error.message || error}`);
    return;
  }
  const { user } = reaction;
  let assignment = null;
  if (!ROUTER_ROOT) {
    assignment = await reminderAssignmentFor(event.channelId).catch(() => null);
    if (assignment && user.id === assignment.owner_id) {
      await reminderAdapter.emitEvent("owner_activity", reminderEventContext(assignment), {
        actor_id: user.id, source_message_id: reaction.message.id, activity_kind: "reaction",
        reaction_emoji: String(reaction.emoji.id || reaction.emoji.name || "") || undefined,
      }).catch(() => {});
    }
    if (await reminderAdapter.isRecordedReminderMessage(reaction.message.id)) return;
  }
  if (!reaction.emoji?.name || !(await discordTransport.isOwnMessage(reaction.message))) return;
  const excerptSource = reaction.message.content.trim().replace(/\s+/g, " ");
  const excerpt = excerptSource.length > 80 ? `${excerptSource.slice(0, 77)}...` : excerptSource;
  const reactionText = `User ${user.globalName || user.username || user.id} reacted ${reaction.emoji.name} to your message${excerpt ? `: "${excerpt}"` : ""} (message ID: ${reaction.message.id}).`;
  let channelScopeToken = null;
  let text = reactionText;
  if (ROUTER_ROOT) {
    const syntheticMsg = {
      id: reaction.message.id,
      channel: { id: event.channelId, name: reaction.message.channel?.name || event.channelId },
      author: { id: user.id, username: user.globalName || user.username || user.id },
    };
    channelScopeToken = createDiscordChannelScopeToken(syntheticMsg);
    text = rootRoutingContext(syntheticMsg, reactionText, channelScopeToken);
  }
  const source = !ROUTER_ROOT && assignment && user.id === assignment.owner_id &&
    lastOwnerInteraction?.assignment_generation === assignment.assignment_generation
    ? { id: lastOwnerInteraction.id, author: user, reminderAssignment: assignment, synthetic: true }
    : null;
  console.log(`[discord] ${user.username}: ${reaction.emoji.name} on ${reaction.message.id}`);
  await routeInput([{ type: "text", text }], source, event.channelId, channelScopeToken);
}

// The Router moved this project's channel: later messages come from there,
// and queued work follows.
function applyProjectScope(scope) {
  if (THREAD_MODE || !scope?.channel_id || scope.channel_id === projectChannelId) return;
  const previous = projectChannelId;
  projectChannelId = scope.channel_id;
  if (activeTurn?.channelId === previous) activeTurn.channelId = projectChannelId;
  if (activeTurn?.currentPrompt?.channelId === previous) activeTurn.currentPrompt.channelId = projectChannelId;
  if (activeTurn?.candidateSteer?.channelId === previous) activeTurn.candidateSteer.channelId = projectChannelId;
  if (pendingCompactionChannelId === previous) pendingCompactionChannelId = projectChannelId;
  for (const queued of messageQueue) if (queued.channelId === previous) queued.channelId = projectChannelId;
  console.log(`Router moved this session to channel ${projectChannelId}`);
}

// ---- thread bootstrap ----------------------------------------------------

async function awaitThreadBootstrap() {
  const file = process.env.CCDM_THREAD_BOOTSTRAP_FILE;
  const timeoutS = Number(process.env.CCDM_THREAD_BOOT_TIMEOUT_S);
  const deadline = Date.now() + (Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS : 120) * 1000;
  while (file && Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch { /* not written yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  console.error("No thread bootstrap arrived; handling live events without it");
  return null;
}

function threadBootstrapText(bootstrap) {
  const messages = Array.isArray(bootstrap.messages) ? bootstrap.messages : [];
  const parts = [String(bootstrap.preamble || "")];
  if (bootstrap.starter) parts.push(`The thread was started from this message:\n${bootstrap.starter}`);
  if (messages.length) {
    parts.push(["Messages sent in the thread so far:", ...messages.map((message) => {
      const attachments = message.attachments?.length
        ? ` [${message.attachments.length} attachment(s): ${message.attachments.map((att) => att.name).join(", ")}; download_attachment with message_id ${message.message_id}]`
        : "";
      return `[${message.ts}] ${message.author?.name ?? message.author?.id}: ${message.content}${attachments}`;
    })].join("\n"));
  }
  return parts.filter(Boolean).join("\n\n");
}

let heldThreadEvents = THREAD_MODE ? [] : null;
let threadPreamble = "";
const holdUntilBootstrap = (kind, handler) => async (event) => {
  if (heldThreadEvents) heldThreadEvents.push([kind, handler, event]);
  else await handler(event);
};

async function startThreadConversation() {
  const bootstrap = await awaitThreadBootstrap();
  if (bootstrap) {
    const assignment = await reminderAssignmentFor(DISCORD_THREAD_ID).catch(() => null);
    const asked = (Array.isArray(bootstrap.messages) ? bootstrap.messages : [])
      .findLast((message) => assignment && message.author?.id === assignment.owner_id);
    const source = asked
      ? { id: asked.message_id, author: { id: asked.author.id }, reminderAssignment: assignment, synthetic: true }
      : null;
    if (source) lastOwnerInteraction = { id: source.id, assignment_generation: assignment.assignment_generation };
    threadPreamble = String(bootstrap.preamble || "");
    const hasInput = Boolean(bootstrap.starter) || (Array.isArray(bootstrap.messages) && bootstrap.messages.length > 0);
    if (hasInput) {
      await startTurn([{ type: "text", text: threadBootstrapText(bootstrap) }], projectChannelId, source);
    } else {
      // A restart (/restart, /clear, /config) brings no message to answer:
      // the preamble rides along with the next one instead.
      pendingThreadPreamble = threadPreamble;
    }
  }
  const included = new Set(bootstrap?.included_message_ids ?? []);
  // Events that arrive while the held ones drain join the end of the line.
  while (heldThreadEvents.length) {
    const [kind, handler, event] = heldThreadEvents.shift();
    if (kind === "message" && included.has(event.id)) continue;
    await handler(event);
  }
  heldThreadEvents = null;
}

// ---- lifecycle -----------------------------------------------------------

// The launcher reads the startup outcome once; a later failure never
// overwrites a reported success.
let launchReported = false;
function reportLaunchReady(outcome) {
  if (!LAUNCH_READY_FILE || launchReported) return;
  launchReported = true;
  try {
    const tmp = `${LAUNCH_READY_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(outcome)}\n`, { mode: 0o600 });
    renameSync(tmp, LAUNCH_READY_FILE);
  } catch (error) {
    console.error(`Launch outcome not recorded: ${error.message || error}`);
  }
}

let stopping = false;
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  bridgeStopping = true;
  console.log("Shutting down...");
  stopTyping();
  await activeTurn?.contextChain.catch(() => {});
  await recordSessionTermination();
  await reminderAdapter.clearActiveContext().catch(() => {});
  cleanupDiscordChannelScopeSync();
  discordTransport.destroy();
  await stopAgy();
  process.exit(code);
}

// agy gets a moment to close its conversation and MCP servers; one that
// lingers is killed, so a relaunch never finds it still running.
async function stopAgy(graceMs = 5000) {
  const child = agyProcess;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  if (WIN32) {
    // No SIGTERM on Windows: closing its stdin ends agy's ACP server, and a tree
    // kill takes down whatever is left, its MCP servers included.
    child.stdin?.end();
    let timer;
    const done = await Promise.race([exited.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), graceMs); })]);
    clearTimeout(timer);
    if (!done) {
      await killTree(child);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
    return;
  }
  child.kill("SIGTERM");
  let timer;
  const done = await Promise.race([exited.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), graceMs); })]);
  clearTimeout(timer);
  if (!done) {
    child.kill("SIGKILL");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
  }
}

async function onAgentMessage(event) {
  if (bridgeStopping) return;
  if (isExpiredAgentRequest(event)) {
    console.log(`[agent-message] Dropping expired request ${event.request_id}`);
    return;
  }
  const blocks = [{ type: "text", text: formatAgentMessageTurn(event) }];
  if (!canPrompt() || messageQueue.length > 0) {
    messageQueue.push({ blocks, msg: null, channelId: projectChannelId, agentMessage: event, seq: ++nextInputSeq, dequeued: false });
    console.log(`[agent-message] Queued ${event.kind} ${event.request_id}`);
    if (canPrompt()) await processQueue();
    return;
  }
  await startTurn(blocks, projectChannelId, null, { agentStarted: true });
}

async function connectDiscord() {
  if (!ROUTER_ROOT) {
    discordTransport.onScopeChange(applyProjectScope);
    const deliverAgentMessage = holdUntilBootstrap("agent_message", inOrder(onAgentMessage));
    discordTransport.onAgentMessage(createAgentDeliveryHandler({
      shouldIgnore: () => bridgeStopping,
      ack: (deliveryId) => discordTransport.ackAgentMessage(deliveryId),
      deliver: deliverAgentMessage,
      onError: (message) => console.error(`[agent-message] ${message}`),
    }));
  }
  discordTransport.onMessage(holdUntilBootstrap("message", inOrder(onDiscordMessage)));
  discordTransport.onReaction(holdUntilBootstrap("reaction", inOrder(onDiscordReaction)));
  const { userTag, scope } = await discordTransport.connect();
  console.log(`Discord connected as ${userTag}`);
  if (!ROUTER_ROOT && !THREAD_MODE && scope?.channel_id) applyProjectScope(scope);
  const channel = await discordTransport.fetchChannel(projectChannelId);
  if (!channel) throw new Error("Discord channel unavailable");
  console.log(`Listening in #${channel.name}`);
  if (ROUTER_ROOT) {
    const registry = JSON.parse(await readFile(REGISTRY_PATH, "utf8"));
    const rootChannels = (registry.root_channels || []).map(String);
    if (!rootChannels.includes(CHANNEL_ID)) {
      throw new Error(`Primary root channel ${CHANNEL_ID} is not in root_channels in ${REGISTRY_PATH}`);
    }
    console.log(`Root routing active for ${rootChannels.length} configured channel(s)`);
  }
}

async function main() {
  await initializeDiscordChannelScope();
  await reminderAdapter.clearActiveContext().catch(() => {});
  await reminderAdapter.drainOutbox();
  startAgy();
  await initializeAgy();
  await openSession(RESUME_SESSION_ID);
  try {
    await connectDiscord();
  } catch (error) {
    reportLaunchReady({ ok: false, error: `Router hello failed: ${error.code || error.message}` });
    throw error;
  }
  reportLaunchReady({ ok: true, scope: { channel_id: projectChannelId }, provider_conversation_id: sessionId });
  console.log("Gemini-Discord bridge running");
  if (THREAD_MODE) startThreadConversation().catch((error) => console.error("Thread bootstrap failed:", error));
}

// A stop during startup still takes agy down and records the session's end.
// Windows has no SIGTERM to send, so a launcher stops the bridge by closing its
// stdin. NUL, or no stdin at all, reads as EOF at once and is no request.
onShutdown(() => void shutdown(0), { stdinEof: WIN32 && stdinIsPipe() });

// Node reports a Windows named pipe as neither FIFO nor file, so fs.fstat cannot tell.
function stdinIsPipe() {
  return process.stdin instanceof net.Socket && !process.stdin.isTTY;
}

main().catch((error) => {
  console.error("Fatal:", error);
  reportLaunchReady({ ok: false, error: String(error.message || error) });
  bridgeStopping = true;
  process.exit(1);
});
