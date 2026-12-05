const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");

const { nextEventSeq, resolveBotUser, tokenFromAuthorization } = require("./fake-discord-bots.cjs");
const { replaceStateFile, withStateLock } = require("./state-lock.cjs");

const originalHttpRequest = http.request.bind(http);
const originalHttpGet = http.get.bind(http);
const originalHttpsRequest = https.request.bind(https);
const originalHttpsGet = https.get.bind(https);
const originalSetInterval = globalThis.setInterval.bind(globalThis);

// Simulated sleep: the wall clock jumps by the file's offset while monotonic
// timers do not, as when a Mac wakes.
if (process.env.CCDM_TEST_WALL_OFFSET_FILE) {
  const realNow = Date.now.bind(Date);
  let cached = { at: -Infinity, offset: 0 };
  Date.now = () => {
    const now = realNow();
    if (now - cached.at > 100) {
      let offset = 0;
      try {
        offset = Number(fs.readFileSync(process.env.CCDM_TEST_WALL_OFFSET_FILE, "utf8").trim()) || 0;
      } catch { /* No offset yet. */ }
      cached = { at: now, offset };
    }
    return now + cached.offset;
  };
}

const stateDir = process.env.CCDM_TEST_STATE;
const discordStateDir = process.env.CCDM_TEST_DISCORD_STATE || stateDir;
const stateFile = stateDir ? path.join(stateDir, "state.json") : null;
const discordStateFile = discordStateDir ? path.join(discordStateDir, "state.json") : null;

function initialState() {
  return {
    fixtures: {
      discord: {
        attachmentFetches: [],
        attachments: {},
        channels: [],
        channelListFailures: 0,
        inviteDeletes: [],
        inviteTargetJobFetches: [],
        inviteTargetJobStatus: 2,
        invites: [],
        malformedRequests: [],
        memberRoleDeletes: [],
        memberRolePuts: [],
        nicknamePatches: [],
        permissionOverwrites: [],
        roleCreates: [],
        roles: [],
      },
      network: { blocked: [] },
    },
  };
}

function readStateFrom(file) {
  if (!file || !fs.existsSync(file)) return initialState();
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeStateTo(dir, file, state) {
  if (!dir || !file) return;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.state.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  replaceStateFile(tmp, file);
}

function readState() {
  return readStateFrom(discordStateFile);
}

function discordClockNowMs(state = null) {
  const discord = (state ?? readState()).fixtures?.discord;
  if (Number.isFinite(discord?.clockNowMs)) return discord.clockNowMs;
  if (Number.isFinite(discord?.clockOffsetMs)) return Date.now() + discord.clockOffsetMs;
  return Date.now();
}

function updateState(updater) {
  withStateLock(discordStateDir, () => {
    const state = readStateFrom(discordStateFile);
    state.fixtures ||= {};
    state.fixtures.discord ||= {};
    state.fixtures.network ||= { blocked: [] };
    updater(state);
    writeStateTo(discordStateDir, discordStateFile, state);
  });
}

function recordBlocked(kind, target) {
  withStateLock(stateDir, () => {
    const state = readStateFrom(stateFile);
    state.fixtures ||= {};
    state.fixtures.network ||= { blocked: [] };
    state.fixtures.network.blocked ||= [];
    state.fixtures.network.blocked.push({ kind, target });
    writeStateTo(stateDir, stateFile, state);
  });
}

function response(body, options = {}) {
  const status = options.status ?? 200;
  return new Response(status === 204 ? null : body, {
    headers: options.headers,
    status,
  });
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()];
}

function formBodyFields(body) {
  if (!body || typeof body.entries !== "function") return null;
  const fields = {};
  for (const [key, value] of body.entries()) {
    fields[key] =
      typeof value === "string"
        ? value
        : { name: value.name, size: value.size, type: value.type };
  }
  return fields;
}

// Opt-in log of every Discord REST request, in order. A test that seeds
// `requestLog: []` gets one `{ method, path, authorization, body }` per request,
// where `body` is the JSON text or, for a multipart form, its fields.
function recordRequest(method, url, init = {}) {
  if (!Array.isArray(readState().fixtures?.discord?.requestLog)) return;
  updateState((state) => {
    state.fixtures.discord.requestLog.push({
      method,
      path: `${url.pathname}${url.search}`,
      authorization: headerValue(init.headers, "Authorization"),
      body: typeof init.body === "string" ? init.body : formBodyFields(init.body),
    });
  });
}

// A channel's permission overwrites by id: the ones seeded on its `channels`
// entry, then every overwrite written or deleted since.
function channelOverwrites(discord, channelId) {
  const channels = Array.isArray(discord.channels) ? discord.channels : [];
  const seeded = channels.find(channel => channel.id === channelId)?.permission_overwrites ?? [];
  const overwrites = new Map(seeded.map(overwrite => [overwrite.id, overwrite]));
  for (const [id, overwrite] of Object.entries(discord.overwriteChanges?.[channelId] ?? {})) {
    if (overwrite) overwrites.set(id, overwrite);
    else overwrites.delete(id);
  }
  return overwrites;
}

// `{ threadArchived }` for a channel the fake knows as a thread, else nothing.
function threadArchivedAt(state, channelId) {
  const thread = state.fixtures.discord.threads?.[channelId];
  return thread ? { threadArchived: Boolean(thread.archived) } : {};
}

function takeRestFailure(method, url, init = {}) {
  const state = readState();
  const failures = state.fixtures?.discord?.restFailures;
  if (!Array.isArray(failures) || failures.length === 0) return null;
  const failure = failures[0];
  if (failure.method && failure.method !== method) return null;
  if (failure.path && failure.path !== url.pathname) return null;
  const remaining = failures.slice(1);
  updateState((nextState) => {
    nextState.fixtures.discord.restFailures = remaining;
    nextState.fixtures.discord.restFailureUses ||= [];
    nextState.fixtures.discord.restFailureUses.push({
      method,
      path: url.pathname,
      status: failure.status ?? 500,
    });
    if (method === "DELETE" && /^\/api\/v10\/channels\/[^/]+\/messages\/[^/]+$/.test(url.pathname)) {
      const parts = url.pathname.split("/");
      nextState.fixtures.discord.deletes ||= [];
      nextState.fixtures.discord.deletes.push({ method, channelId: parts[4], messageId: parts[6],
        authorization: headerValue(init.headers, "Authorization"), status: failure.status ?? 500 });
      nextState.fixtures.discord.reminderRequests ||= [];
      nextState.fixtures.discord.reminderRequests.push({ method: "DELETE", messageId: parts[6] });
    }
  });
  return response(JSON.stringify(failure.body ?? { message: `status ${failure.status ?? 500}` }), {
    headers: { "content-type": "application/json" },
    status: failure.status ?? 500,
  });
}

// Scripted rate limits: a rule `{ method, path, authorization, count, retryAfter, bucket, global }`
// answers matching requests with Discord's 429 shape until `count` runs out
// (`count: null` never does). Unlike `restFailures`, any rule may match, so one
// limited route leaves the others alone. Each 429 is recorded in `rateLimitHits`.
function takeRateLimit(method, url, init = {}) {
  const authorization = headerValue(init.headers, "Authorization");
  const rules = readState().fixtures?.discord?.rateLimits;
  if (!Array.isArray(rules) || rules.length === 0) return null;
  const matches = rule => (!rule.method || rule.method === method) && rule.path === url.pathname
    && (!rule.authorization || rule.authorization === authorization)
    && (rule.count === null || rule.count > 0);
  let rule = null;
  updateState((state) => {
    const candidate = (state.fixtures.discord.rateLimits ?? []).find(matches) ?? null;
    if (!candidate) return;
    if (candidate.skip > 0) {
      candidate.skip -= 1;
      return;
    }
    rule = candidate;
    if (rule.count !== null) rule.count -= 1;
    state.fixtures.discord.rateLimitHits ||= [];
    state.fixtures.discord.rateLimitHits.push({
      method,
      path: url.pathname,
      ...(rule.authorization ? { authorization } : {}),
    });
  });
  if (!rule) return null;
  const retryAfter = rule.retryAfter ?? 1;
  const headers = {
    "content-type": "application/json",
    "retry-after": String(Math.ceil(retryAfter)),
    "x-ratelimit-limit": "5",
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset-after": String(retryAfter),
    "x-ratelimit-scope": rule.global ? "global" : "user",
    ...(rule.bucket ? { "x-ratelimit-bucket": rule.bucket } : {}),
    ...(rule.global ? { "x-ratelimit-global": "true" } : {}),
  };
  return response(JSON.stringify({ message: "You are being rate limited.", retry_after: retryAfter,
    global: Boolean(rule.global) }), { headers, status: 429 });
}

// Discord knows a created message's author from the token that created it.
function authorForToken(authorization, state = null) {
  try {
    const root = process.env.CCDM_REMINDER_PROJECT_ROOT;
    const registry = JSON.parse(fs.readFileSync(path.join(root, "registry.json"), "utf8"));
    const bot = (registry.pool ?? []).find(entry => `Bot ${entry.token}` === authorization);
    if (bot?.app_id) return String(bot.app_id);
  } catch { /* Fall back to the fixture bot identity. */ }
  const token = tokenFromAuthorization(authorization);
  const current = state ?? readState();
  if (token && current?.fixtures?.discord?.botUsers?.[token]?.id) {
    return current.fixtures.discord.botUsers[token].id;
  }
  // The Router's token is the fake gateway's bot user.
  if (process.env.CCDM_ROUTER_STATE_DIR) {
    if (token && state) return resolveBotUser(state, token).id;
    return "fixture-bot-user-id";
  }
  return "app";
}

function normalizeReactionUserEntry(entry) {
  if (typeof entry === "string") return { id: entry, bot: false };
  if (entry && typeof entry === "object" && entry.id) {
    return {
      id: String(entry.id),
      ...(entry.username ? { username: entry.username } : {}),
      bot: Boolean(entry.bot),
    };
  }
  return null;
}

function reactionUsersForMessage(state, channelId, messageId, emoji) {
  const discord = state.fixtures?.discord ?? {};
  const byId = new Map();
  const recorded = discord.messageReactions?.[`${channelId}|${messageId}|${emoji}`] ?? [];
  for (const entry of recorded) {
    const normalized = normalizeReactionUserEntry(entry);
    if (normalized) byId.set(normalized.id, normalized);
  }
  const seeded = discord.reactionUsers?.[`${messageId}|${emoji}`] ?? [];
  for (const entry of seeded) {
    const normalized = normalizeReactionUserEntry(entry);
    if (normalized) byId.set(normalized.id, normalized);
  }
  return [...byId.values()];
}

function reactionsSummaryForMessage(state, channelId, messageId, viewerBotId = null) {
  const discord = state.fixtures?.discord ?? {};
  const emojis = new Set();
  const msgPrefix = `${channelId}|${messageId}|`;
  for (const key of Object.keys(discord.messageReactions ?? {})) {
    if (key.startsWith(msgPrefix)) emojis.add(key.slice(msgPrefix.length));
  }
  const seedPrefix = `${messageId}|`;
  for (const key of Object.keys(discord.reactionUsers ?? {})) {
    if (key.startsWith(seedPrefix)) emojis.add(key.slice(seedPrefix.length));
  }
  const summary = [];
  for (const emoji of emojis) {
    const users = reactionUsersForMessage(state, channelId, messageId, emoji);
    if (users.length === 0) continue;
    summary.push({
      count: users.length,
      me: Boolean(viewerBotId && users.some(user => user.id === viewerBotId)),
      emoji: { id: null, name: emoji },
    });
  }
  return summary;
}

