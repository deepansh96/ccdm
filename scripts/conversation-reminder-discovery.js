"use strict";

// History discovery transport. The service chooses every bounded request and
// owns eligibility; this module only reads Discord with the root observation
// credentials and reduces each message to an identity, timestamp, and kind.
// Message text is used for command classification and never leaves this process.
const { extractMessageText, isAgentMessageRecord } = require("./router/agent-messages/record-format.js");

// Fixed CCDM management acknowledgments are command output, not answers.
const COMMAND_OUTPUTS = new Set([
  "Bridge paused. New messages will be queued.",
  "Bridge unpaused.",
  "Auto-compaction complete.",
  "**Error:** Auto-compaction failed.",
  "Compaction started.",
  "Compaction complete.",
  "**Error:** Compaction failed.",
  "Compaction queued.",
  "Compaction is already running.",
  "Conversation cleared — fresh thread started.",
  "Restarting session — fresh thread coming up.",
  "Restarting root session — fresh thread coming up.",
]);
const COMMAND_OUTPUT_PATTERNS = [
  /^\*\*Error:\*\* Failed to (clear|restart|compact|send message to Codex)\b/,
  /^Auto-compaction started \([^)\r\n]+\)\.$/,
  /^Compaction skipped: [^\r\n]+$/,
];
const MANAGEMENT_COMMANDS = new Set(["/compact", "/clear", "/pause", "/unpause", "/restart"]);
const THREAD_PARK_COMMAND = /^\/park(?:\s|$)/;
const THREAD_PARK_NOTICE = "Parked this thread; send a message here to resume.";
const USER_MESSAGE_TYPES = new Set([0, 19]);

function mentions(content, id) {
  return Boolean(id) && [`<@${id}>`, `<@!${id}>`].some(value => content.includes(value));
}

// A project's agent speaks only through its own Router webhook.
function agentReply(message, found) {
  return Boolean(found.webhook_id) && String(message.webhook_id ?? "") === String(found.webhook_id);
}

function classify(message, found, rootUserId, isClose, isThread = false) {
  const author = String(message.author?.id || "");
  const rawContent = extractMessageText(message);
  const content = rawContent.trim();
  let kind = "other";
  if (message.type !== undefined && !USER_MESSAGE_TYPES.has(message.type)) {
    kind = "other";
  } else if (author === found.owner_id) {
    if (isClose(content, found.bot_app_id, rootUserId)
      || (isThread && !mentions(content, rootUserId) && THREAD_PARK_COMMAND.test(content))) kind = "owner-close";
    else if (MANAGEMENT_COMMANDS.has(content) || mentions(content, rootUserId)) kind = "owner-command";
    else if (content || message.attachments?.length) kind = "owner-message";
  } else if (agentReply(message, found)) {
    kind = isAgentMessageRecord(rawContent) ? "other"
      : COMMAND_OUTPUTS.has(content) ||
        COMMAND_OUTPUT_PATTERNS.some(pattern => pattern.test(content))
        ? "command-output" : "bot";
  } else if (rootUserId && author === String(rootUserId) && !message.webhook_id && isThread && content === THREAD_PARK_NOTICE) {
    kind = "owner-close";
  } else if (rootUserId && author === String(rootUserId) && isAgentMessageRecord(rawContent)) {
    kind = "other";
  } else if (author && !message.author?.bot) {
    kind = "guest";
  }
  const reactions = (Array.isArray(message.reactions) ? message.reactions : [])
    .filter(reaction => Number(reaction?.count) - (reaction?.me ? 1 : 0) > 0 && reaction?.emoji?.name)
    .map(reaction => reaction.emoji.id ? `${reaction.emoji.name}:${reaction.emoji.id}` : reaction.emoji.name);
  return { id: message.id, at: message.timestamp, kind, reactions };
}

const API = "https://discord.com/api/v10";

