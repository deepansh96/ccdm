#!/usr/bin/env node

const { createWriteStream } = require("node:fs");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { ResolveError, resolveConversation } = require("./conversation-resolver.js");
const { extractMessageText } = require("./router/agent-messages/record-format.js");
const { expandHome } = require("./platform/paths.js");
const { privateTmpDir } = require("./platform/privacy.js");

const API_BASE = "https://discord.com/api/v10";
const MAX_MESSAGES = 10_000;

function usage() {
  throw new Error("Usage: export-discord-range.js <channel-id|thread-id|link|thread-name> <start-message-id> [end-message-id]");
}

function validateIds(channelId, startId, endId) {
  if (![channelId, startId].every((id) => /^\d+$/.test(id || ""))) usage();
  if (endId && !/^\d+$/.test(endId)) usage();
  if (endId && BigInt(startId) > BigInt(endId)) {
    throw new Error("Start message ID must not be after end message ID");
  }
}

// Operator-run exports read only the root token from root's Discord state
// directory; there are no per-project bot tokens.
async function rootToken() {
  const stateDir = expandHome(process.env.ROOT_DISCORD_STATE_DIR || "~/.claude/channels/discord");
  let contents;
  try {
    contents = await readFile(path.join(stateDir, ".env"), "utf8");
  } catch {
    throw new Error("Cannot read root Discord credentials; check ROOT_DISCORD_STATE_DIR");
  }
  const line = contents.split(/\r?\n/).find((entry) => entry.startsWith("DISCORD_BOT_TOKEN="));
  const token = line?.slice("DISCORD_BOT_TOKEN=".length).trim().replace(/^(["'])(.*)\1$/, "$2");
  if (!token || /\s/.test(token)) throw new Error("Root Discord state has no valid DISCORD_BOT_TOKEN");
  return token;
}

async function discordGet(token, endpoint) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(`${API_BASE}${endpoint}`, {
      headers: { Authorization: `Bot ${token}` },
    });
    if (response.ok) return response.json();

    const body = await response.text();
    if (response.status !== 429 || attempt === 4) {
      throw new Error(`Discord API ${response.status}: ${body}`);
    }
    let retryAfter = 1;
    try {
      retryAfter = Number(JSON.parse(body).retry_after || retryAfter);
    } catch {
      // Discord normally returns JSON for rate limits; use a short fallback delay.
    }
    await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
  }
}

// `get(route, query)` makes one Discord GET: this tool's own fetch by default,
// or the Router's rate-limited, deadline-bounded REST queue.
async function fetchMessages(get, channelId, startId, endId) {
  const messages = [
    await get(`/channels/${channelId}/messages/${startId}`),
  ];
  if (endId && startId !== endId) {
    messages.push(await get(`/channels/${channelId}/messages/${endId}`));
  }
  let before = endId;

  while (startId !== endId) {
    const page = await get(`/channels/${channelId}/messages`, before ? { before, limit: 100 } : { limit: 100 });
    if (!page.length) break;
    const inRange = page.filter(({ id }) =>
      BigInt(id) > BigInt(startId) && (!endId || BigInt(id) < BigInt(endId))
    );
    if (messages.length + inRange.length > MAX_MESSAGES) {
      throw new Error(`Message range exceeds the ${MAX_MESSAGES}-message export limit`);
    }
    messages.push(...inRange);
    const oldest = page.reduce((lowest, { id }) => BigInt(id) < BigInt(lowest) ? id : lowest, page[0].id);
    if (BigInt(oldest) <= BigInt(startId)) break;
    before = oldest;
  }

  return [...new Map(messages.map((message) => [message.id, message])).values()]
    .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
}

function safeName(name) {
  return path.basename(name || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function downloadAttachments(messages, directory) {
  const attachmentDir = path.join(directory, "attachments");
  await mkdir(attachmentDir, { mode: 0o700 });
  const saved = new Map();

  for (const message of messages) {
    for (const attachment of message.attachments || []) {
      const destination = path.join(attachmentDir, `${message.id}-${attachment.id}-${safeName(attachment.filename)}`);
      const response = await fetch(attachment.url);
      if (!response.ok || !response.body) throw new Error(`Attachment download failed (${response.status}): ${attachment.url}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
      saved.set(`${message.id}:${attachment.id}`, destination);
    }
  }
  return saved;
}

function transcript(messages, saved) {
  return messages.map((message) => {
    const author = message.author?.global_name || message.author?.username || "Unknown author";
    const lines = [
      `[${message.timestamp}] ${author} (${message.author?.id || "unknown"})`,
      `Message ID: ${message.id}`,
      extractMessageText(message) || "(no text)",
    ];
    for (const attachment of message.attachments || []) {
      lines.push(`Attachment: ${attachment.filename || attachment.id}`);
      lines.push(`URL: ${attachment.url}`);
      lines.push(`Saved: ${saved.get(`${message.id}:${attachment.id}`)}`);
    }
    return lines.join("\n");
  }).join("\n\n---\n\n") + "\n";
}

// Exports the inclusive range to a private temporary transcript; returns its path.
async function exportRange({ token, channelId, startId, endId, get }) {
  const directGet = (route, query = {}) => {
    const search = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)])).toString();
    return discordGet(token, `${route}${search ? `?${search}` : ""}`);
  };
  const messages = await fetchMessages(get || directGet, channelId, startId, endId);
  const directory = privateTmpDir("discord-export-");
  const saved = await downloadAttachments(messages, directory);
  const output = path.join(directory, "messages.txt");
  await writeFile(output, transcript(messages, saved), { mode: 0o600 });
  return output;
}

// A channel or thread id is exported as given; a link or a thread name is
// exported as the channel or thread the conversation resolver names.
function channelFor(target) {
  if (/^\d+$/.test(target || "") || !target) return target;
  return resolveConversation(target).channel_id;
}

async function main() {
  const [target, startId, endId] = process.argv.slice(2);
  let channelId;
  try {
    channelId = channelFor(target);
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    process.stderr.write(`conversation-resolver: ${error.message}\n`);
    process.exit(2);
  }
  validateIds(channelId, startId, endId);
  const output = await exportRange({ token: await rootToken(), channelId, startId, endId });
  process.stdout.write(`${output}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { exportRange };