function mergeMessageReactions(existing, computed) {
  const byName = new Map();
  for (const item of existing ?? []) {
    if (item?.emoji?.name) byName.set(item.emoji.name, item);
  }
  for (const item of computed ?? []) {
    if (item?.emoji?.name) byName.set(item.emoji.name, item);
  }
  return [...byName.values()];
}

// Reminders the fake created, as a history read returns them: no nonce.
function createdReminders(state, channelId) {
  if (state.fixtures?.discord?.includeSentInHistory === false) return [];
  return (state.fixtures.discord.messages ?? [])
    .filter(message => !message.deleted && message.requestBody?.nonce && message.channelId === channelId)
    .map(message => ({ id: message.id, channel_id: message.channelId, content: message.content, type: 0,
      attachments: [], author: { id: message.authorId ?? authorForToken(message.authorization, state), bot: true },
      timestamp: message.timestamp }))
    .reverse();
}

// Bot messages the fake created (non-deleted, non-webhook), as a history read
// returns them: newest first, no create-time nonce.
function botMessagesForHistory(state, channelId, viewerBotId = null) {
  if (state.fixtures?.discord?.includeSentInHistory === false) return [];
  return (state.fixtures.discord.messages ?? [])
    .filter(message => !message.deleted && !message.webhookId && message.channelId === channelId)
    .map(message => {
      const reactions = reactionsSummaryForMessage(state, channelId, message.id, viewerBotId);
      return {
        id: message.id,
        channel_id: message.channelId,
        content: message.editedContent ?? message.content,
        type: 0,
        attachments: [],
        ...(message.flags !== undefined ? { flags: message.flags } : {}),
        ...(Array.isArray(message.components) ? { components: message.components } : {}),
        author: {
          id: message.authorId ?? authorForToken(message.authorization, state),
          ...(message.authorUsername ? { username: message.authorUsername } : {}),
          bot: true,
        },
        timestamp: message.timestamp,
        edited_timestamp: message.editedTimestamp != null ? new Date(message.editedTimestamp).toISOString() : null,
        ...(reactions.length > 0 ? { reactions } : {}),
      };
    })
    .reverse();
}

const DISCORD_EPOCH_MS = 1420070400000n;

function decodeSnowflakeTimestampMs(cursor) {
  if (typeof cursor !== "string" || !/^\d{15,22}$/.test(cursor)) return null;
  const ms = Number((BigInt(cursor) >> 22n) + DISCORD_EPOCH_MS);
  return Number.isFinite(ms) ? ms : null;
}

function resolveAfterIndex(list, after) {
  if (after === "0") return list.length;
  const exact = list.findIndex(message => message.id === after);
  if (exact >= 0) return exact;
  const snowflakeMs = decodeSnowflakeTimestampMs(after);
  if (snowflakeMs === null) return -1;
  const firstNotNewer = list.findIndex(message => {
    const ts = Date.parse(message.timestamp);
    return Number.isFinite(ts) && ts <= snowflakeMs;
  });
  return firstNotNewer < 0 ? list.length : firstNotNewer;
}

function sortNewestFirst(messages) {
  return [...messages].sort((a, b) => {
    const ta = Date.parse(a.timestamp);
    const tb = Date.parse(b.timestamp);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    return 0;
  });
}

// Stateful per-channel history (newest first) with Discord's before/after
// pagination and reaction membership. Kept apart from `restMessages`, which
// other scenarios use as one shared recent-history page.
function routeChannelHistory(url, method, init) {
  if (url.hostname !== "discord.com" || method !== "GET") return null;
  const listMatch = /^\/api\/v10\/channels\/([^/]+)\/messages$/.exec(url.pathname);
  const reactionMatch = /^\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)$/.exec(url.pathname);
  const channelId = listMatch?.[1] ?? reactionMatch?.[1];
  const state = readState();
  const authorization = headerValue(init.headers, "Authorization");
  const viewerBotId = authorization ? authorForToken(authorization, state) : null;
  const json = (body, status = 200) => response(JSON.stringify(body), {
    headers: { "content-type": "application/json" }, status,
  });

  if (reactionMatch) {
    const limit = Number(url.searchParams.get("limit") || "50");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return json({ message: `Invalid limit: ${url.searchParams.get("limit")}` }, 400);
    }
    const messageId = reactionMatch[2];
    const emoji = decodeURIComponent(reactionMatch[3]);
    updateState((nextState) => {
      nextState.fixtures.discord.reactionFetches ||= [];
      nextState.fixtures.discord.reactionFetches.push({ authorization, channelId, emoji,
        messageId, limit });
    });
    const known = channelMessage(state, messageId, viewerBotId)
      ?? (state.fixtures?.discord?.restMessages ?? []).find(entry => entry.id === messageId &&
        (!entry.channel_id || entry.channel_id === channelId));
    if (!known || (known.channel_id && known.channel_id !== channelId)) {
      return json({ message: "Unknown Message" }, 404);
    }
    const users = reactionUsersForMessage(state, channelId, messageId, emoji);
    return json(users.slice(0, limit));
  }

  const seeded = state.fixtures?.discord?.history?.[channelId];
  if (!Array.isArray(seeded)) return null;
  const before = url.searchParams.get("before");
  const after = url.searchParams.get("after");
  // Created reminders always join seeded history; with `after` pagination, all
  // non-webhook bot posts also join so bot-posted Peer Channel messages work as cursors.
  const history = [...seeded];
  const seenIds = new Set(history.map(message => message.id));
  const extraPosted = after
    ? botMessagesForHistory(state, channelId, viewerBotId)
    : createdReminders(state, channelId);
  for (const posted of extraPosted.reverse()) {
    if (seenIds.has(posted.id)) continue;
    seenIds.add(posted.id);
    const postedTs = Date.parse(posted.timestamp);
    const index = history.findIndex(message => Date.parse(message.timestamp) <= postedTs);
    history.splice(index < 0 ? history.length : index, 0, posted);
  }
  const limit = Number(url.searchParams.get("limit") || "50");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return json({ message: `Invalid limit: ${url.searchParams.get("limit")}` }, 400);
  }
  if (before && after) return json({ message: "before and after are exclusive" }, 400);
  let page = history.slice(0, limit);
  if (before) {
    const index = history.findIndex(message => message.id === before);
    if (index < 0) return json({ message: "Unknown cursor" }, 400);
    page = history.slice(index + 1, index + 1 + limit);
  } else if (after) {
    const index = resolveAfterIndex(history, after);
    if (index < 0) return json({ message: "Unknown cursor" }, 400);
    page = history.slice(Math.max(0, index - limit), index);
  }
  let crash = false;
  updateState((nextState) => {
    nextState.fixtures.discord.historyFetches ||= [];
    nextState.fixtures.discord.historyFetches.push({ authorization, channelId, limit,
      ...(before ? { before } : {}), ...(after ? { after } : {}) });
    if (nextState.fixtures.discord.crashAfterHistoryPages > 0) {
      nextState.fixtures.discord.crashAfterHistoryPages -= 1;
      crash = nextState.fixtures.discord.crashAfterHistoryPages === 0;
      if (crash) delete nextState.fixtures.discord.crashAfterHistoryPages;
    }
  });
  if (crash) process.exit(86);
  return json(page);
}