// One Discord read: `{status, body}` on success, else the status (and any retry_after).
async function get(url, token) {
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: `Bot ${token}` }, signal: AbortSignal.timeout(10000) });
  } catch {
    return { status: 0 };
  }
  if (response.status === 429) {
    const body = await response.json().catch(() => ({}));
    const seconds = Number(body.retry_after ?? response.headers.get("Retry-After"));
    return { status: 429, ...(Number.isFinite(seconds) ? { retry_after: seconds } : {}) };
  }
  if (!response.ok) return { status: response.status };
  const body = await response.json().catch(() => null);
  return body === null ? { status: 0 } : { status: 200, body };
}

const listed = thread => ({ id: String(thread.id), archived: Boolean(thread.thread_metadata?.archived),
  archive_timestamp: thread.thread_metadata?.archive_timestamp ?? null });

// The channel's threads: on the first page its active ones, then one page of
// its public archived threads, newest archive first, before `request.before`.
async function listThreads(request, token) {
  const threads = [];
  if (!request.before && request.guild_id) {
    const active = await get(`${API}/guilds/${encodeURIComponent(request.guild_id)}/threads/active`, token);
    if (active.status !== 200) return active;
    if (!Array.isArray(active.body?.threads)) return { status: 0 };
    for (const thread of active.body.threads) {
      if (thread?.id && String(thread.parent_id ?? "") === String(request.channel_id)) threads.push(listed(thread));
    }
  }
  const params = new URLSearchParams({ limit: String(request.limit) });
  if (request.before) params.set("before", request.before);
  const archived = await get(`${API}/channels/${encodeURIComponent(request.channel_id)}/threads/archived/public?${params}`,
    token);
  if (archived.status !== 200) return archived;
  if (!Array.isArray(archived.body?.threads)) return { status: 0 };
  threads.push(...archived.body.threads.filter(thread => thread?.id).map(listed));
  return { status: 200, threads, has_more: archived.body.has_more === true };
}

async function read(request, found, token, rootUserId, isClose) {
  if (request.kind === "threads") return listThreads(request, token);
  // A thread's history is read in the thread itself.
  const base = `${API}/channels/${encodeURIComponent(request.target_id || request.channel_id)}/messages`;
  const params = new URLSearchParams({ limit: String(request.limit) });
  let url;
  if (request.kind === "reactions") {
    url = `${base}/${encodeURIComponent(request.message_id)}/reactions/${encodeURIComponent(request.emoji)}?${params}`;
  } else {
    if (request.before) params.set("before", request.before);
    if (request.after) params.set("after", request.after);
    url = `${base}?${params}`;
  }
  const { body, ...result } = await get(url, token);
  if (result.status !== 200) return result;
  if (!Array.isArray(body)) return { status: 0 };
  if (request.kind === "reactions") return { status: 200, users: body.map(user => String(user?.id ?? "")) };
  if (body.some(message => typeof message?.id !== "string" || typeof message?.timestamp !== "string")) {
    return { status: 0 };
  }
  const isThread = Boolean(request.target_id && String(request.target_id) !== String(request.channel_id));
  return { status: 200, messages: body.map(message => classify(message, found, rootUserId, isClose, isThread)) };
}

// One bounded pass: the service stops issuing requests once every channel has
// used its per-pass page and reaction budget, is backing off, or is resolved.
async function runPass({ service, assignment, rootToken, rootUserId, isClose }) {
  const checked = new Map();
  let token;
  for (;;) {
    const { request } = await service(["discovery-next"]);
    if (!request) return;
    // One check per channel and generation in a pass. assignment-changed can
    // land while a pass is running, and the service then asks for the new
    // generation in this same pass: an answer remembered for the old one would
    // refuse that request and hold its scan back for the denied-history wait.
    const key = `${request.channel_id}\0${request.assignment_generation}`;
    if (!checked.has(key)) checked.set(key, await assignment(request.channel_id));
    const found = checked.get(key);
    let result;
    if (!found || found.project !== request.project ||
        found.assignment_generation !== request.assignment_generation) {
      result = { status: 403, reason: "observation access, assignment, or adapter capability unavailable" };
    } else {
      token ||= await rootToken();
      result = await read(request, found, token, rootUserId, isClose);
    }
    await service(["discovery-result", "--payload", JSON.stringify({
      request_id: request.request_id, project: request.project,
      assignment_generation: request.assignment_generation, ...result,
    })]);
  }
}

module.exports = { classify, runPass };