// A message the fake created, seeded in channel history, or injected, shaped
// as Discord's GET returns it.
function channelMessage(state, messageId, viewerBotId = null) {
  const discord = state.fixtures?.discord ?? {};
  const sent = (discord.messages ?? []).find(message => message.id === messageId && !message.deleted);
  if (sent) {
    const reactions = reactionsSummaryForMessage(state, sent.channelId, sent.id, viewerBotId);
    return { id: sent.id, channel_id: sent.channelId, content: sent.editedContent ?? sent.content, type: 0,
      ...(sent.flags !== undefined ? { flags: sent.flags } : {}),
      ...(Array.isArray(sent.components) ? { components: sent.components } : {}),
      ...(sent.timestamp ? { timestamp: sent.timestamp } : {}),
      edited_timestamp: sent.editedTimestamp != null ? new Date(sent.editedTimestamp).toISOString() : null,
      ...(reactions.length > 0 ? { reactions } : {}),
      ...(sent.webhookId ? { webhook_id: sent.webhookId } : {}),
      author: sent.webhookId ? { id: sent.webhookId, username: sent.username, bot: true }
        : { id: sent.authorId ?? authorForToken(sent.authorization, state),
            ...(sent.authorUsername ? { username: sent.authorUsername } : {}), bot: true } };
  }
  for (const [channelId, history] of Object.entries(discord.history ?? {})) {
    const seeded = Array.isArray(history) && history.find(message => message.id === messageId);
    if (seeded) {
      const reactions = mergeMessageReactions(seeded.reactions, reactionsSummaryForMessage(state, channelId, messageId, viewerBotId));
      return { ...seeded, channel_id: channelId, ...(reactions.length > 0 ? { reactions } : {}) };
    }
  }
  const injected = (discord.injectedMessages ?? []).find(message => message.id === messageId);
  if (!injected) return null;
  const reactions = reactionsSummaryForMessage(state, injected.channelId, injected.id, viewerBotId);
  // Discord re-signs attachment URLs on every fetch: `refreshedUrl` stands in for that.
  return { id: injected.id, channel_id: injected.channelId, content: injected.content, type: injected.type ?? 0,
    ...(injected.createdTimestamp != null ? { timestamp: new Date(injected.createdTimestamp).toISOString() } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
    ...(injected.webhookId ? { webhook_id: injected.webhookId } : {}),
    author: { id: injected.author.id, username: injected.author.username, bot: Boolean(injected.author.bot) },
    attachments: (injected.attachments ?? []).map(attachment => ({ id: attachment.id, filename: attachment.name,
      content_type: attachment.contentType, size: attachment.size, url: attachment.refreshedUrl ?? attachment.url })) };
}

const IS_COMPONENTS_V2 = 1 << 15;
const COMPONENTS_V2_TEXT_LIMIT = 4000;

function inspectComponentsV2(components, stats = { textChars: 0, error: null }) {
  if (!Array.isArray(components)) return stats;
  for (const node of components) {
    if (stats.error) break;
    if (!node || typeof node !== "object") {
      stats.error = "component must be an object";
      break;
    }
    if (node.type === 10) {
      if (typeof node.content !== "string") {
        stats.error = "TextDisplay content must be a string";
        break;
      }
      stats.textChars += [...node.content].length;
    } else if (node.type === 2 && node.style !== 5) {
      if (typeof node.custom_id !== "string" || node.custom_id.length === 0 || node.custom_id.length > 100) {
        stats.error = "button custom_id must be 1-100 characters";
        break;
      }
    }
    if (node.accessory) inspectComponentsV2([node.accessory], stats);
    if (Array.isArray(node.components)) inspectComponentsV2(node.components, stats);
  }
  return stats;
}

function isComponentsV2Payload(parsedBody) {
  return Boolean(Number(parsedBody?.flags || 0) & IS_COMPONENTS_V2);
}

function validateComponentsV2Payload(parsedBody, { isWebhook = false, query = null } = {}) {
  if (!isComponentsV2Payload(parsedBody)) return null;
  if (isWebhook && query?.get("with_components") !== "true") {
    return "Components V2 on webhooks requires with_components=true";
  }
  if (typeof parsedBody.content === "string" && parsedBody.content.length > 0) {
    return "content is not allowed with IS_COMPONENTS_V2";
  }
  if (Array.isArray(parsedBody.embeds) && parsedBody.embeds.length > 0) {
    return "embeds are not allowed with IS_COMPONENTS_V2";
  }
  if (!Array.isArray(parsedBody.components) || parsedBody.components.length === 0) {
    return "components must be a non-empty array with IS_COMPONENTS_V2";
  }
  const stats = inspectComponentsV2(parsedBody.components);
  if (stats.error) return stats.error;
  if (stats.textChars > COMPONENTS_V2_TEXT_LIMIT) {
    return `TextDisplay components exceed ${COMPONENTS_V2_TEXT_LIMIT} characters`;
  }
  return null;
}

// Discord refuses webhook names and username overrides that contain these
// words or run past 80 characters.
function webhookNameProblem(name) {
  if (typeof name !== "string" || name.length === 0) return "Must be between 1 and 80 in length.";
  if ([...name].length > 80) return "Must be between 1 and 80 in length.";
  if (/discord|clyde/i.test(name)) return `Username cannot contain "${/clyde/i.test(name) ? "clyde" : "discord"}"`;
  return null;
}

// Channel webhooks: create and list with the bot token, execute with the
// webhook's own token. Executed messages are stored with their webhook_id.
function routeWebhooks(url, method, init) {
  if (url.hostname !== "discord.com") return null;
  const json = (body, status = 200) => response(JSON.stringify(body), {
    headers: { "content-type": "application/json" }, status,
  });
  const channelMatch = /^\/api\/v10\/channels\/([^/]+)\/webhooks$/.exec(url.pathname);
  if (channelMatch && method === "GET") {
    if ((readState().fixtures?.discord?.missingChannels ?? []).includes(channelMatch[1])) {
      return json({ code: 10003, message: "Unknown Channel" }, 404);
    }
    const webhooks = (readState().fixtures?.discord?.webhooks ?? []).filter(webhook => webhook.channel_id === channelMatch[1]);
    return json(webhooks);
  }
  if (channelMatch && method === "POST") {
    const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    const problem = webhookNameProblem(parsedBody.name);
    if (problem) return json({ code: 50035, message: "Invalid Form Body", errors: { name: problem } }, 400);
    let created;
    updateState((state) => {
      state.fixtures.discord.webhooks ||= [];
      state.fixtures.discord.webhookCreates ||= [];
      // Numbered by creation, so a recreated webhook never reuses a deleted id.
      const number = state.fixtures.discord.webhookCreates.length + 1;
      created = { id: `fake-webhook-${number}`, token: `fake-webhook-token-${number}`, type: 1,
        channel_id: channelMatch[1], name: parsedBody.name };
      state.fixtures.discord.webhooks.push(created);
      state.fixtures.discord.webhookCreates.push({ authorization: headerValue(init.headers, "Authorization"),
        channelId: channelMatch[1], name: parsedBody.name });
    });
    return json(created);
  }
  // One webhook by id with the bot token: GET returns it with its token (the
  // bot's application created it); DELETE removes it.
  const webhookMatch = /^\/api\/v10\/webhooks\/([^/]+)$/.exec(url.pathname);
  if (webhookMatch && (method === "GET" || method === "DELETE")) {
    if (!headerValue(init.headers, "Authorization")) return json({ code: 0, message: "401: Unauthorized" }, 401);
    const webhook = (readState().fixtures?.discord?.webhooks ?? []).find(entry => entry.id === webhookMatch[1]);
    if (!webhook) return json({ code: 10015, message: "Unknown Webhook" }, 404);
    if (method === "GET") return json(webhook);
    updateState((state) => {
      state.fixtures.discord.webhooks = state.fixtures.discord.webhooks.filter(entry => entry.id !== webhook.id);
      state.fixtures.discord.webhookDeletes ||= [];
      state.fixtures.discord.webhookDeletes.push({ authorization: headerValue(init.headers, "Authorization"),
        webhookId: webhook.id });
    });
    return response("", { status: 204 });
  }
  // Webhook message edit: only messages this webhook sent. Discord does not
  // let an edit change the username.
  const webhookEditMatch = /^\/api\/v10\/webhooks\/([^/]+)\/([^/]+)\/messages\/([^/]+)$/.exec(url.pathname);
  if (webhookEditMatch && method === "PATCH") {
    const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    const [, webhookId, webhookToken, messageId] = webhookEditMatch;
    if (messageId === "@original") {
      const currentDiscord = readState().fixtures?.discord ?? {};
      const matchingInteraction = (currentDiscord.injectedInteractions ?? []).find(entry =>
        entry.token === webhookToken && (entry.applicationId ?? "fixture-bot-user-id") === webhookId);
      if (matchingInteraction) {
        const v2Problem = validateComponentsV2Payload(parsedBody, { isWebhook: true, query: url.searchParams });
        if (v2Problem) {
          updateState((state) => {
            state.fixtures.discord.malformedRequests ||= [];
            state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: v2Problem });
          });
          return json({ code: 50035, message: "Invalid Form Body", errors: { components: v2Problem } }, 400);
        }
        const isV2 = isComponentsV2Payload(parsedBody);
        let edited = null;
        updateState((state) => {
          const target = (state.fixtures.discord.messages ?? []).find(entry =>
            entry.id === matchingInteraction.messageId && entry.channelId === matchingInteraction.channelId && !entry.deleted);
          if (!target) return;
          if (isV2) {
            target.content = "";
            target.flags = parsedBody.flags;
            target.components = parsedBody.components;
          } else {
            if (parsedBody.content !== undefined) target.content = parsedBody.content;
            if (parsedBody.flags !== undefined) target.flags = parsedBody.flags;
            if (parsedBody.components !== undefined) target.components = parsedBody.components;
          }
          target.editedTimestamp = Date.now();
          edited = target;
        });
        if (!edited) return json({ code: 10008, message: "Unknown Message" }, 404);
        return json({
          id: edited.id,
          channel_id: edited.channelId,
          content: edited.content,
          ...(edited.flags !== undefined ? { flags: edited.flags } : {}),
          ...(Array.isArray(edited.components) ? { components: edited.components } : {}),
        });
      }
    }
    const webhook = (readState().fixtures?.discord?.webhooks ?? []).find(entry => entry.id === webhookId);
    if (!webhook || webhook.token !== webhookToken) return json({ code: 10015, message: "Unknown Webhook" }, 404);
    const v2Problem = validateComponentsV2Payload(parsedBody, { isWebhook: true, query: url.searchParams });
    if (v2Problem) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: v2Problem });
      });
      return json({ code: 50035, message: "Invalid Form Body", errors: { components: v2Problem } }, 400);
    }
    const isV2 = isComponentsV2Payload(parsedBody);
    let edited = null;
    updateState((state) => {
      const message = (state.fixtures.discord.messages ?? []).find(entry =>
        entry.id === messageId && entry.webhookId === webhookId && !entry.deleted &&
        entry.channelId === (url.searchParams.get("thread_id") ?? webhook.channel_id));
      if (!message) return;
      if (isV2) {
        message.content = "";
        message.flags = parsedBody.flags;
        message.components = parsedBody.components;
      } else {
        message.content = parsedBody.content ?? message.content;
        if (parsedBody.flags !== undefined) message.flags = parsedBody.flags;
        if (parsedBody.components !== undefined) message.components = parsedBody.components;
      }
      message.editedTimestamp = Date.now();
      state.fixtures.discord.webhookEdits ||= [];
      state.fixtures.discord.webhookEdits.push({
        webhookId,
        messageId,
        content: isV2 ? "" : parsedBody.content,
        ...(isV2 ? { flags: parsedBody.flags, components: parsedBody.components } : {}),
        ...(url.searchParams.has("thread_id") ? { channelId: message.channelId } : {}),
      });
      edited = message;
    });
    if (!edited) return json({ code: 10008, message: "Unknown Message" }, 404);
    return json({
      id: edited.id,
      channel_id: edited.channelId,
      content: edited.content,
      ...(edited.flags !== undefined ? { flags: edited.flags } : {}),
      ...(Array.isArray(edited.components) ? { components: edited.components } : {}),
      webhook_id: webhookId,
      author: { id: webhookId, username: edited.username, bot: true },
    });
  }
  const executeMatch = /^\/api\/v10\/webhooks\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (executeMatch && method === "POST") {
    // Multipart executes carry the JSON body as payload_json beside files[n].
    const form = formBodyFields(init.body);
    const parsedBody = form ? JSON.parse(form.payload_json ?? "{}") : init.body ? JSON.parse(String(init.body)) : {};
    const uploads = form ? Object.keys(form).filter(key => /^files\[\d+\]$/.test(key))
      .map(key => ({ name: form[key].name, size: form[key].size })) : [];
    const currentDiscord = readState().fixtures?.discord ?? {};
    const matchingInteraction = (currentDiscord.injectedInteractions ?? []).find(entry =>
      entry.token === executeMatch[2] && (entry.applicationId ?? "fixture-bot-user-id") === executeMatch[1]);
    if (matchingInteraction) {
      const content = parsedBody.content ?? "";
      if (typeof content !== "string" || !content.trim() || [...content].length > 2000) {
        return json({ code: 50035, message: "Invalid Form Body", errors: { content: "Must be 1-2000 characters" } }, 400);
      }
      let followup;
      updateState((state) => {
        state.fixtures.discord.interactionFollowups ||= [];
        followup = {
          id: `fake-followup-${state.fixtures.discord.interactionFollowups.length + 1}`,
          interactionId: matchingInteraction.id,
          channelId: matchingInteraction.channelId,
          applicationId: executeMatch[1],
          token: executeMatch[2],
          content,
          flags: parsedBody.flags ?? 0,
        };
        state.fixtures.discord.interactionFollowups.push(followup);
      });
      return json({
        id: followup.id,
        channel_id: followup.channelId,
        content: followup.content,
        flags: followup.flags,
      });
    }
    const webhook = (currentDiscord.webhooks ?? []).find(entry => entry.id === executeMatch[1]);
    if (!webhook || webhook.token !== executeMatch[2]) return json({ code: 10015, message: "Unknown Webhook" }, 404);
    const problem = parsedBody.username === undefined ? null : webhookNameProblem(parsedBody.username);
    const isV2 = isComponentsV2Payload(parsedBody);
    const v2Problem = isV2 ? validateComponentsV2Payload(parsedBody, { isWebhook: true, query: url.searchParams }) : null;
    const empty = isV2
      ? v2Problem
      : (!parsedBody.content && uploads.length === 0 ? "Cannot send an empty message"
        : [...(parsedBody.content ?? "")].length > 2000 ? "Must be 2000 or fewer in length." : null);
    if (problem || empty) {
      updateState((state) => {
        state.fixtures.discord.webhookRejections ||= [];
        state.fixtures.discord.webhookRejections.push({ webhookId: webhook.id, username: parsedBody.username,
          reason: problem || empty });
      });
      return json({ code: 50035, message: "Invalid Form Body", errors: { username: problem, content: empty } }, 400);
    }
    let created;
    let webhookTimestamp;
    updateState((state) => {
      state.fixtures.discord.messages ||= [];
      webhookTimestamp = new Date(discordClockNowMs(state)).toISOString();
      created = {
        avatarUrl: parsedBody.avatar_url,
        channelId: url.searchParams.get("thread_id") ?? webhook.channel_id,
        content: isV2 ? "" : parsedBody.content,
        ...(isV2 ? { flags: parsedBody.flags, components: parsedBody.components } : {}),
        id: `fake-message-${state.fixtures.discord.messages.length + 1}`,
        username: parsedBody.username ?? webhook.name,
        webhookId: webhook.id,
        ...(uploads.length ? { uploads } : {}),
      };
      state.fixtures.discord.messages.push(created);
    });
    if (url.searchParams.get("wait") !== "true") return response("", { status: 204 });
    // A test can make Discord attribute the returned message to another webhook.
    const returnedWebhookId = readState().fixtures?.discord?.webhookExecuteReturnsWebhookId ?? webhook.id;
    return json({
      id: created.id,
      channel_id: created.channelId,
      content: created.content,
      ...(created.flags !== undefined ? { flags: created.flags } : {}),
      ...(Array.isArray(created.components) ? { components: created.components } : {}),
      webhook_id: returnedWebhookId,
      timestamp: webhookTimestamp,
      author: { id: returnedWebhookId, username: created.username, bot: true },
    });
  }
  return null;
}

// Discord REST channel shape, shared by thread creation, modification and lists.
function threadChannel(thread) {
  return { id: thread.id, type: thread.type, parent_id: thread.parentId, name: thread.name,
    owner_id: thread.ownerId, guild_id: thread.guildId ?? "guild-id",
    ...([15, 16].includes(thread.parentType) ? { applied_tags: [] } : {}),
    thread_metadata: { archived: Boolean(thread.archived), locked: Boolean(thread.locked),
      auto_archive_duration: thread.autoArchiveDuration ?? 1440,
      archive_timestamp: thread.archiveTimestamp ?? "2026-09-01T00:00:00.000000+00:00" } };
}

function routeDiscordApi(url, init = {}) {
  const method = (init.method || "GET").toUpperCase();
  if (url.hostname === "discord.com") {
    recordRequest(method, url, init);
    const limited = takeRateLimit(method, url, init);
    if (limited) return limited;
    const failure = takeRestFailure(method, url, init);
    if (failure) return failure;
  }

  // Get Guild Audit Log from seeded `auditLogEntries` (newest first, as
  // Discord returns them), filtered by `action_type`. `auditLogForbidden`
  // answers 403 50013, as for a bot without View Audit Log.
  const auditLogMatch = /^\/api\/v10\/guilds\/([^/]+)\/audit-logs$/.exec(url.pathname);
  if (url.hostname === "discord.com" && auditLogMatch && method === "GET") {
    const discord = readState().fixtures?.discord ?? {};
    const actionType = url.searchParams.get("action_type");
    updateState((nextState) => {
      nextState.fixtures.discord.auditLogFetches ||= [];
      nextState.fixtures.discord.auditLogFetches.push({ authorization: headerValue(init.headers, "Authorization"),
        guildId: auditLogMatch[1], actionType, limit: url.searchParams.get("limit") });
    });
    if (discord.auditLogForbidden) {
      return response(JSON.stringify({ code: 50013, message: "Missing Permissions" }), {
        headers: { "content-type": "application/json" }, status: 403,
      });
    }
    const entries = (discord.auditLogEntries ?? [])
      .filter(entry => actionType === null || String(entry.action_type) === actionType)
      .slice(0, Number(url.searchParams.get("limit") || "50"));
    return response(JSON.stringify({ audit_log_entries: entries, users: [], threads: [], integrations: [],
      webhooks: [], application_commands: [], auto_moderation_rules: [], guild_scheduled_events: [] }), {
      headers: { "content-type": "application/json" },
    });
  }

  // List Active Guild Threads and List Public Archived Threads, from the
  // fake's `threads`. Archived threads come newest archive first, paged by an
  // ISO `before` archive timestamp as Discord pages them.
  const activeThreadsMatch = /^\/api\/v10\/guilds\/([^/]+)\/threads\/active$/.exec(url.pathname);
  const archivedThreadsMatch = /^\/api\/v10\/channels\/([^/]+)\/threads\/archived\/public$/.exec(url.pathname);
  if (url.hostname === "discord.com" && (activeThreadsMatch || archivedThreadsMatch) && method === "GET") {
    const threads = Object.values(readState().fixtures?.discord?.threads ?? {});
    const limit = Number(url.searchParams.get("limit") || "50");
    const before = url.searchParams.get("before");
    updateState((nextState) => {
      nextState.fixtures.discord.threadListFetches ||= [];
      nextState.fixtures.discord.threadListFetches.push({ authorization: headerValue(init.headers, "Authorization"),
        route: activeThreadsMatch ? "active" : "archived-public",
        ...(activeThreadsMatch ? { guildId: activeThreadsMatch[1] } : { channelId: archivedThreadsMatch[1], limit }),
        ...(before ? { before } : {}) });
    });
    const json = body => response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    // `missingChannels`: channels Discord no longer has.
    if (archivedThreadsMatch && (readState().fixtures?.discord?.missingChannels ?? []).includes(archivedThreadsMatch[1])) {
      return response(JSON.stringify({ code: 10003, message: "Unknown Channel" }),
        { headers: { "content-type": "application/json" }, status: 404 });
    }
    if (activeThreadsMatch) return json({ threads: threads.filter(thread => !thread.archived && (!thread.guildId || thread.guildId === activeThreadsMatch[1])).map(threadChannel), members: [] });
    const archived = threads.filter(thread => thread.archived && thread.type === 11 &&
      thread.parentId === archivedThreadsMatch[1] && (!before || Date.parse(thread.archiveTimestamp) < Date.parse(before)))
      .sort((a, b) => Date.parse(b.archiveTimestamp) - Date.parse(a.archiveTimestamp));
    return json({ threads: archived.slice(0, limit).map(threadChannel), members: [], has_more: archived.length > limit });
  }

  const guildRolesMatch = /^\/api\/v10\/guilds\/([^/]+)\/roles$/.exec(url.pathname);
  const guildChannelsMatch = /^\/api\/v10\/guilds\/([^/]+)\/channels$/.exec(url.pathname);
  if (url.hostname === "discord.com" && guildChannelsMatch && method === "GET") {
    const state = readState();
    if (state.fixtures?.discord?.channelListFailures > 0) {
      updateState((nextState) => {
        nextState.fixtures.discord.channelListFailures -= 1;
      });
      return response(JSON.stringify({ message: "channel list failed" }), {
        headers: { "content-type": "application/json" },
        status: 500,
      });
    }
    return response(JSON.stringify(state.fixtures?.discord?.channels ?? []), {
      headers: { "content-type": "application/json" },
    });
  }

  if (url.hostname === "discord.com" && guildRolesMatch && method === "GET") {
    const state = readState();
    return response(JSON.stringify(state.fixtures?.discord?.roles ?? []), {
      headers: { "content-type": "application/json" },
    });
  }

  if (url.hostname === "discord.com" && guildRolesMatch && method === "POST") {
    const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    let created;
    updateState((state) => {
      state.fixtures.discord.roles ||= [];
      state.fixtures.discord.roleCreates ||= [];
      created = {
        id: `fake-role-${state.fixtures.discord.roles.length + 1}`,
        name: parsedBody.name,
        permissions: parsedBody.permissions ?? "0",
      };
      state.fixtures.discord.roles.push(created);
      state.fixtures.discord.roleCreates.push({
        authorization: headerValue(init.headers, "Authorization"),
        guildId: guildRolesMatch[1],
        ...parsedBody,
      });
    });
    return response(JSON.stringify(created), {
      headers: { "content-type": "application/json" },
    });
  }

  const channelPermissionMatch = /^\/api\/v10\/channels\/([^/]+)\/permissions\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && channelPermissionMatch && method === "PUT") {
    const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    const state = readState();
    if ((state.fixtures?.discord?.missingChannels || []).includes(channelPermissionMatch[1])) {
      return response(JSON.stringify({ code: 10003, message: "Unknown Channel" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    if ((state.fixtures?.discord?.permissionPut403ChannelIds || []).includes(channelPermissionMatch[1])) {
      return response(JSON.stringify({ code: 50013, message: "Missing Permissions" }), {
        headers: { "content-type": "application/json" },
        status: 403,
      });
    }
    if (
      parsedBody.type === 1 &&
      (state.fixtures?.discord?.memberRolePut404UserIds || []).includes(channelPermissionMatch[2])
    ) {
      return response(JSON.stringify({ code: 10007, message: "Unknown Member" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    updateState((state) => {
      state.fixtures.discord.permissionOverwrites ||= [];
      state.fixtures.discord.permissionOverwrites.push({
        allow: parsedBody.allow,
        authorization: headerValue(init.headers, "Authorization"),
        channelId: channelPermissionMatch[1],
        deny: parsedBody.deny,
        overwriteId: channelPermissionMatch[2],
        type: parsedBody.type,
      });
      ((state.fixtures.discord.overwriteChanges ||= {})[channelPermissionMatch[1]] ||= {})[channelPermissionMatch[2]] =
        { id: channelPermissionMatch[2], type: parsedBody.type, allow: parsedBody.allow, deny: parsedBody.deny };
    });
    return response("", { status: 204 });
  }

  // Delete Channel Permission: recorded in `permissionOverwriteDeletes`; 404
  // when the channel has no such overwrite.
  if (url.hostname === "discord.com" && channelPermissionMatch && method === "DELETE") {
    const [, channelId, overwriteId] = channelPermissionMatch;
    const state = readState();
    if ((state.fixtures?.discord?.missingChannels || []).includes(channelId)) {
      return response(JSON.stringify({ code: 10003, message: "Unknown Channel" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    const known = channelOverwrites(state.fixtures?.discord ?? {}, channelId).has(overwriteId);
    updateState((state) => {
      state.fixtures.discord.permissionOverwriteDeletes ||= [];
      state.fixtures.discord.permissionOverwriteDeletes.push({
        authorization: headerValue(init.headers, "Authorization"),
        channelId,
        overwriteId,
      });
      ((state.fixtures.discord.overwriteChanges ||= {})[channelId] ||= {})[overwriteId] = null;
    });
    if (known) return response("", { status: 204 });
    return response(JSON.stringify({ code: 10009, message: "Unknown Overwrite" }), {
      headers: { "content-type": "application/json" },
      status: 404,
    });
  }

  // A guild member lookup; a user listed in memberRolePut404UserIds is not in the guild.
  const memberMatch = /^\/api\/v10\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && memberMatch && method === "GET") {
    const state = readState();
    updateState((state) => {
      state.fixtures.discord.memberGets ||= [];
      state.fixtures.discord.memberGets.push({ guildId: memberMatch[1], userId: memberMatch[2] });
    });
    if ((state.fixtures?.discord?.memberRolePut404UserIds || []).includes(memberMatch[2])) {
      return response(JSON.stringify({ message: "Unknown Member", code: 10007 }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    return response(JSON.stringify({ user: { id: memberMatch[2] }, roles: [] }), {
      headers: { "content-type": "application/json" },
    });
  }

  const memberRoleMatch = /^\/api\/v10\/guilds\/([^/]+)\/members\/([^/]+)\/roles\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && memberRoleMatch && method === "PUT") {
    const state = readState();
    if ((state.fixtures?.discord?.memberRolePut404UserIds || []).includes(memberRoleMatch[2])) {
      return response(JSON.stringify({ code: 10007, message: "Unknown Member" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    updateState((state) => {
      state.fixtures.discord.memberRolePuts ||= [];
      state.fixtures.discord.memberRolePuts.push({
        authorization: headerValue(init.headers, "Authorization"),
        guildId: memberRoleMatch[1],
        roleId: memberRoleMatch[3],
        userId: memberRoleMatch[2],
      });
    });
    return response("", { status: 204 });
  }

  if (url.hostname === "discord.com" && memberRoleMatch && method === "DELETE") {
    updateState((state) => {
      state.fixtures.discord.memberRoleDeletes ||= [];
      state.fixtures.discord.memberRoleDeletes.push({
        authorization: headerValue(init.headers, "Authorization"),
        guildId: memberRoleMatch[1],
        roleId: memberRoleMatch[3],
        userId: memberRoleMatch[2],
      });
    });
    return response("", { status: 204 });
  }

  const createInviteMatch = /^\/api\/v10\/channels\/([^/]+)\/invites$/.exec(url.pathname);
  if (url.hostname === "discord.com" && createInviteMatch && method === "POST") {
    let invite;
    updateState((state) => {
      state.fixtures.discord.invites ||= [];
      invite = {
        authorization: headerValue(init.headers, "Authorization"),
        channelId: createInviteMatch[1],
        code: `fake-invite-${state.fixtures.discord.invites.length + 1}`,
        fields: formBodyFields(init.body),
      };
      state.fixtures.discord.invites.push(invite);
    });
    return response(JSON.stringify({ code: invite.code, url: `https://discord.gg/${invite.code}` }), {
      headers: { "content-type": "application/json" },
    });
  }

  const deleteInviteMatch = /^\/api\/v10\/invites\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && deleteInviteMatch && method === "DELETE") {
    const state = readState();
    if ((state.fixtures?.discord?.inviteDeleteFailures || []).includes(deleteInviteMatch[1])) {
      return response(JSON.stringify({ message: "delete invite failed" }), {
        headers: { "content-type": "application/json" },
        status: 500,
      });
    }
    updateState((state) => {
      state.fixtures.discord.inviteDeletes ||= [];
      state.fixtures.discord.inviteDeletes.push({
        authorization: headerValue(init.headers, "Authorization"),
        code: deleteInviteMatch[1],
      });
    });
    return response("", { status: 204 });
  }

  const inviteJobMatch = /^\/api\/v10\/invites\/([^/]+)\/target-users\/job-status$/.exec(url.pathname);
  if (url.hostname === "discord.com" && inviteJobMatch && method === "GET") {
    const state = readState();
    const status = state.fixtures?.discord?.inviteTargetJobStatus ?? 2;
    updateState((nextState) => {
      nextState.fixtures.discord.inviteTargetJobFetches ||= [];
      nextState.fixtures.discord.inviteTargetJobFetches.push({
        authorization: headerValue(init.headers, "Authorization"),
        code: inviteJobMatch[1],
      });
    });
    return response(JSON.stringify({ status }), {
      headers: { "content-type": "application/json" },
    });
  }

  // The bot's own user, as the token's holder sees it.
  if (url.hostname === "discord.com" && url.pathname === "/api/v10/users/@me" && method === "GET") {
    const authorization = headerValue(init.headers, "Authorization");
    const token = tokenFromAuthorization(authorization);
    if (!token) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({
          method,
          url: url.href,
          reason: "missing or invalid Authorization",
        });
      });
      return response(JSON.stringify({ code: 0, message: "401: Unauthorized" }), {
        headers: { "content-type": "application/json" },
        status: 401,
      });
    }
    let botUser;
    updateState((state) => {
      botUser = resolveBotUser(state, token);
    });
    return response(JSON.stringify({ id: botUser.id, username: botUser.username, bot: true }), {
      headers: { "content-type": "application/json" },
    });
  }

  const interactionCallbackMatch = /^\/api\/v10\/interactions\/([^/]+)\/([^/]+)\/callback$/.exec(url.pathname);
  if (url.hostname === "discord.com" && interactionCallbackMatch && method === "POST") {
    const [, interactionId, interactionToken] = interactionCallbackMatch;
    const json = (body, status = 200) => response(JSON.stringify(body), {
      headers: { "content-type": "application/json" }, status,
    });
    let parsedBody;
    try {
      parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    } catch {
      return json({ code: 50035, message: "Invalid Form Body" }, 400);
    }
    const interaction = (readState().fixtures?.discord?.injectedInteractions ?? []).find(entry =>
      entry.id === interactionId && entry.token === interactionToken);
    if (!interaction) return json({ code: 10062, message: "Unknown Interaction" }, 404);
    const data = parsedBody.data ?? {};
    if (parsedBody.type === 7) {
      const v2Problem = validateComponentsV2Payload(data);
      if (v2Problem) {
        updateState((state) => {
          state.fixtures.discord.malformedRequests ||= [];
          state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: v2Problem });
        });
        return json({ code: 50035, message: "Invalid Form Body", errors: { components: v2Problem } }, 400);
      }
      updateState((state) => {
        state.fixtures.discord.interactionCallbacks ||= [];
        state.fixtures.discord.interactionCallbacks.push({
          interactionId,
          token: interactionToken,
          type: 7,
          channelId: interaction.channelId,
          messageId: interaction.messageId,
          data,
        });
        const target = (state.fixtures.discord.messages ?? []).find(entry =>
          entry.id === interaction.messageId && entry.channelId === interaction.channelId && !entry.deleted);
        if (target) {
          if (isComponentsV2Payload(data)) {
            target.content = "";
            target.flags = data.flags;
            target.components = data.components;
          } else {
            if (data.content !== undefined) target.content = data.content;
            if (data.flags !== undefined) target.flags = data.flags;
            if (data.components !== undefined) target.components = data.components;
          }
          target.editedTimestamp = Date.now();
        }
      });
      return response("", { status: 204 });
    }
    if (parsedBody.type === 6) {
      updateState((state) => {
        state.fixtures.discord.interactionCallbacks ||= [];
        state.fixtures.discord.interactionCallbacks.push({
          interactionId,
          token: interactionToken,
          type: 6,
          channelId: interaction.channelId,
          messageId: interaction.messageId,
          data: {},
        });
      });
      return response("", { status: 204 });
    }
    if (parsedBody.type === 4) {
      updateState((state) => {
        state.fixtures.discord.interactionCallbacks ||= [];
        state.fixtures.discord.interactionCallbacks.push({
          interactionId,
          token: interactionToken,
          type: 4,
          channelId: interaction.channelId,
          messageId: interaction.messageId,
          data,
        });
      });
      return response("", { status: 204 });
    }
    return json({ code: 50035, message: `Unsupported interaction callback type: ${parsedBody.type}` }, 400);
  }

  const webhookRoute = routeWebhooks(url, method, init);
  if (webhookRoute) return webhookRoute;

  const historyRoute = routeChannelHistory(url, method, init);
  if (historyRoute) return historyRoute;

  const listMessagesMatch = /^\/api\/v10\/channels\/([^/]+)\/messages$/.exec(url.pathname);
  if (url.hostname === "discord.com" && listMessagesMatch && method === "GET") {
    const limit = Number(url.searchParams.get("limit") || "20");
    const before = url.searchParams.get("before");
    const after = url.searchParams.get("after");
    const state = readState();
    const authorization = headerValue(init.headers, "Authorization");
    const viewerBotId = authorization ? authorForToken(authorization, state) : null;
    updateState((nextState) => {
      nextState.fixtures.discord.fetches ||= [];
      nextState.fixtures.discord.fetches.push({
        authorization,
        channelId: listMessagesMatch[1],
        limit,
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
      });
    });
    if (!Number.isInteger(limit) || limit < 1) {
      return response(JSON.stringify({ message: `Invalid message limit: ${url.searchParams.get("limit")}` }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    if (before && after) {
      return response(JSON.stringify({ message: "before and after are exclusive" }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    // Like Discord, created reminders stay in channel history; when no
    // `restMessages` are seeded (or `after` pagination is used), all non-webhook
    // bot messages posted to the channel are returned too.
    const restAll = (state.fixtures?.discord?.restMessages ?? [])
      .filter(message => !message.channel_id || message.channel_id === listMessagesMatch[1]);
    const sent = restAll.length === 0 || Boolean(after)
      ? botMessagesForHistory(state, listMessagesMatch[1], viewerBotId)
      : createdReminders(state, listMessagesMatch[1]);
    const seenIds = new Set(sent.map(message => message.id));
    const rest = restAll.filter(message => !seenIds.has(message.id));
    const messages = after ? sortNewestFirst([...sent, ...rest]) : [...sent, ...rest];
    let page;
    if (after) {
      const index = resolveAfterIndex(messages, after);
      if (index < 0) {
        return response(JSON.stringify({ message: "Unknown cursor" }), {
          headers: { "content-type": "application/json" },
          status: 400,
        });
      }
      page = messages.slice(Math.max(0, index - limit), index);
    } else {
      const beforeIndex = before ? messages.findIndex((message) => message.id === before) : -1;
      page = (beforeIndex >= 0 ? messages.slice(beforeIndex + 1) : messages).slice(0, limit);
    }
    return response(JSON.stringify(page), {
      headers: { "content-type": "application/json" },
    });
  }

  const createMessageMatch = /^\/api\/v10\/channels\/([^/]+)\/messages$/.exec(url.pathname);
  if (url.hostname === "discord.com" && createMessageMatch && method === "POST") {
    const authorization = headerValue(init.headers, "Authorization");
    const token = tokenFromAuthorization(authorization);
    if (!token) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({
          method,
          url: url.href,
          reason: "missing or invalid Authorization",
        });
      });
      return response(JSON.stringify({ code: 0, message: "401: Unauthorized" }), {
        headers: { "content-type": "application/json" },
        status: 401,
      });
    }
    let parsedBody;
    try {
      parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    } catch {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: "invalid JSON body" });
      });
      return response(JSON.stringify({ code: 50035, message: "Invalid Form Body" }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: "body must be an object" });
      });
      return response(JSON.stringify({ code: 50035, message: "Invalid Form Body" }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    if (parsedBody.content !== undefined && typeof parsedBody.content !== "string") {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: "content must be a string" });
      });
      return response(JSON.stringify({ code: 50035, message: "Invalid Form Body" }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    const hasEmbeds = Array.isArray(parsedBody.embeds) && parsedBody.embeds.length > 0;
    const isV2 = isComponentsV2Payload(parsedBody);
    const rawContent = parsedBody.content ?? "";
    const trimmedContent = rawContent.trim();
    const contentLength = [...rawContent].length;
    if (isV2) {
      const v2Problem = validateComponentsV2Payload(parsedBody);
      if (v2Problem) {
        updateState((state) => {
          state.fixtures.discord.malformedRequests ||= [];
          state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: v2Problem });
        });
        return response(JSON.stringify({ code: 50035, message: "Invalid Form Body", errors: { components: v2Problem } }), {
          headers: { "content-type": "application/json" },
          status: 400,
        });
      }
    } else if ((!trimmedContent && !hasEmbeds) || contentLength > 2000) {
      const reason = contentLength > 2000 ? "Must be 2000 or fewer in length." : "Cannot send an empty message";
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason });
      });
      return response(JSON.stringify({ code: 50035, message: "Invalid Form Body", errors: { content: reason } }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    if (parsedBody.enforce_nonce && (!parsedBody.nonce || typeof parsedBody.nonce !== "string" || parsedBody.nonce.length > 25)) {
      const reason = !parsedBody.nonce || typeof parsedBody.nonce !== "string"
        ? "nonce required"
        : "nonce exceeds 25 characters";
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason });
      });
      return response(JSON.stringify({ message: reason }), { status: 400 });
    }
    let created;
    let botUser;
    let crashAfterAccept = false;
    let crashAfterResponseParsed = false;
    updateState((state) => {
      state.fixtures.discord.messages ||= [];
      state.fixtures.discord.reminderRequests ||= [];
      if (parsedBody.content === "👀") state.fixtures.discord.reminderRequests.push({ method: "POST" });
      const resolvedId = authorForToken(authorization, state);
      botUser = state.fixtures.discord.botUsers?.[token]
        ?? (resolvedId === "app" && process.env.CCDM_REMINDER_PROJECT_ROOT && !process.env.CCDM_ROUTER_STATE_DIR
          ? { id: "app", username: "app", bot: true }
          : resolveBotUser(state, token));
      // Like Discord, enforce_nonce returns the same author's earlier message
      // only within a few minutes of its creation; afterwards it creates anew.
      const now = process.env.CCDM_REMINDER_CLOCK_FILE
        ? Date.parse(fs.readFileSync(process.env.CCDM_REMINDER_CLOCK_FILE, "utf8").trim())
        : discordClockNowMs(state);
      created = parsedBody.enforce_nonce && state.fixtures.discord.messages.find(entry =>
        entry.channelId === createMessageMatch[1] && entry.requestBody?.nonce === parsedBody.nonce &&
        entry.authorization === authorization &&
        now - Date.parse(entry.timestamp) >= 0 &&
        now - Date.parse(entry.timestamp) <= 3 * 60000);
      if (created) return;
      const messageTimestamp = process.env.CCDM_REMINDER_CLOCK_FILE
        ? fs.readFileSync(process.env.CCDM_REMINDER_CLOCK_FILE, "utf8").trim()
        : new Date(discordClockNowMs(state)).toISOString();
      created = {
        authorId: botUser.id,
        authorUsername: botUser.username,
        authorization,
        channelId: createMessageMatch[1],
        content: isV2 ? "" : trimmedContent,
        ...(isV2 ? { flags: parsedBody.flags, components: parsedBody.components } : {}),
        id: `fake-message-${state.fixtures.discord.messages.length + 1}`,
        messageReference: parsedBody.message_reference,
        timestamp: messageTimestamp,
        ...(parsedBody.allowed_mentions ? { allowedMentions: parsedBody.allowed_mentions } : {}),
        ...(parsedBody.enforce_nonce ? { requestBody: parsedBody } : {}),
      };
      state.fixtures.discord.messages.push(created);
      // Bot posts cross to other connected gateway clients (never back to the poster).
      (state.fixtures.discord.gatewayBotMessages ||= []).push({
        seq: nextEventSeq(state),
        id: created.id,
        channelId: created.channelId,
        content: created.content,
        ...(created.flags !== undefined ? { flags: created.flags } : {}),
        ...(Array.isArray(created.components) ? { components: created.components } : {}),
        type: 0,
        excludeUserId: botUser.id,
        deliveredTo: [],
        author: { id: botUser.id, username: botUser.username, bot: true },
        attachments: [],
        createdTimestamp: created.timestamp ? Date.parse(created.timestamp) : Date.now(),
        ...(created.messageReference?.message_id ? { replyTo: created.messageReference.message_id } : {}),
      });
      // Like Discord, a message posted into an archived, unlocked thread unarchives it.
      const thread = state.fixtures.discord.threads?.[createMessageMatch[1]];
      if (thread?.archived && !thread.locked) {
        const { event, previous, delivered, ...current } = thread;
        const updated = { ...current, archived: false };
        state.fixtures.discord.threads[thread.id] = updated;
        (state.fixtures.discord.injectedThreads ||= []).push({ ...updated, event: "update", previous: current,
          delivered: false, deliveredTo: [], seq: nextEventSeq(state) });
      }
      if (parsedBody.content === "👀" && state.fixtures.discord.crashAfterReminderAccept) {
        crashAfterAccept = true;
        state.fixtures.discord.crashAfterReminderAccept = false;
      }
      if (parsedBody.content === "👀" && state.fixtures.discord.crashAfterReminderResponseParsed) {
        crashAfterResponseParsed = true;
        state.fixtures.discord.crashAfterReminderResponseParsed = false;
      }
    });
    if (crashAfterAccept) process.exit(86);
    // Discord accepted the message, then the gateway failed the response.
    // Rules without `path` keep the original reminder-only (`👀`) matching;
    // rules with `path` (and optional `authorization`) match that route.
    let acceptedFailure = null;
    updateState((state) => {
      const list = state.fixtures.discord.restAcceptedFailures;
      if (!Array.isArray(list) || list.length === 0) return;
      const idx = list.findIndex((rule) => {
        if (rule.authorization && rule.authorization !== authorization) return false;
        if (rule.path) return rule.path === url.pathname;
        return parsedBody.content === "👀";
      });
      if (idx >= 0) acceptedFailure = list.splice(idx, 1)[0];
    });
    if (acceptedFailure) {
      return response(JSON.stringify({ message: `status ${acceptedFailure.status}` }), {
        headers: { "content-type": "application/json" }, status: acceptedFailure.status,
      });
    }
    const sentResponse = response(JSON.stringify({
      id: created.id,
      channel_id: created.channelId,
      content: created.content,
      ...(created.flags !== undefined ? { flags: created.flags } : {}),
      ...(Array.isArray(created.components) ? { components: created.components } : {}),
      author: { id: botUser.id, username: botUser.username, bot: true },
      timestamp: created.timestamp,
    }), {
      headers: { "content-type": "application/json" },
    });
    if (crashAfterResponseParsed) {
      const parse = sentResponse.json.bind(sentResponse);
      sentResponse.json = async () => {
        await parse();
        process.exit(86);
      };
    }
    return sentResponse;
  }

  const getMessageMatch = /^\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && getMessageMatch && method === "DELETE") {
    let exists = false;
    let crashAfterDelete = false;
    updateState((state) => {
      state.fixtures.discord.deletes ||= [];
      state.fixtures.discord.reminderRequests ||= [];
      // `threadArchived`: whether the message's thread was archived when the delete arrived.
      state.fixtures.discord.deletes.push({ authorization: headerValue(init.headers, "Authorization"),
        channelId: getMessageMatch[1], messageId: getMessageMatch[2],
        threadArchived: Boolean(state.fixtures.discord.threads?.[getMessageMatch[1]]?.archived) });
      state.fixtures.discord.reminderRequests.push({ method: "DELETE", messageId: getMessageMatch[2] });
      const message = state.fixtures.discord.messages?.find(entry => entry.id === getMessageMatch[2]);
      exists = Boolean(message && !message.deleted);
      if (exists) message.deleted = true;
      if (exists && state.fixtures.discord.crashAfterReminderDelete) {
        crashAfterDelete = true;
        state.fixtures.discord.crashAfterReminderDelete = false;
      }
    });
    if (crashAfterDelete) process.exit(86);
    return exists ? response("", { status: 204 }) :
      response(JSON.stringify({ message: "Unknown Message" }), { status: 404 });
  }
  if (url.hostname === "discord.com" && getMessageMatch && method === "GET") {
    const state = readState();
    updateState((nextState) => {
      nextState.fixtures.discord.messageFetches ||= [];
      nextState.fixtures.discord.messageFetches.push({
        authorization: headerValue(init.headers, "Authorization"),
        channelId: getMessageMatch[1],
        messageId: getMessageMatch[2],
      });
    });
    // Messages the fake knows the channel of: sent through it, seeded, or injected.
    const viewerBotId = headerValue(init.headers, "Authorization")
      ? authorForToken(headerValue(init.headers, "Authorization"), state)
      : null;
    const known = channelMessage(state, getMessageMatch[2], viewerBotId);
    if (known) {
      return response(JSON.stringify(known.channel_id === getMessageMatch[1] ? known : { code: 10008, message: "Unknown Message" }), {
        headers: { "content-type": "application/json" },
        status: known.channel_id === getMessageMatch[1] ? 200 : 404,
      });
    }
    const message = (state.fixtures?.discord?.restMessages ?? []).find(entry => entry.id === getMessageMatch[2] &&
      (!entry.channel_id || entry.channel_id === getMessageMatch[1]));
    if (!message) {
      return response(JSON.stringify({ message: "Unknown Message" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    return response(JSON.stringify(message), {
      headers: { "content-type": "application/json" },
    });
  }

  const editMessageMatch = /^\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && editMessageMatch && method === "PATCH") {
    const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    const isV2 = isComponentsV2Payload(parsedBody);
    if (isV2) {
      const v2Problem = validateComponentsV2Payload(parsedBody);
      if (v2Problem) {
        updateState((state) => {
          state.fixtures.discord.malformedRequests ||= [];
          state.fixtures.discord.malformedRequests.push({ method, url: url.href, reason: v2Problem });
        });
        return response(JSON.stringify({ code: 50035, message: "Invalid Form Body", errors: { components: v2Problem } }), {
          headers: { "content-type": "application/json" },
          status: 400,
        });
      }
    }
    // A message the fake sent and then deleted is gone, as in Discord.
    const gone = readState().fixtures.discord.messages?.some(message => message.id === editMessageMatch[2] && message.deleted);
    if (gone) {
      return response(JSON.stringify({ code: 10008, message: "Unknown Message" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      });
    }
    let edited = null;
    updateState((state) => {
      state.fixtures.discord.edits ||= [];
      state.fixtures.discord.edits.push({
        authorization: headerValue(init.headers, "Authorization"),
        channelId: editMessageMatch[1],
        content: isV2 ? "" : (parsedBody.content ?? ""),
        ...(isV2 ? { flags: parsedBody.flags, components: parsedBody.components } : {}),
        messageId: editMessageMatch[2],
      });
      // A message the fake sent now reads (GET) with its edited content. The
      // recorded POST keeps the content it was sent with.
      const sent = state.fixtures.discord.messages?.find(message => message.id === editMessageMatch[2] && !message.deleted);
      if (sent && sent.channelId === editMessageMatch[1]) {
        if (isV2) {
          sent.content = "";
          sent.editedContent = "";
          sent.flags = parsedBody.flags;
          sent.components = parsedBody.components;
          sent.editedTimestamp = Date.now();
          edited = sent;
        } else if (parsedBody.content !== undefined) {
          const previousContent = sent.editedContent ?? sent.content;
          sent.editedContent = parsedBody.content;
          sent.editedTimestamp = Date.now();
          edited = sent;
          const editToken = tokenFromAuthorization(headerValue(init.headers, "Authorization"));
          const editor = editToken ? resolveBotUser(state, editToken) : null;
          if (editor) {
            (state.fixtures.discord.gatewayBotMessageUpdates ||= []).push({
              seq: nextEventSeq(state),
              id: sent.id,
              channelId: sent.channelId,
              oldContent: previousContent,
              content: parsedBody.content,
              type: 0,
              excludeUserId: editor.id,
              deliveredTo: [],
              author: { id: sent.authorId ?? editor.id, username: sent.authorUsername ?? editor.username, bot: true },
              attachments: [],
              createdTimestamp: sent.timestamp ? Date.parse(sent.timestamp) : Date.now(),
              editedTimestamp: sent.editedTimestamp,
            });
          }
        }
      }
    });
    return response(JSON.stringify({
      id: editMessageMatch[2],
      content: isV2 ? "" : (parsedBody.content ?? ""),
      ...(edited?.flags !== undefined ? { flags: edited.flags } : {}),
      ...(Array.isArray(edited?.components) ? { components: edited.components } : {}),
    }), {
      headers: { "content-type": "application/json" },
    });
  }

  const reactionMatch = /^\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)\/@me$/.exec(url.pathname);
  if (url.hostname === "discord.com" && reactionMatch && method === "PUT") {
    const authorization = headerValue(init.headers, "Authorization");
    const token = tokenFromAuthorization(authorization);
    if (!token) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({
          method,
          url: url.href,
          reason: "missing or invalid Authorization",
        });
      });
      return response(JSON.stringify({ code: 0, message: "401: Unauthorized" }), {
        headers: { "content-type": "application/json" },
        status: 401,
      });
    }
    let decodedEmoji;
    try {
      decodedEmoji = decodeURIComponent(reactionMatch[3]);
    } catch {
      decodedEmoji = "";
    }
    if (!decodedEmoji || !decodedEmoji.trim()) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({
          method,
          url: url.href,
          reason: "invalid emoji",
        });
      });
      return response(JSON.stringify({ code: 10014, message: "Unknown Emoji" }), {
        headers: { "content-type": "application/json" },
        status: 400,
      });
    }
    updateState((state) => {
      state.fixtures.discord.reactions ||= [];
      state.fixtures.discord.reactions.push({
        authorization,
        channelId: reactionMatch[1],
        emoji: reactionMatch[3],
        messageId: reactionMatch[2],
        // In a known thread: whether it was archived when the reaction arrived.
        ...threadArchivedAt(state, reactionMatch[1]),
      });
      const resolvedId = authorForToken(authorization, state);
      const botUser = state.fixtures.discord.botUsers?.[token]
        ?? (resolvedId === "app" && process.env.CCDM_REMINDER_PROJECT_ROOT && !process.env.CCDM_ROUTER_STATE_DIR
          ? { id: "app", username: "app", bot: true }
          : resolveBotUser(state, token));
      state.fixtures.discord.messageReactions ||= {};
      const reactionKey = `${reactionMatch[1]}|${reactionMatch[2]}|${decodedEmoji}`;
      const existingUsers = state.fixtures.discord.messageReactions[reactionKey] ?? [];
      if (!existingUsers.some(entry => entry.id === botUser.id)) {
        existingUsers.push({ id: botUser.id, username: botUser.username, bot: true });
        state.fixtures.discord.messageReactions[reactionKey] = existingUsers;
      }
      const targetMessage = channelMessage(state, reactionMatch[2], botUser.id);
      // Bot reactions cross to other connected gateway clients (never back to the reactor).
      (state.fixtures.discord.gatewayBotReactions ||= []).push({
        seq: nextEventSeq(state),
        id: `bot-reaction-${state.fixtures.discord.reactions.length}`,
        channelId: reactionMatch[1],
        messageId: reactionMatch[2],
        emoji: decodedEmoji,
        excludeUserId: botUser.id,
        deliveredTo: [],
        user: { id: botUser.id, username: botUser.username, bot: true, partial: false },
        message: targetMessage ? {
          author: targetMessage.author,
          content: targetMessage.content ?? "",
          partial: false,
          ...(targetMessage.webhook_id ? { webhookId: targetMessage.webhook_id } : {}),
        } : {
          author: { id: botUser.id, username: botUser.username, bot: true },
          content: "",
          partial: false,
        },
      });
    });
    return response("", { status: 204 });
  }
  if (url.hostname === "discord.com" && reactionMatch && method === "DELETE") {
    const authorization = headerValue(init.headers, "Authorization");
    let decodedEmoji;
    try {
      decodedEmoji = decodeURIComponent(reactionMatch[3]);
    } catch {
      decodedEmoji = reactionMatch[3];
    }
    updateState((state) => {
      state.fixtures.discord.reactionDeletes ||= [];
      state.fixtures.discord.reactionDeletes.push({
        authorization,
        channelId: reactionMatch[1],
        emoji: reactionMatch[3],
        messageId: reactionMatch[2],
        ...threadArchivedAt(state, reactionMatch[1]),
      });
      const reactionKey = `${reactionMatch[1]}|${reactionMatch[2]}|${decodedEmoji}`;
      const list = state.fixtures.discord.messageReactions?.[reactionKey];
      if (Array.isArray(list) && authorization) {
        const removerId = authorForToken(authorization, state);
        state.fixtures.discord.messageReactions[reactionKey] = list.filter(entry => entry.id !== removerId);
      }
    });
    return response("", { status: 204 });
  }

  const typingMatch = /^\/api\/v10\/channels\/([^/]+)\/typing$/.exec(url.pathname);
  if (url.hostname === "discord.com" && typingMatch && method === "POST") {
    updateState((state) => {
      state.fixtures.discord.typing ||= [];
      state.fixtures.discord.typing.push({ authorization: headerValue(init.headers, "Authorization"), channelId: typingMatch[1] });
    });
    return response("", { status: 204 });
  }

  // Pool retirement: kicking a member, deleting a role, and (never expected)
  // deleting an application are recorded for tests to assert on.
  const guildMemberMatch = /^\/api\/v10\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && guildMemberMatch && method === "DELETE") {
    updateState((state) => {
      state.fixtures.discord.memberRemovals ||= [];
      state.fixtures.discord.memberRemovals.push({
        authorization: headerValue(init.headers, "Authorization"),
        guildId: guildMemberMatch[1],
        userId: guildMemberMatch[2],
      });
    });
    return response("", { status: 204 });
  }

  const guildRoleMatch = /^\/api\/v10\/guilds\/([^/]+)\/roles\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && guildRoleMatch && method === "DELETE") {
    updateState((state) => {
      state.fixtures.discord.roleDeletes ||= [];
      state.fixtures.discord.roleDeletes.push({
        authorization: headerValue(init.headers, "Authorization"),
        guildId: guildRoleMatch[1],
        roleId: guildRoleMatch[2],
      });
    });
    return response("", { status: 204 });
  }

  const applicationMatch = /^\/api\/v10\/applications\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && applicationMatch && method === "DELETE") {
    updateState((state) => {
      state.fixtures.discord.applicationDeletes ||= [];
      state.fixtures.discord.applicationDeletes.push({ applicationId: applicationMatch[1] });
    });
    return response("", { status: 204 });
  }

  // Start Thread without Message (type 11 is a public thread) or from a
  // message, whose thread id is the message id. Like Discord, the Gateway then
  // sends THREAD_CREATE with the creating bot as the thread owner.
  const threadCreateMatch = /^\/api\/v10\/channels\/([^/]+)(?:\/messages\/([^/]+))?\/threads$/.exec(url.pathname);
  if (url.hostname === "discord.com" && threadCreateMatch && method === "POST") {
    const authorization = headerValue(init.headers, "Authorization");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const [, channelId, messageId = null] = threadCreateMatch;
    const validDuration = body.auto_archive_duration === undefined ||
      [60, 1440, 4320, 10080].includes(body.auto_archive_duration);
    if (typeof body.name !== "string" || !body.name || body.name.length > 100 || !validDuration ||
        (!messageId && body.type !== undefined && ![10, 11, 12].includes(body.type))) {
      updateState((state) => {
        state.fixtures.discord.malformedRequests ||= [];
        state.fixtures.discord.malformedRequests.push({ method, url: url.href, body });
      });
      return response(JSON.stringify({ code: 50035, message: "Invalid Form Body" }), {
        headers: { "content-type": "application/json" }, status: 400,
      });
    }
    let thread;
    updateState((state) => {
      state.fixtures.discord.threadCreates ||= [];
      const threadId = messageId ?? String(1600000000000000000n + BigInt(state.fixtures.discord.threadCreates.length + 1));
      thread = { id: threadId, type: messageId ? 11 : (body.type ?? 11), parentId: channelId, parentType: 0,
        name: body.name, ownerId: authorForToken(authorization, state), archived: false,
        autoArchiveDuration: body.auto_archive_duration ?? 4320 };
      state.fixtures.discord.threadCreates.push({ authorization, body, channelId, messageId, threadId });
      (state.fixtures.discord.threads ||= {})[threadId] = thread;
      (state.fixtures.discord.injectedThreads ||= []).push({ delivered: false, deliveredTo: [],
        seq: nextEventSeq(state), newlyCreated: true, ...thread });
    });
    return response(JSON.stringify(threadChannel(thread)), {
      headers: { "content-type": "application/json" }, status: 201,
    });
  }

  // Get Channel for a guild channel seeded in `channels`, with its current
  // permission overwrites.
  const threadMatch = /^\/api\/v10\/channels\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && threadMatch && method === "GET") {
    const discord = readState().fixtures?.discord ?? {};
    const missing = (discord.missingChannels || []).includes(threadMatch[1]);
    const channel = missing ? null : (Array.isArray(discord.channels) ? discord.channels : []).find(entry => entry.id === threadMatch[1]);
    return response(JSON.stringify(channel
      ? { ...channel, permission_overwrites: [...channelOverwrites(discord, channel.id).values()] }
      : { code: 10003, message: "Unknown Channel" }), {
      headers: { "content-type": "application/json" }, status: channel ? 200 : 404,
    });
  }

  // Modify a thread channel and emit the matching Gateway update.
  if (url.hostname === "discord.com" && threadMatch && method === "PATCH") {
    const authorization = headerValue(init.headers, "Authorization");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const discord = readState().fixtures?.discord ?? {};
    const previous = discord.threads?.[threadMatch[1]];
    const denied = (discord.manageThreadsDenied ?? []).includes(authorization);
    const status = denied ? 403 : previous ? 200 : 404;
    let updated;
    updateState(state => {
      (state.fixtures.discord.threadPatches ||= []).push({ authorization, body, status, threadId: threadMatch[1] });
      if (status !== 200) return;
      updated = { ...previous,
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.archived !== undefined ? { archived: body.archived } : {}),
        ...(body.locked !== undefined ? { locked: body.locked } : {}),
        ...(body.auto_archive_duration !== undefined ? { autoArchiveDuration: body.auto_archive_duration } : {}) };
      if (body.archived !== undefined && body.archived !== previous.archived) {
        const now = Date.now();
        updated.archiveTimestamp = new Date(now).toISOString();
        (state.fixtures.discord.auditLogEntries ||= []).unshift({
          id: String((BigInt(now) - 1420070400000n) << 22n), user_id: authorForToken(authorization, state),
          target_id: previous.id, action_type: 111,
          changes: [{ key: "archived", old_value: Boolean(previous.archived), new_value: body.archived }],
        });
      }
      state.fixtures.discord.threads[previous.id] = updated;
      (state.fixtures.discord.injectedThreads ||= []).push({ ...updated, event: "update", previous,
        delivered: false, deliveredTo: [], seq: nextEventSeq(state) });
    });
    return response(JSON.stringify(status === 200 ? threadChannel(updated) :
      { code: denied ? 50013 : 10003, message: denied ? "Missing Permissions" : "Unknown Channel" }), {
      headers: { "content-type": "application/json" }, status,
    });
  }

  const nicknameMatch = /^\/api\/v10\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(url.pathname);
  if (url.hostname === "discord.com" && nicknameMatch && method === "PATCH") {
    const parsedBody = init.body ? JSON.parse(String(init.body)) : {};
    updateState((state) => {
      state.fixtures.discord.nicknamePatches ||= [];
      state.fixtures.discord.nicknamePatches.push({
        appId: nicknameMatch[2],
        authorization: headerValue(init.headers, "Authorization"),
        guildId: nicknameMatch[1],
        nick: parsedBody.nick,
      });
    });
    return response(JSON.stringify({ nick: parsedBody.nick }), {
      headers: { "content-type": "application/json" },
    });
  }

  if (url.hostname === "discord.com") {
    updateState((state) => {
      state.fixtures.discord.malformedRequests ||= [];
      state.fixtures.discord.malformedRequests.push({ method, url: url.href });
    });
    return response(JSON.stringify({ message: "Unhandled fake Discord route" }), {
      headers: { "content-type": "application/json" },
      status: 400,
    });
  }

  return null;
}

function routeDiscordCdn(url) {
  if (!["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname)) return null;
  const state = readState();
  const attachment = state.fixtures?.discord?.attachments?.[url.href];
  updateState((nextState) => {
    nextState.fixtures.discord.attachmentFetches ||= [];
    nextState.fixtures.discord.attachmentFetches.push({ url: url.href });
  });
  if (!attachment) {
    return response("missing fake attachment", { status: 404 });
  }
  return response(attachment.body ?? "", {
    headers: { "content-type": attachment.contentType ?? "text/plain" },
    status: attachment.status ?? 200,
  });
}

async function guardedFetch(input, init = {}) {
  const url = new URL(typeof input === "string" ? input : input.url);
  if ((init.method || "GET").toUpperCase() === "POST" && url.hostname === "discord.com" &&
      /^\/api\/v10\/channels\/[^/]+\/messages$/.test(url.pathname) &&
      readState().fixtures?.discord?.restConnectFailures > 0) {
    // The connection is refused before any request reaches Discord.
    updateState(state => {
      state.fixtures.discord.restConnectFailures -= 1;
      state.fixtures.discord.connectFailureUses = (state.fixtures.discord.connectFailureUses || 0) + 1;
    });
    const cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    throw Object.assign(new TypeError("fetch failed"), { cause });
  }
  const discordRouted = routeDiscordApi(url, init);
  if (discordRouted && !discordRouted.headers.has("date")) {
    discordRouted.headers.set("date", new Date(discordClockNowMs()).toUTCString());
  }
  const routed = discordRouted ?? routeDiscordCdn(url, init);
  if (routed) {
    if ((init.method || "GET").toUpperCase() === "POST" &&
        /^\/api\/v10\/channels\/[^/]+\/messages$/.test(url.pathname) &&
        readState().fixtures?.discord?.restLoseResponse) {
      updateState(state => {
        // true loses one response; a number loses that many consecutive responses.
        const remaining = Number(state.fixtures.discord.restLoseResponse) - 1;
        state.fixtures.discord.restLoseResponse = remaining > 0 ? remaining : false;
        state.fixtures.discord.lostResponseUses = (state.fixtures.discord.lostResponseUses || 0) + 1;
      });
      throw new Error("Local Fake lost the accepted Discord response");
    }
    const delay = readState().fixtures?.discord?.restResponseDelayMs || 0;
    if (delay && (init.method || "GET").toUpperCase() === "POST" &&
        /^\/api\/v10\/channels\/[^/]+\/messages$/.test(url.pathname)) {
      updateState(state => { state.fixtures.discord.responsePending = true; });
      await new Promise(resolve => setTimeout(resolve, delay));
      updateState(state => { state.fixtures.discord.responsePending = false; });
    }
    // A slow message delete (`restDeleteDelayMs`), answered after the delay.
    const deleteDelay = readState().fixtures?.discord?.restDeleteDelayMs || 0;
    if (deleteDelay && (init.method || "GET").toUpperCase() === "DELETE" &&
        /^\/api\/v10\/channels\/[^/]+\/messages\/[^/]+$/.test(url.pathname)) {
      await new Promise(resolve => setTimeout(resolve, deleteDelay));
    }
    // Real Discord's round trip for one page of channel history.
    const pageDelay = readState().fixtures?.discord?.historyPageDelayMs || 0;
    if (pageDelay && (init.method || "GET").toUpperCase() === "GET" &&
        /^\/api\/v10\/channels\/[^/]+\/messages$/.test(url.pathname)) {
      await new Promise(resolve => setTimeout(resolve, pageDelay));
    }
    return routed;
  }
  recordBlocked("fetch", url.href);
  throw new Error(`Blocked unexpected fetch egress: ${url.href}`);
}

function requestTarget(args) {
  const first = args[0];
  if (typeof first === "string" || first instanceof URL) {
    const url = new URL(first);
    return {
      display: url.href,
      headers: args[1]?.headers ?? {},
      host: url.hostname,
      method: args[1]?.method || "GET",
      port: String(url.port || (url.protocol === "https:" ? 443 : 80)),
    };
  }
  const options = first ?? {};
  return {
    display: JSON.stringify(options),
    headers: options.headers ?? {},
    host: options.host || options.hostname || "localhost",
    method: options.method || "GET",
    port: String(options.port || options.defaultPort || ""),
  };
}

function isAllowedWebSocketUpgrade(target) {
  const upgrade = target.headers.Upgrade ?? target.headers.upgrade;
  const local = ["127.0.0.1", "localhost", "::1", ""].includes(String(target.host));
  return local && target.port === String(process.env.WS_PORT || "") && String(upgrade).toLowerCase() === "websocket";
}

function blockRequest(kind, original) {
  return function blockedRequest(...args) {
    const target = requestTarget(args);
    if (kind === "http" && isAllowedWebSocketUpgrade(target)) {
      return original(...args);
    }
    recordBlocked(kind, target.display);
    throw new Error(`Blocked unexpected ${kind} egress: ${target.display}`);
  };
}

function hostFromNetArgs(args) {
  const first = args[0];
  if (typeof first === "object" && first !== null) {
    return { host: first.host || first.hostname || "localhost", port: String(first.port || "") };
  }
  if (typeof first === "number") {
    return { host: args[1] || "localhost", port: String(first) };
  }
  return { host: "localhost", port: "" };
}

// Unix-socket path of a net.connect call, or null for TCP.
function unixPathFromNetArgs(args) {
  const first = args[0];
  if (typeof first === "string" && !/^\d+$/.test(first)) return first;
  if (typeof first === "object" && first !== null && typeof first.path === "string") return first.path;
  return null;
}

// The pipe names published in this Test Workspace's Router and session host state.
function workspacePipeNames(workspaceRoot) {
  const names = new Set();
  const hostDir = process.env.CCDM_STATE_ROOT && path.join(process.env.CCDM_STATE_ROOT, "host");
  for (const dir of new Set([process.env.CCDM_ROUTER_STATE_DIR, path.join(workspaceRoot, "router"), hostDir].filter(Boolean))) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.filter(name => name.endsWith(".pipe"))) {
      try {
        names.add(fs.readFileSync(path.join(dir, entry), "utf8").trim().toLowerCase());
      } catch { /* Being replaced. */ }
    }
  }
  return names;
}

// Local sockets such as the Router's are allowed only inside the Test Workspace,
// and a named pipe only if the workspace published its name.
function isWorkspaceSocket(socketPath) {
  if (!socketPath || !stateDir) return false;
  const workspaceRoot = path.dirname(path.resolve(stateDir));
  if (/^\\\\[.?]\\pipe\\/i.test(socketPath)) return workspacePipeNames(workspaceRoot).has(socketPath.toLowerCase());
  return path.resolve(socketPath).startsWith(`${workspaceRoot}${path.sep}`);
}

function installNetGuard() {
  const originalConnect = net.connect.bind(net);
  const originalCreateConnection = net.createConnection.bind(net);
  function guardedConnect(...args) {
    const socketPath = unixPathFromNetArgs(args);
    if (socketPath !== null) {
      if (isWorkspaceSocket(socketPath)) return originalConnect(...args);
      recordBlocked("net", `unix:${socketPath}`);
      throw new Error(`Blocked unexpected net egress: unix:${socketPath}`);
    }
    const { host, port } = hostFromNetArgs(args);
    const allowedPort = String(process.env.WS_PORT || "");
    const isLocal = ["127.0.0.1", "localhost", "::1", ""].includes(String(host));
    if (allowedPort && isLocal && port === allowedPort) {
      return originalConnect(...args);
    }
    const target = `${host}:${port}`;
    recordBlocked("net", target);
    throw new Error(`Blocked unexpected net egress: ${target}`);
  }
  net.connect = guardedConnect;
  net.createConnection = function guardedCreateConnection(...args) {
    const socketPath = unixPathFromNetArgs(args);
    if (socketPath !== null && isWorkspaceSocket(socketPath)) return originalCreateConnection(...args);
    const { host, port } = hostFromNetArgs(args);
    const allowedPort = String(process.env.WS_PORT || "");
    const isLocal = ["127.0.0.1", "localhost", "::1", ""].includes(String(host));
    if (allowedPort && isLocal && port === allowedPort) {
      return originalCreateConnection(...args);
    }
    return guardedConnect(...args);
  };
}

function installFormDataShim() {
  const repoNodeModules = path.join(process.cwd(), "node_modules", "form-data");
  const shimPath = path.join(__dirname, "form-data-shim.cjs");
  try {
    fs.mkdirSync(repoNodeModules, { recursive: true });
    fs.writeFileSync(
      path.join(repoNodeModules, "package.json"),
      `${JSON.stringify({ name: "form-data", main: "index.cjs" }, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(repoNodeModules, "index.cjs"), `module.exports = require(${JSON.stringify(shimPath)});\n`);
  } catch (error) {
    recordBlocked("form-data-shim-install", error.message);
    throw error;
  }
}

function install() {
  if (process.env.CCDM_TEST_FORM_DATA_SHIM === "1") {
    installFormDataShim();
  }
  globalThis.fetch = guardedFetch;
  if (process.env.CCDM_TEST_ACCELERATE_TYPING === "1") {
    globalThis.setInterval = (callback, delay, ...args) =>
      originalSetInterval(callback, delay === 8000 ? 50 : delay, ...args);
  }
  http.request = blockRequest("http", originalHttpRequest);
  http.get = blockRequest("http", originalHttpGet);
  https.request = blockRequest("https", originalHttpsRequest);
  https.get = blockRequest("https", originalHttpsGet);
  installNetGuard();
}

install();

module.exports = {
  guardedFetch,
  install,
};
